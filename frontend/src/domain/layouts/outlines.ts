/**
 * Room outlines (#464): a shape of the plan tagged as a room's outline, so the view can show and
 * select the room on the drawing and a placing announcement can say which room a marker is in.
 *
 * **A shape is named by its structural path** into the sanitised plan: the index of each element
 * among its parent's element children, from the root down (`[2, 0, 5]`). Plans often have no ids,
 * and the sanitiser removes some (`mm-` names), so an id would not do. The plan of a layout never
 * changes after import (the head's `plan.digest` pins it) and sanitising is deterministic, so the
 * path names the same shape on every replica. Resolving a path against the tree, and checking
 * that it lands on an eligible shape, is the DOM's half (`ui/layouts/outline-shapes.ts`); this is
 * the data half, with no DOM.
 *
 * **The stored map may hold what no writer meant.** Two replicas may outline one shape for two
 * rooms, a merge of two spellings may leave two outlines for one room, and a rename on a replica
 * that had not yet seen an outline may leave it under a room that is no longer in the plan. The
 * merge keeps all of it, since every replica must reach the same map. {@link liveOutlines} then
 * decides what is shown, by rules that depend only on the map.
 *
 * @module
 */

import { isWithinRoom, roomPathKey } from '../rooms/path.js'
import type { Outline } from '../sync/merge.js'
import type { LayoutHead } from './head.js'

/** A shape's structural path into the sanitised plan. */
export type ShapePath = readonly number[]

/** What tagging did to one room before Save: a shape outlines it, or its outline was taken off. */
export type OutlineChange = ShapePath | 'removed'

/** One room outlined on a plan, as {@link liveOutlines} answers it. */
export interface RoomOutline {
  /** The room's path, as the head keys it. */
  readonly room: string
  readonly shape: ShapePath
}

/** Deeper than any plan the import accepts (64 levels, import check 6). */
const MAX_DEPTH = 64
/** More children than any plan the import accepts can have (100,000 elements, check 6). */
const MAX_INDEX = 100_000

/**
 * Whether a value can be a shape path: 1 to 64 whole indexes from 0 to 99,999. Anything else
 * could not name an element of a plan the import accepts, so a reader drops it.
 */
export function isShapePath(value: unknown): value is ShapePath {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_DEPTH &&
    value.every((index) => Number.isSafeInteger(index) && index >= 0 && index < MAX_INDEX)
  )
}

/** Compares two strings by code point. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** A shape path as one key, for "the same shape". */
const shapeKey = (shape: ShapePath): string => shape.join('/')

/** Keeps the greatest value per key by `compare`, in a `Map` (so `__proto__` is a key). */
function greatestBy<T>(
  items: readonly T[],
  key: (item: T) => string,
  compare: (a: T, b: T) => number,
): T[] {
  const best = new Map<string, T>()
  for (const item of items) {
    const existing = best.get(key(item))
    if (existing === undefined || compare(item, existing) > 0) best.set(key(item), item)
  }
  return [...best.values()]
}

/**
 * The outlines a plan shows: at most one per room, at most one room per shape, only rooms inside
 * the plan's own room, sorted by room path in code-point order.
 *
 * - **One per room:** spellings of one room (`Kitchen`, `kitchen`) are one room
 *   (`roomPathKey`); the latest outline among them wins, a tie going to the larger path text,
 *   then to the larger shape path as text.
 * - **One room per shape:** of the rooms left on one shape, the latest outline wins, a tie going
 *   to the larger room path.
 *
 * Every rule compares values of the map alone, so every replica shows the same outlines. Whether
 * a shape path still resolves in the plan is the caller's check, against the tree.
 */
export function liveOutlines(head: Pick<LayoutHead, 'room' | 'outlines'>): readonly RoomOutline[] {
  type Live = RoomOutline & { readonly at: string }
  const live: Live[] = Object.entries(head.outlines ?? {}).flatMap(([room, entry]) =>
    entry.removed === true || !isWithinRoom(room, head.room)
      ? []
      : [{ room, shape: entry.shape, at: entry.at }],
  )
  const byAtThenRoom = (a: Live, b: Live): number =>
    compareText(a.at, b.at) || compareText(a.room, b.room)
  const perRoom = greatestBy(
    live,
    (outline) => roomPathKey(outline.room),
    (a, b) => byAtThenRoom(a, b) || compareText(shapeKey(a.shape), shapeKey(b.shape)),
  )
  return greatestBy(perRoom, (outline) => shapeKey(outline.shape), byAtThenRoom)
    .map(({ room, shape }) => ({ room, shape }))
    .sort((a, b) => compareText(a.room, b.room))
}

/**
 * The outlines a save writes: the head's, with every change on top stamped `at`, as
 * `placementsAfter` writes placements.
 *
 * - **A change** replaces the room's entry; taking an outline off writes a `removed` tombstone,
 *   so an older replica cannot bring it back in a merge.
 * - **Every other entry is kept as it is**, `at` included, so this save does not win the merge
 *   over an outline set meanwhile on another device.
 * - **A room no longer inside the plan's room is pruned**, entry and change alike: it can never
 *   show on this plan (a rename on another replica moved it out).
 *
 * Keys in code-point order, built with `Object.fromEntries` so a `__proto__` room stays an entry.
 */
export function outlinesAfter(
  head: Pick<LayoutHead, 'room' | 'outlines'>,
  changes: ReadonlyMap<string, OutlineChange>,
  at: string,
): Readonly<Record<string, Outline>> {
  const inside = ([room]: readonly [string, unknown]): boolean => isWithinRoom(room, head.room)
  const byRoom = new Map<string, Outline>(Object.entries(head.outlines ?? {}).filter(inside))
  for (const [room, change] of changes) {
    if (!inside([room, change])) continue
    byRoom.set(room, change === 'removed' ? { removed: true, at } : { shape: [...change], at })
  }
  return Object.fromEntries([...byRoom].sort(([a], [b]) => compareText(a, b)))
}
