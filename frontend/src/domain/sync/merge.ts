/**
 * Conflict merge strategies (ADR 0010).
 *
 * CouchDB detects conflicts and picks a winner, but it does not merge: the losing revision
 * stays in the tree where nothing surfaces it. For an embedded array like `remarks`, that
 * means a remark someone wrote offline **silently disappears from the interface**. Nobody
 * notices, so nobody reports it, and trust in the record erodes with no identifiable cause.
 *
 * These functions take `(winner, conflicts[])` and return the merged document. They are pure,
 * and that is a correctness requirement rather than a style preference.
 *
 * **Every ordering here is a pair whose second element is unique.** "Last write wins by
 * `updatedAt`" is not a total order — offline clients produce equal timestamps routinely, and
 * their clocks disagree. An ordering with undefined ties lets each replica pick a different
 * winner, and then the replicas **never converge**: each is internally consistent, they
 * disagree permanently, and no amount of further replication repairs it. That is strictly
 * worse than picking the "wrong" winner, because there is no longer a single answer to
 * converge on. Scalars order by `(updatedAt, _rev)`, remarks by `(createdAt, id)`, a layout's
 * placements by `(at, removed, x, y)`, its outlines by `(at, removed, shape)`, and its room and
 * title by `(roomAt, room)` and `(titleAt, title)`.
 *
 * **Nothing outside the documents may be consulted.** Not the clock, not arrival order, not
 * which replica is running. Every replica must compute the same result independently, with no
 * coordination — so the result must be a function of the set of revisions alone, including
 * which one CouchDB happened to label the winner.
 *
 * @module
 */

import { withCatalogBlock } from '../catalog/copy.js'

/** A remark on a device. Embedded in the device document, per ADR 0010. */
export interface Remark {
  /** A client-generated UUID. Positional identity would make "the same remark twice" and "two different remarks" indistinguishable. */
  readonly id: string
  readonly text: string
  readonly authorSub: string
  readonly authorName: string
  readonly createdAt: string
}

/** What the merge needs from any conflicting document. */
export interface Revision {
  readonly _id: string
  readonly _rev: string
  /** ISO-8601 UTC, which sorts chronologically as a string. */
  readonly updatedAt: string
}

/** A revision carrying embedded remarks. */
export interface RemarkBearing extends Revision {
  readonly remarks?: readonly Remark[]
}

/** Splits `generation-hash`, tolerating a malformed revision rather than throwing in a comparator. */
function parseRevision(rev: string): { readonly generation: number; readonly hash: string } {
  const separator = rev.indexOf('-')
  if (separator < 0) return { generation: 0, hash: rev }
  const generation = Number(rev.slice(0, separator))
  return {
    generation: Number.isFinite(generation) ? generation : 0,
    hash: rev.slice(separator + 1),
  }
}

/** Compares two strings, returning the usual negative, zero or positive. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Orders CouchDB revision ids: generation first, then hash.
 *
 * The generation is compared **numerically**. Comparing whole revision ids as strings is wrong
 * in a way that looks right — `'10-aaa' < '9-zzz'` lexicographically, so generation 10 would
 * lose to generation 9 and the newer write would be thrown away.
 */
export function compareRevisions(a: string, b: string): number {
  const left = parseRevision(a)
  const right = parseRevision(b)
  return left.generation !== right.generation
    ? left.generation - right.generation
    : compareText(left.hash, right.hash)
}

/** Orders revisions by `(updatedAt, _rev)` — the total order ADR 0010 requires for scalars. */
function compareForWinner(a: Revision, b: Revision): number {
  const byTime = compareText(a.updatedAt, b.updatedAt)
  return byTime !== 0 ? byTime : compareRevisions(a._rev, b._rev)
}

/**
 * The revision whose scalar fields win.
 *
 * @throws {RangeError} If given no revisions; there is no document to return and inventing one
 *   would be worse than failing loudly.
 */
export function latestRevision<T extends Revision>(revisions: readonly T[]): T {
  const [first, ...rest] = revisions
  if (first === undefined) {
    throw new RangeError('Cannot pick a latest revision from an empty list.')
  }
  return rest.reduce(
    (best, candidate) => (compareForWinner(candidate, best) > 0 ? candidate : best),
    first,
  )
}

/**
 * Unions the remarks of every revision by id, ordered by `(createdAt, id)`.
 *
 * Nothing is ever discarded — that is the whole point. Union alone would satisfy "nothing
 * lost" while producing a history in arbitrary order, which reads as corrupted even though no
 * data is missing, so the ordering is part of the contract.
 *
 * A remark id appearing in more than one revision with different text should not happen, since
 * remarks are immutable once written. It still needs a defined answer, and the answer is the
 * containing revision's `(updatedAt, _rev)` — the same rule as scalars. Leaving it undefined
 * would let two replicas keep different text for the same remark forever.
 */
export function mergeRemarks(revisions: readonly RemarkBearing[]): readonly Remark[] {
  const byId = new Map<string, { readonly remark: Remark; readonly from: Revision }>()

  for (const revision of revisions) {
    for (const remark of revision.remarks ?? []) {
      const existing = byId.get(remark.id)
      if (existing === undefined || compareForWinner(revision, existing.from) > 0) {
        byId.set(remark.id, { remark, from: revision })
      }
    }
  }

  return [...byId.values()]
    .map((entry) => entry.remark)
    .sort((a, b) => compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id))
}

/** A revision that may carry a catalogue block (`catalog/copy.ts`). */
export interface CatalogBearing {
  readonly catalogCheckedAt?: string
  /** The product a block describes is the one these name; see {@link catalogueSource}. */
  readonly vendorId?: number
  readonly productId?: number
}

/** A revision that may be a draft (#358): `status` absent means complete. */
export interface StatusBearing {
  readonly status?: 'draft'
}

/**
 * The revision whose catalogue block wins: the newest `catalogCheckedAt` among the revisions
 * naming the same product as `latest`, ties broken by the same `(updatedAt, _rev)` order as
 * scalars so that every replica picks the same one.
 *
 * Why the product: a draft's setup code can change between revisions (#358), and a block from a
 * revision with another code would pair this device's code with another product's name and
 * links - stamped `catalogCheckedAt`, so backfill would never correct it.
 */
function catalogueSource<T extends Revision & CatalogBearing>(
  revisions: readonly T[],
  latest: T,
): T | undefined {
  let best: T | undefined
  for (const revision of revisions) {
    if (revision.catalogCheckedAt === undefined) continue
    // Another revision's block only for a product both name, and name *known*: two revisions
    // without ids (an 11-digit code, a draft with none) could hold different codes.
    if (
      revision !== latest &&
      (revision.vendorId === undefined ||
        revision.vendorId !== latest.vendorId ||
        revision.productId !== latest.productId)
    ) {
      continue
    }
    if (
      best === undefined ||
      compareText(revision.catalogCheckedAt, best.catalogCheckedAt ?? '') > 0 ||
      (revision.catalogCheckedAt === best.catalogCheckedAt && compareForWinner(revision, best) > 0)
    ) {
      best = revision
    }
  }
  return best
}

/**
 * Merges conflicting revisions of a device.
 *
 * Scalars come from the latest revision; remarks are unioned across all of them; the
 * catalogue block comes, whole, from the revision that consulted the catalogue last. The block
 * has its own clock (`catalogCheckedAt`) because it is written by backfill, not by the person
 * editing: a newer rename that never saw the lookup must not erase what the lookup found.
 *
 * **A complete revision beats a draft** (#358): the scalars come from the latest *complete*
 * revision when there is one, and from the latest draft only when every revision is a draft.
 * Otherwise a draft saved offline on one replica after the same draft was finished on another
 * would turn the finished device back into a draft. The draft side's newer values are not carried
 * across: only the complete revision passed `planNewDevice`'s checks, and the merge, which every
 * replica runs alike, holds no planner. Its remarks survive, as always.
 *
 * The result does not depend on which revision arrived as `winner`, so two replicas merging the
 * same conflict independently reach the same document: both rules are functions of the set.
 */
export function mergeDevice<T extends RemarkBearing & CatalogBearing & StatusBearing>(
  winner: T,
  conflicts: readonly T[],
): T {
  const revisions = [winner, ...conflicts]
  const complete = revisions.filter((revision) => revision.status !== 'draft')
  const latest = latestRevision(complete.length > 0 ? complete : revisions)
  const merged = { ...latest, remarks: mergeRemarks(revisions) }
  const source = catalogueSource(revisions, latest)
  return source === undefined || source === latest ? merged : withCatalogBlock(merged, source)
}
/** Where a device sits on a layout (#143), in the plan's SVG user units: the marker's centre. */
export interface PlacedEntry {
  readonly x: number
  readonly y: number
  /** When this position was set. ISO-8601 UTC; the entry's own clock, not the head's. */
  readonly at: string
  readonly removed?: never
}

/**
 * A device taken off a layout. Kept, not deleted: without it, an older replica that still has
 * the placement would bring the device back in the next merge.
 */
export interface RemovedEntry {
  readonly removed: true
  readonly at: string
  readonly x?: never
  readonly y?: never
}

/** One entry of a layout's `placements` map, keyed by the device's uuid. */
export type Placement = PlacedEntry | RemovedEntry

/**
 * A shape of a plan as a room's outline (#464): its structural path into the sanitised plan, the
 * index of each element among its parent's element children from the root down (`[2, 0, 5]`).
 */
export interface OutlinedEntry {
  readonly shape: readonly number[]
  /** When this outline was set. ISO-8601 UTC; the entry's own clock, as a placement's. */
  readonly at: string
  readonly removed?: never
}

/** A room whose outline was taken off: kept, for the reason a placement's removal is. */
export interface ClearedEntry {
  readonly removed: true
  readonly at: string
  readonly shape?: never
}

/** One entry of a layout's `outlines` map, keyed by the room's path. */
export type Outline = OutlinedEntry | ClearedEntry

/**
 * What the merge needs from a layout head (`layouts/head.ts`).
 *
 * Declared here, as {@link RemarkBearing} is, so that the head type extends the merge's input
 * rather than the merge importing the layout module: the strategy and the document are then one
 * type, not two shapes that happen to agree.
 */
export interface LayoutRevision extends Revision {
  readonly room: string
  /** When `room` was last set (import, rename, merge). Orders `room`, so a placement save cannot undo a rename. */
  readonly roomAt: string
  readonly title: string
  /** When `title` was last set. Orders `title`, for the same reason. */
  readonly titleAt: string
  readonly placements: Readonly<Record<string, Placement>>
  /**
   * Which shape of the plan outlines which room (#464), keyed by room path. Absent on every head
   * written before #464, and kept absent by a merge of such heads.
   */
  readonly outlines?: Readonly<Record<string, Outline>>
}

/**
 * Orders two entries for one device: `at`, then a removal over a placement, then the larger
 * `x`, then the larger `y`.
 *
 * Why the entry and never the head that carries it: a merged head keeps the `updatedAt` of its
 * newest input, so a tie broken by the head would change when an unrelated head joins the
 * merge, and two replicas could keep different positions for one device forever. Every key here
 * is a value of the entry, so equal keys mean equal entries and the order is total.
 *
 * Why a removal wins a tie: a remove and a place at the same instant are both deliberate, and
 * keeping the device off the plan is the outcome that cannot show a marker nobody placed.
 */
function comparePlacements(a: Placement, b: Placement): number {
  const byTime = compareText(a.at, b.at)
  if (byTime !== 0) return byTime
  if (a.removed === true || b.removed === true) {
    return (a.removed === true ? 1 : 0) - (b.removed === true ? 1 : 0)
  }
  return a.x !== b.x ? a.x - b.x : a.y - b.y
}

/**
 * Unions every revision's placements by device, keeping the greatest entry of each by
 * {@link comparePlacements}, with the keys in code-point order so equal merges serialise alike.
 *
 * A `Map` and `Object.fromEntries`, never assignment into an object: a device uuid may be
 * `__proto__` (letters and underscores), and assigning that key would set a prototype instead
 * of adding an entry.
 */
function mergePlacements(
  revisions: readonly LayoutRevision[],
): Readonly<Record<string, Placement>> {
  const byDevice = new Map<string, Placement>()
  for (const revision of revisions) {
    for (const [device, entry] of Object.entries(revision.placements)) {
      const existing = byDevice.get(device)
      if (existing === undefined || comparePlacements(entry, existing) > 0) {
        byDevice.set(device, entry)
      }
    }
  }
  return Object.fromEntries([...byDevice].sort(([a], [b]) => compareText(a, b)))
}

/** Orders two shape paths index by index, as numbers; a path after every path it starts. */
function compareShapes(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const difference = (a[index] as number) - (b[index] as number)
    if (difference !== 0) return difference
  }
  return a.length - b.length
}

/**
 * Orders two outlines of one room as {@link comparePlacements} orders placements: `at`, then a
 * removal over an outline, then the larger shape path. Every key is the entry's own.
 */
function compareOutlines(a: Outline, b: Outline): number {
  const byTime = compareText(a.at, b.at)
  if (byTime !== 0) return byTime
  if (a.removed === true || b.removed === true) {
    return (a.removed === true ? 1 : 0) - (b.removed === true ? 1 : 0)
  }
  return compareShapes(a.shape, b.shape)
}

/**
 * Unions every revision's outlines by room, keeping the greatest entry of each by
 * {@link compareOutlines}, keys in code-point order. `undefined` when no revision has any, so a
 * merge of heads from before #464 writes none. A `Map` and `Object.fromEntries`, for the
 * `__proto__` reason {@link mergePlacements} gives.
 *
 * Two rooms may end up on one shape (two replicas outlined it for different rooms). The merge
 * keeps both, since every replica must reach the same map; `liveOutlines` decides which shows.
 */
function mergeOutlines(
  revisions: readonly LayoutRevision[],
): Readonly<Record<string, Outline>> | undefined {
  if (revisions.every((revision) => revision.outlines === undefined)) return undefined
  const byRoom = new Map<string, Outline>()
  for (const revision of revisions) {
    for (const [room, entry] of Object.entries(revision.outlines ?? {})) {
      const existing = byRoom.get(room)
      if (existing === undefined || compareOutlines(entry, existing) > 0) byRoom.set(room, entry)
    }
  }
  return Object.fromEntries([...byRoom].sort(([a], [b]) => compareText(a, b)))
}

/**
 * The revision whose value of one field wins: the latest by the field's own timestamp, a tie
 * going to the larger value in code-point order. Both keys are the field's, so the answer does
 * not depend on which head carried it.
 */
function latestBy<T>(
  revisions: readonly [T, ...T[]],
  at: (revision: T) => string,
  value: (revision: T) => string,
): T {
  return revisions.reduce((best, candidate) =>
    (compareText(at(candidate), at(best)) || compareText(value(candidate), value(best))) > 0
      ? candidate
      : best,
  )
}

/**
 * Merges conflicting revisions of a layout head (#143, ADR 0023).
 *
 * - `placements` is a union by device, each entry last-write-wins by its own `at`, removals
 *   included (see {@link comparePlacements} for ties).
 * - `outlines` (#464) merges like `placements`: a union by room, each entry last-write-wins by
 *   its own `at`, removals included (see {@link compareOutlines}).
 * - `room` and `title` are last-write-wins **per field**, by `roomAt` and `titleAt`, not by
 *   `updatedAt`. A placement save touches neither stamp, so a save made on a replica that still
 *   had the old room carries a newer `updatedAt` than an offline rename and would otherwise move
 *   the plan back.
 * - Everything else (`viewBox`, `plan`, `createdAt`, `updatedAt`, `_rev`, fields a later version
 *   adds) comes from the latest revision by `(updatedAt, _rev)`, as a device's scalars do. The
 *   import sets those once, so in practice they agree.
 *
 * Every rule is a function of the set of revisions, so the merge is commutative, associative
 * and idempotent, and does not depend on which revision CouchDB labelled the winner.
 */
export function mergeLayoutHead<T extends LayoutRevision>(winner: T, conflicts: readonly T[]): T {
  const revisions: readonly [T, ...T[]] = [winner, ...conflicts]
  const latest = latestRevision(revisions)
  const room = latestBy(
    revisions,
    (revision) => revision.roomAt,
    (revision) => revision.room,
  )
  const title = latestBy(
    revisions,
    (revision) => revision.titleAt,
    (revision) => revision.title,
  )
  const outlines = mergeOutlines(revisions)
  return {
    ...latest,
    room: room.room,
    roomAt: room.roomAt,
    title: title.title,
    titleAt: title.titleAt,
    placements: mergePlacements(revisions),
    ...(outlines === undefined ? {} : { outlines }),
  }
}
