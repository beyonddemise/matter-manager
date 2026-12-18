/**
 * What a layout shows over its plan (#143, spec *Viewing*): which devices have a marker, where,
 * and which are listed as "Not on the plan".
 *
 * **Markers come from the head and the live devices**, never from the woven copy. So a device
 * renamed, completed or moved out of the plan's room elsewhere shows as it is now, whether or not
 * anyone has regenerated `woven.svg` yet.
 *
 * @module
 */

import { uuidOf } from '../documents/ids.js'
import type { StoredDevice } from '../documents/types.js'
import { isWithinRoom } from '../rooms/path.js'
import type { LayoutHead, ViewBox } from './head.js'
import { type WovenDevice, wovenDeviceOf } from './woven-device.js'

/** Where a marker sits in its box, in percent from the box's left and top edges. */
export interface MarkerOffset {
  readonly left: number
  readonly top: number
}

/** A device with a marker on a plan. */
export interface PlacedDevice extends MarkerOffset {
  readonly device: StoredDevice
}

/** The devices of one layout: with a marker, and in the layout's room without one. */
export interface LayoutDevices {
  /** In name order, which is also the order Tab walks the markers in. */
  readonly placed: readonly PlacedDevice[]
  /** In name order: listed under "Not on the plan". */
  readonly unplaced: readonly StoredDevice[]
}

/** Keeps a percentage on the plan: `0` to `100`. */
const clampPercent = (value: number): number => Math.min(100, Math.max(0, value))

/**
 * Maps a position in SVG user units onto the plan's box, in percent.
 *
 * Linear, with no transform matrix, because the box has the `viewBox`'s aspect ratio and the
 * plan is drawn with `xMidYMid meet`: the plan fills the box exactly, so `left = (x − minX) /
 * width`. Clamped, because a head may hold a position outside the box (a direct write, or a
 * plan whose geometry changed), and a marker off the plan could not be seen or reached.
 */
export function markerOffset(viewBox: ViewBox, x: number, y: number): MarkerOffset {
  const [minX, minY, width, height] = viewBox
  return {
    left: clampPercent(((x - minX) / width) * 100),
    top: clampPercent(((y - minY) / height) * 100),
  }
}

/**
 * Orders devices by name, with an unnamed draft after every named device: it has no name to
 * file it under, and "Untitled draft" sorting among the U's would read as a device so named.
 */
const byName =
  (compare: (a: string, b: string) => number) =>
  (a: StoredDevice, b: StoredDevice): number => {
    if (a.name === undefined || b.name === undefined) {
      return Number(a.name === undefined) - Number(b.name === undefined)
    }
    return compare(a.name, b.name)
  }

/** Whether a device is filed in the layout's room or in a room inside it. */
const inRoomOf = (head: LayoutHead, device: StoredDevice): boolean =>
  device.room !== undefined && device.room !== '' && isWithinRoom(device.room, head.room)

/** The device's live position on a head, or `undefined` when it has none or it was removed. */
const positionOn = (head: LayoutHead, device: StoredDevice) => {
  const uuid = uuidOf(device._id)
  if (uuid === undefined || !Object.hasOwn(head.placements, uuid)) return undefined
  const entry = head.placements[uuid]
  return entry === undefined || entry.removed === true ? undefined : entry
}

/**
 * Splits the devices of a layout's room into placed and not yet placed.
 *
 * A device outside the room is in neither, even with a position: it was moved out elsewhere, and
 * its entry is pruned at the next save (spec, *Who writes what*). A removal tombstone counts as
 * no position.
 *
 * @param compare how names are ordered: the interface's locale, as everywhere else
 */
export function layoutDevices(
  head: LayoutHead,
  devices: readonly StoredDevice[],
  compare: (a: string, b: string) => number,
): LayoutDevices {
  const placed: PlacedDevice[] = []
  const unplaced: StoredDevice[] = []
  for (const device of [...devices].sort(byName(compare))) {
    if (!inRoomOf(head, device)) continue
    const position = positionOn(head, device)
    if (position === undefined) unplaced.push(device)
    else placed.push({ device, ...markerOffset(head.viewBox, position.x, position.y) })
  }
  return { placed, unplaced }
}

/**
 * The layouts a device has a marker on, by title: the device page's "On plans" list.
 *
 * The same rule as {@link layoutDevices}: a position on a plan whose room the device has left
 * does not count.
 */
export function layoutsPlacing(
  heads: readonly LayoutHead[],
  device: StoredDevice,
  compare: (a: string, b: string) => number,
): readonly LayoutHead[] {
  return heads
    .filter((head) => inRoomOf(head, device) && positionOn(head, device) !== undefined)
    .sort((a, b) => compare(a.title, b.title))
}

/** One device as the woven copy carries it: its woven fields and its position in user units. */
export interface WovenPlacement {
  readonly device: WovenDevice
  readonly x: number
  readonly y: number
}

/**
 * The placements the woven copy carries (spec, *The woven copy*): exactly the markers the view
 * shows, by the same rule as {@link layoutDevices}, projected onto {@link WovenDevice}.
 *
 * Sorted by device id in code-point order, not by name: the order is an input of `wovenFrom` and
 * of the woven bytes, and it must not depend on the reader's locale, or two writers in different
 * languages would never agree that the copy is current. A device whose id cannot be linked to is
 * left out (`wovenDeviceOf`).
 */
export function wovenPlacements(
  head: LayoutHead,
  devices: readonly StoredDevice[],
): readonly WovenPlacement[] {
  const woven: WovenPlacement[] = []
  for (const device of devices) {
    if (!inRoomOf(head, device)) continue
    const position = positionOn(head, device)
    const projected = position === undefined ? undefined : wovenDeviceOf(device)
    if (position === undefined || projected === undefined) continue
    woven.push({ device: projected, x: position.x, y: position.y })
  }
  return woven.sort((a, b) =>
    a.device.uuid < b.device.uuid ? -1 : a.device.uuid > b.device.uuid ? 1 : 0,
  )
}
