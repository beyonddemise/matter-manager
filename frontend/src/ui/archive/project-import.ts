/**
 * Importing a project export: a zip of JSON documents becomes a new local-only project.
 *
 * Always a new project, never merged into an existing one: a merge would need a decision per
 * field about whose copy wins, and a new project can be shared afterwards like any other. The
 * file is read and every device validated before anything is written (`readZip`,
 * `readProjectArchive`); the write itself is all or nothing (`importLocalProject`).
 *
 * **Plans go through the plan import checks again** (#463), exactly as a plan chosen on the Rooms
 * page does (`preparePlan`: size, encoding, sanitising, the size after cleaning, `unstable`). The
 * archive came from somewhere else, so a plan in it is a file like any other. The stored plan is
 * the re-sanitised one, the head is given that plan's size, digest and `viewBox`, and the woven
 * copy is woven again from it and the imported devices; a `woven.svg` in the file is never read.
 * One plan that fails refuses the whole archive before anything is written.
 *
 * @module
 */

import type { LocalProjectEntry } from '../../data/index.js'
import {
  ARCHIVE_LIMITS,
  ArchiveError,
  type ImportedLayout,
  readProjectArchive,
} from '../../domain/archive/project-archive.js'
import { readZip, ZipError } from '../../domain/archive/zip.js'
import type { LayoutHead, StoredDevice, Unsaved } from '../../domain/index.js'
import { preparePlan } from '../layouts/import.js'
import { wovenCopy } from '../layouts/weave.js'
import {
  importLocalProject,
  type LayoutToImport,
  type LocalProjectDependencies,
  localProjectDefaults,
} from '../local-projects.js'
import { streamCodecs } from './codec.js'

/**
 * Runs one archived plan through the plan import checks, and says how to make what is stored.
 *
 * Only the check runs now, so a bad plan refuses the archive before anything is written. The
 * woven copy is made later, by {@link LayoutToImport.content}, when this layout is written: kept
 * from here, every layout's copy would be in memory at once. Only the checked bytes, digest and
 * `viewBox` are kept, not the sanitised DOM tree.
 *
 * The weave reads devices and a head as stored; neither has a revision or a stamp yet, and
 * neither is an input of the woven copy (`wovenFromOf`), so empty ones stand in.
 *
 * @param devices the imported devices, so the woven copy has its markers from the start
 * @throws {ArchiveError} `badLayout`, naming the plan's file, for a plan the checks refuse
 * @throws {Error} when the sanitiser's chunk cannot be loaded: not the file's fault
 */
async function prepareLayout(
  layout: ImportedLayout,
  devices: readonly Unsaved<StoredDevice>[],
): Promise<LayoutToImport> {
  const choice = await preparePlan(new Blob([layout.plan as BlobPart]))
  if (!choice.ok) {
    if (choice.problem.kind === 'viewer-unavailable') {
      throw new Error('The plan checks could not be loaded.')
    }
    throw new ArchiveError(
      'badLayout',
      `${layout.file}: the plan does not pass the import checks (${choice.problem.kind}).`,
      layout.file,
    )
  }
  const { bytes, digest, viewBox } = choice.plan
  const head: Unsaved<LayoutHead> = {
    ...layout.head,
    viewBox,
    plan: { bytes: bytes.length, digest },
  }
  return {
    head,
    content: async () => {
      const stand = { _rev: '', updatedAt: '' }
      const copy = await wovenCopy(
        bytes,
        { ...head, ...stand },
        devices.map((device) => ({ ...device, ...stand }) as StoredDevice),
      )
      // `preparePlan` refuses what does not sanitise again (`unstable`), so this cannot happen.
      if (copy === undefined) throw new Error('A checked plan did not sanitise again.')
      return { plan: bytes, woven: copy.woven, wovenFrom: copy.wovenFrom }
    },
  }
}

/** What an import did. */
export interface ImportResult {
  readonly entry: LocalProjectEntry
  /** How many devices were written. */
  readonly devices: number
  /** How many of them had no usable room and were filed under `Imported`. */
  readonly refiled: number
}

/**
 * Imports one export file.
 *
 * @param file the chosen file; its size is checked before it is read, so a huge one is refused
 *   without being held in memory whole
 * @param password for an export sealed with one (#307); a plain export ignores it
 * @throws {ZipError} for a file that is not a readable zip within the limits; `needsPassword`
 *   when it is encrypted and no password was given, `wrongPassword` for the wrong one
 * @throws {ArchiveError} for a zip that is not a project export, or holds a broken device or
 *   layout
 * @throws whatever storage throws, after removing what was written
 */
export async function importProjectFile(
  file: Blob,
  deps: LocalProjectDependencies = localProjectDefaults,
  password?: string,
): Promise<ImportResult> {
  if (file.size > ARCHIVE_LIMITS.maxBytes) {
    throw new ZipError('tooLarge', `The file is larger than ${ARCHIVE_LIMITS.maxBytes} bytes.`)
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  const imported = readProjectArchive(await readZip(bytes, streamCodecs, ARCHIVE_LIMITS, password))
  // One at a time: each plan is up to 2 MiB parsed into a DOM, and a phone need not hold all.
  const layouts: LayoutToImport[] = []
  for (const layout of imported.layouts) layouts.push(await prepareLayout(layout, imported.devices))
  const entry = await importLocalProject({ ...imported, layouts }, deps)
  return { entry, devices: imported.devices.length, refiled: imported.refiled }
}
