/**
 * The layout head, `layout:<uuid>` (#143, ADR 0023): what every replica knows about a plan
 * without downloading its drawing.
 *
 * A layout is two documents sharing a uuid. The head holds the room, the title, the plan's
 * geometry and digest, and the device positions, and replicates like a device. The drawing
 * (`drawing:<uuid>`) holds the SVGs and is fetched on demand. Positions live here, as data, so
 * that two offline edits merge (`mergeLayoutHead`); the woven SVG is generated from them.
 *
 * **A head is untrusted on read.** Any member's client, or a direct CouchDB write, may have
 * produced it, so {@link readLayoutHead} checks every field before anything renders it.
 *
 * @module
 */

import { documentTypeOf, isSafeUuid } from '../documents/ids.js'
import { roomPathProblem } from '../rooms/path.js'
import type { LayoutRevision, Outline, Placement } from '../sync/merge.js'
import { isShapePath } from './outlines.js'

/** The longest title a layout may have, in characters (code points), not UTF-16 units. */
export const LAYOUT_TITLE_MAX = 120

/** `minX`, `minY`, `width`, `height` of the sanitised plan, in SVG user units. */
export type ViewBox = readonly [number, number, number, number]

/** The stored `plan.svg`, described so a phone can say how big the download is before it starts. */
export interface PlanSummary {
  /** Its size in bytes. */
  readonly bytes: number
  /** `sha256-<base64>` of its bytes, an input of the woven copy's `wovenFrom`. */
  readonly digest: string
}

/** A layout head as stored. See the module documentation and the #143 spec, *Document shape*. */
export interface LayoutHead extends LayoutRevision {
  readonly type: 'layout'
  readonly viewBox: ViewBox
  readonly plan: PlanSummary
  readonly createdAt: string
}

/** `sha256-` and the 44-character base64 of a 32-byte digest. */
const SHA256_DIGEST = /^sha256-[A-Za-z0-9+/]{43}=$/

/** Whether a value is a plain object a JSON document could hold (not `null`, not an array). */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A timestamp field: only its presence as text is checked, since the merge compares it as text. */
const isStamp = (value: unknown): value is string => typeof value === 'string' && value !== ''

/** Whether a title is 1 to {@link LAYOUT_TITLE_MAX} characters with something visible in it. */
export const isTitle = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && [...value].length <= LAYOUT_TITLE_MAX

/** Four finite numbers with a positive width and height: anything else cannot map a pointer. */
const isViewBox = (value: unknown): value is ViewBox =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.every((part) => typeof part === 'number' && Number.isFinite(part)) &&
  (value[2] as number) > 0 &&
  (value[3] as number) > 0

const isPlanSummary = (value: unknown): value is PlanSummary =>
  isRecord(value) &&
  Number.isSafeInteger(value.bytes) &&
  (value.bytes as number) > 0 &&
  typeof value.digest === 'string' &&
  SHA256_DIGEST.test(value.digest)

/**
 * Whether one entry of `placements` is usable: a removal (`removed: true`) or a position with a
 * finite `x` and `y`, either with an `at`. Coordinates outside the `viewBox` are not refused:
 * the writer clamps, and a reader showing a marker at the edge loses nothing.
 */
const isPlacement = (value: unknown): value is Placement =>
  isRecord(value) &&
  isStamp(value.at) &&
  (value.removed === true ||
    (value.removed === undefined &&
      typeof value.x === 'number' &&
      Number.isFinite(value.x) &&
      typeof value.y === 'number' &&
      Number.isFinite(value.y)))

/**
 * Whether one entry of `outlines` (#464) is usable: a removal, or a shape path with an `at`. The
 * path is checked for form only; whether it lands on an eligible shape of this plan is asked of
 * the tree when one is drawn, and a path that does not is ignored there.
 */
const isOutline = (value: unknown): value is Outline =>
  isRecord(value) &&
  isStamp(value.at) &&
  (value.removed === true
    ? value.shape === undefined
    : value.removed === undefined && isShapePath(value.shape))

/**
 * The most outline entries, tombstones included, a head is read with (review of #472). A plan
 * has one per room, and no house has a thousand rooms on one plan; without a bound, an archive
 * or a replica could drive unbounded work through every read, merge and export. Past it the
 * entries first by code point are kept, so every replica keeps the same ones.
 */
const MAX_OUTLINES = 1_000

/**
 * The outlines of a head as read: `undefined` when it has none, or none that is a map, and
 * otherwise only the entries keyed by a usable room path and of a usable form.
 *
 * `outlines` is newer than the head (#464), so a head whose `outlines` is not a map stays
 * readable without it rather than becoming "This plan cannot be shown": one bad field a later
 * feature added must not hide a plan and its placements.
 */
function readOutlines(value: unknown): Readonly<Record<string, Outline>> | undefined {
  if (!isRecord(value)) return undefined
  const usable = Object.entries(value).filter(
    ([room, entry]) => roomPathProblem(room) === null && isOutline(entry),
  )
  const kept =
    usable.length <= MAX_OUTLINES
      ? usable
      : usable.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_OUTLINES)
  return Object.fromEntries(kept) as Readonly<Record<string, Outline>>
}

/**
 * Reads a layout head from the database, or `undefined` when it cannot be shown.
 *
 * Two levels, because the spec asks for both:
 *
 * - **An invalid head field** (id, type, revision, room, title, `viewBox`, plan, a timestamp,
 *   `placements` not being a map) makes the whole head unreadable. The Rooms page lists it as
 *   "This plan cannot be shown" and offers Delete.
 * - **An invalid placement** (a key that is not a device uuid, a non-finite coordinate, no `at`)
 *   is dropped from what is returned, and the rest of the head is kept. One bad marker must not
 *   hide a plan. So is an invalid outline (#464): a key that is not a room path, a shape path of
 *   the wrong form, no `at`; and `outlines` that is not a map is read as none.
 *
 * Nothing is repaired on disk: this reads. Fields this version does not know are kept, so a
 * head written by a later version still reads, as `isProjectDocument` allows. A valid head comes
 * back as it was given.
 */
export function readLayoutHead(value: unknown): LayoutHead | undefined {
  if (!isRecord(value)) return undefined
  const valid =
    typeof value._id === 'string' &&
    documentTypeOf(value._id) === 'layout' &&
    typeof value._rev === 'string' &&
    value.type === 'layout' &&
    typeof value.room === 'string' &&
    roomPathProblem(value.room) === null &&
    isTitle(value.title) &&
    isViewBox(value.viewBox) &&
    isPlanSummary(value.plan) &&
    isRecord(value.placements) &&
    isStamp(value.roomAt) &&
    isStamp(value.titleAt) &&
    isStamp(value.createdAt) &&
    isStamp(value.updatedAt)
  if (!valid) return undefined

  const entries = Object.entries(value.placements as Record<string, unknown>)
  const kept = entries.filter(([device, entry]) => isSafeUuid(device) && isPlacement(entry))
  const outlines = readOutlines(value.outlines)
  const outlinesKept =
    value.outlines === undefined ||
    (outlines !== undefined &&
      Object.keys(outlines).length === Object.keys(value.outlines as object).length)
  if (kept.length === entries.length && outlinesKept) return value as unknown as LayoutHead
  // `Object.fromEntries`, not assignment: a `__proto__` key must stay an entry (see the merge).
  const { outlines: _stored, ...rest } = value
  return {
    ...rest,
    placements: Object.fromEntries(kept),
    ...(outlines === undefined ? {} : { outlines }),
  } as unknown as LayoutHead
}
