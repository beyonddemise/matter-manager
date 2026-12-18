/**
 * Placing devices on a plan (#143, spec *Placing*): the geometry the pointer and the keyboard
 * share, and what a save writes into the head.
 *
 * Positions are SVG user units of the plan's `viewBox`, rounded to two decimals and clamped into
 * it (spec, *Document shape*): user units survive any rendering size, and they are what a reader
 * of the exported file expects to find. Every function here keeps that invariant, so a position
 * from a click, an arrow key or a save is always one the head may hold.
 *
 * @module
 */

import { uuidOf } from '../documents/ids.js'
import type { StoredDevice } from '../documents/types.js'
import { isWithinRoom } from '../rooms/path.js'
import type { Placement } from '../sync/merge.js'
import type { LayoutHead, ViewBox } from './head.js'

/** A position on a plan, in user units. */
export interface PlanPosition {
  readonly x: number
  readonly y: number
}

/** What placing did to one device before Save: a new position, or taken off the plan. */
export type PlacingChange = PlanPosition | 'removed'

/** One arrow-key step: 1 % of the `viewBox` side it moves along (spec, *Placing*). */
const STEP = 0.01
/** One Shift + arrow-key step: 10 %. */
const LARGE_STEP = 0.1

/** Two decimals, the precision a head stores. */
const round = (value: number): number => Math.round(value * 100) / 100

/** Rounds and clamps a position into the `viewBox`, so a marker can never leave the plan. */
function clamped(viewBox: ViewBox, x: number, y: number): PlanPosition {
  const [minX, minY, width, height] = viewBox
  return {
    x: round(Math.min(minX + width, Math.max(minX, x))),
    y: round(Math.min(minY + height, Math.max(minY, y))),
  }
}

/**
 * The position at a fraction of the plan's box: `0` the left or top edge, `1` the other.
 *
 * The inverse of `markerOffset`, and linear for the same reason: the box has the `viewBox`'s
 * aspect ratio and the plan is drawn `xMidYMid meet`, so the plan fills the box exactly. A
 * pointer outside the box (a drag past the edge) lands on the edge.
 */
export function pointOnPlan(viewBox: ViewBox, across: number, down: number): PlanPosition {
  const [minX, minY, width, height] = viewBox
  return clamped(viewBox, minX + across * width, minY + down * height)
}

/** The middle of the plan: where a device appears when it is placed from the list. */
export function planCentre(viewBox: ViewBox): PlanPosition {
  return pointOnPlan(viewBox, 0.5, 0.5)
}

/**
 * A position moved by one arrow-key step, or by ten with Shift.
 *
 * Each axis steps by its own side of the `viewBox`, so a step is the same share of the plan both
 * ways: on a wide plan, a step right is longer in user units than a step down.
 *
 * @param dx `-1` left, `1` right, `0` neither
 * @param dy `-1` up, `1` down, `0` neither
 */
export function nudged(
  viewBox: ViewBox,
  from: PlanPosition,
  dx: -1 | 0 | 1,
  dy: -1 | 0 | 1,
  large: boolean,
): PlanPosition {
  const step = large ? LARGE_STEP : STEP
  return clamped(viewBox, from.x + dx * step * viewBox[2], from.y + dy * step * viewBox[3])
}

/** How far across and down the plan a position is, in whole percent: what is announced. */
export function planPercent(
  viewBox: ViewBox,
  at: PlanPosition,
): { readonly across: number; readonly down: number } {
  const [minX, minY, width, height] = viewBox
  return {
    across: Math.round(((at.x - minX) / width) * 100),
    down: Math.round(((at.y - minY) / height) * 100),
  }
}

/**
 * The placements a save writes: the head's, with every change on top stamped `at`.
 *
 * - **A change** replaces the device's entry, a removal as a `removed` tombstone. The tombstone
 *   stays, so an older replica that still has the position cannot bring it back in a merge.
 * - **Every other entry is kept as it is**, `at` included. Restamping it would let this save win
 *   the per-entry merge over a move made meanwhile on another device.
 * - **A device that has moved out of the plan's room is pruned** (spec, *Who writes what*): it
 *   shows on no plan of this room, and its entry would only travel. So is a change of this
 *   session for such a device: it moved out while it was being placed.
 * - **A device this replica does not know is kept.** It may be deleted, or it may simply not have
 *   arrived yet while the head has; nothing here can tell which, and dropping the entry of a
 *   device placed on another phone a moment ago would lose that placement for good.
 *
 * Built with `Object.fromEntries`, so a `__proto__` key stays an entry (as in the merge).
 *
 * @param head the head as it is now: read again right before the save, so the write is on top
 *   of whatever arrived while placing
 * @param devices every device of the project, to tell a moved-out device from an unknown one
 */
export function placementsAfter(
  head: LayoutHead,
  changes: ReadonlyMap<string, PlacingChange>,
  at: string,
  devices: readonly StoredDevice[],
): Readonly<Record<string, Placement>> {
  const rooms = new Map(devices.map((device) => [uuidOf(device._id), device.room]))
  /** Unknown devices stay; known ones only while they are filed in the plan's room. */
  const belongs = (uuid: string): boolean => {
    if (!rooms.has(uuid)) return true
    const room = rooms.get(uuid)
    return room !== undefined && room !== '' && isWithinRoom(room, head.room)
  }
  const byDevice = new Map<string, Placement>(
    Object.entries(head.placements).filter(([uuid]) => belongs(uuid)),
  )
  // The same rule for the moves of this session: a device moved out of the room while it was
  // being placed would otherwise be written back by the very save that prunes it.
  for (const [uuid, change] of changes) {
    if (!belongs(uuid)) continue
    byDevice.set(
      uuid,
      change === 'removed' ? { removed: true, at } : { x: change.x, y: change.y, at },
    )
  }
  return Object.fromEntries(byDevice)
}
