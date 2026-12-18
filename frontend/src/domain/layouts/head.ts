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
import type { LayoutRevision, Placement } from '../sync/merge.js'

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
 * Reads a layout head from the database, or `undefined` when it cannot be shown.
 *
 * Two levels, because the spec asks for both:
 *
 * - **An invalid head field** (id, type, revision, room, title, `viewBox`, plan, a timestamp,
 *   `placements` not being a map) makes the whole head unreadable. The Rooms page lists it as
 *   "This plan cannot be shown" and offers Delete.
 * - **An invalid placement** (a key that is not a device uuid, a non-finite coordinate, no `at`)
 *   is dropped from what is returned, and the rest of the head is kept. One bad marker must not
 *   hide a plan.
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
  if (kept.length === entries.length) return value as unknown as LayoutHead
  // `Object.fromEntries`, not assignment: a `__proto__` key must stay an entry (see the merge).
  return { ...value, placements: Object.fromEntries(kept) } as unknown as LayoutHead
}
