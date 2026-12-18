/**
 * Exporting a layout (#143, spec *Export*): the plan with its devices, and the original plan,
 * each as an SVG file.
 *
 * **Neither file is ever the stored bytes as they are.** Any member can write a drawing, so a
 * stored `woven.svg` may carry a forged device group and a stored `plan.svg` may have been
 * "sanitised" by some other client. The plan is sanitised again for both files; the plan with
 * devices is woven again in memory from that, the head and the live devices (`wovenCopy`). The
 * woven file is therefore always current, and always the same secret-free artifact the weave
 * makes: no setup code and no serial can reach it, because `WovenDevice` has no field for them.
 *
 * **Writing back.** A woven copy made for a download is also the copy a writer would store when
 * it finds the stored one stale (spec, *Who writes what*: "It writes the result back only if this
 * device would regenerate it anyway"). So a writer stores it when its `wovenFrom` differs, best
 * effort and after the download, exactly as opening the layout would. Someone who may only read
 * writes nothing, and in a locked project the repository refuses the write, so nothing is written
 * there either; the download does not depend on it.
 *
 * **A locked project exports.** ADR 0022 forbids exporting a locked project because a locked read
 * lacks the setup codes and the export would be silently incomplete. A layout never holds codes,
 * so that reason does not apply (ADR 0023, 9): nothing here asks the key state.
 *
 * Imports no value from `sanitise.ts`, whose DOMPurify must stay out of every static chunk
 * (`check:lazy-svg`); it is reached with `import()`, as `wovenCopy` does.
 *
 * @module
 */

import { msg } from '@lit/localize'
import type { DrawingFetch, ProjectRepositories } from '../../data/index.js'
import { drawingIdOf, type StoredDevice } from '../../domain/index.js'
import { offerDownload } from '../pdf/download.js'
import { wovenCopy } from './weave.js'

/** Which file: the plan with devices woven in, or the original plan. */
export type LayoutFile = 'woven' | 'plan'

/**
 * How an export ended.
 *
 * - `downloaded`: the file was offered.
 * - `gone`: there is no head: the layout was deleted meanwhile.
 * - `unavailable`: the drawing is not on this device, and could not be fetched.
 * - `unshowable`: the sanitiser refuses the stored plan, so there is nothing safe to offer.
 */
export type LayoutExportResult = 'downloaded' | 'gone' | 'unavailable' | 'unshowable'

/** What an export reads, writes and hands to the browser; the view binds the real ones. */
export interface LayoutExportDependencies {
  readonly layouts: Pick<ProjectRepositories['layouts'], 'get' | 'drawing' | 'saveWoven'>
  /** Every device of the project, as they are now. */
  readonly devices: () => Promise<readonly StoredDevice[]>
  /**
   * Fetches the drawing before the export reads it (spec, *Fetching a drawing on demand*: a
   * local drawing is refreshed "before an export"). Absent offline: the copy here is exported.
   */
  readonly fetch?: DrawingFetch
  /** Whether this reader may write the project, and so would regenerate a stale woven copy. */
  readonly writer: boolean
  readonly download: (bytes: Uint8Array, filename: string) => void
}

/**
 * The longest file name, in UTF-8 bytes, suffix and `.svg` included. File systems count bytes,
 * not characters: ext4 and APFS allow 255 per name, and 140 emoji are already 560. 200 leaves
 * room for a browser's " (1)" when the name is taken.
 */
const NAME_MAX_BYTES = 200

/**
 * Names Windows reserves for devices, whatever follows a dot: `CON.svg` is the console, not a
 * file. Matched on the stem after {@link safePart}, which has already removed the trailing dots
 * and spaces Windows would ignore, so `CON .` is caught as `CON`. Superscript digits count too.
 */
const RESERVED = /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(\s*\..*)?$/i

/**
 * Makes one part of a file name safe for Windows, macOS and Linux alike.
 *
 * The characters those refuse are replaced, not dropped, so `A/B` stays readable as `A-B`.
 * Control characters (C0, DEL and C1) and format characters are dropped: the latter include the
 * bidirectional overrides and isolates, with which `x\u202Eexe.svg` displays as `xgvs.exe`, and
 * zero-width characters that make two names look alike. White space runs, including what a
 * dropped character left between two spaces, become one space, and leading or trailing dots and
 * spaces go, since Windows strips trailing ones and a leading dot hides a file.
 */
function safePart(text: string): string {
  return (
    text
      .replace(/[\p{Cc}\p{Cf}]/gu, '')
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/\s+/g, ' ')
      // Dots and spaces at either end, whatever their mix: "..x . " is "x".
      .replace(/^[\s.]+|[\s.]+$/g, '')
  )
}

/** The longest prefix of `text` whose UTF-8 fits in `budget` bytes, cut between code points. */
function fitBytes(text: string, budget: number): string {
  const encoder = new TextEncoder()
  let used = 0
  let kept = ''
  for (const character of text) {
    used += encoder.encode(character).length
    if (used > budget) break
    kept += character
  }
  return kept
}

/**
 * The file name of an export: `<project> – <title>.svg`, and `(original)` before the extension
 * for the original plan, so both can sit in one folder.
 *
 * Every part is made safe for a file system ({@link safePart}). A project without a name is left
 * out rather than written as a dangling dash; a title with nothing left becomes `plan`. The whole
 * name is capped at {@link NAME_MAX_BYTES} of UTF-8, cut between code points, and a stem Windows
 * reserves for a device ({@link RESERVED}) gets a leading `_`.
 */
export function layoutFilename(project: string, title: string, file: LayoutFile): string {
  const named = [safePart(project), safePart(title) || 'plan'].filter((part) => part !== '')
  const suffix =
    file === 'plan'
      ? ` (${msg('original', { desc: 'In the file name of the original plan, before .svg.' })})`
      : ''
  const tail = `${suffix}.svg`
  const whole = named.join(' – ')
  const budget = NAME_MAX_BYTES - new TextEncoder().encode(tail).length - 1 // 1 for a `_`
  // A cut can end on a space or a dot, which Windows would strip; trimmed again after it.
  const stem = fitBytes(whole, budget).replace(/[\s.]+$/, '') || 'plan'
  return `${RESERVED.test(stem) ? '_' : ''}${stem}${tail}`
}

/**
 * Offers SVG bytes as a download, through an object URL that `offerDownload` revokes once the
 * click has been handled. No request leaves the page: the URL names a blob in this document.
 */
export function offerSvgDownload(bytes: Uint8Array, filename: string): void {
  offerDownload(bytes, filename, document, 'image/svg+xml')
}

/**
 * The original plan, as a file: the stored `plan.svg` sanitised again and serialised with
 * `XMLSerializer`, never `outerHTML` (spec, *Sanitising*: HTML serialisation of foreign content
 * is where mutation XSS comes from). The sanitiser also removes any device group, so a plan with
 * a forged group downloads as the bare plan. `undefined` when the sanitiser refuses it.
 */
async function originalPlan(plan: Uint8Array): Promise<Uint8Array | undefined> {
  const { sanitisePlan } = await import('./sanitise.js')
  const result = sanitisePlan(plan)
  if (!result.ok) return undefined
  return new TextEncoder().encode(new XMLSerializer().serializeToString(result.svg))
}

/**
 * Exports one layout's file (spec, *Export*), from a fresh read of its head, its drawing and the
 * devices.
 *
 * The plan with devices is offered first and written back afterwards, when this reader is a
 * writer and the stored copy is stale; a refused or failed write-back changes nothing about the
 * download, which is why it is swallowed (the next open regenerates it, as for any stale copy).
 * Never logged: the error may carry the plan's title.
 *
 * @param layoutId the head's id, `layout:<uuid>`
 * @param project the project's name, for the file name
 * @throws only when the local reads fail, or the sanitiser's chunk cannot be loaded
 */
export async function exportLayout(
  layoutId: string,
  file: LayoutFile,
  project: string,
  deps: LayoutExportDependencies,
): Promise<LayoutExportResult> {
  // Best effort: offline or refused, the copy here is as good a source as any, since the plan
  // never changes and the markers come from the head and devices, which are local.
  await deps.fetch?.([drawingIdOf(layoutId)]).catch(() => undefined)
  const [head, drawing, devices] = await Promise.all([
    deps.layouts.get(layoutId),
    deps.layouts.drawing(layoutId),
    deps.devices(),
  ])
  if (head === undefined) return 'gone'
  if (drawing === undefined) return 'unavailable'
  const filename = layoutFilename(project, head.title, file)
  if (file === 'plan') {
    const bytes = await originalPlan(drawing.plan)
    if (bytes === undefined) return 'unshowable'
    deps.download(bytes, filename)
    return 'downloaded'
  }
  const copy = await wovenCopy(drawing.plan, head, devices)
  if (copy === undefined) return 'unshowable'
  deps.download(copy.woven, filename)
  if (deps.writer && copy.wovenFrom !== drawing.wovenFrom) {
    await deps.layouts.saveWoven(drawing, copy.woven, copy.wovenFrom).catch(() => undefined)
  }
  return 'downloaded'
}
