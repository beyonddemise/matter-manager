/**
 * The rooms a project has, derived from its devices and its layouts, and renaming one (ADR 0021,
 * amended by ADR 0023).
 *
 * There is no room document. A device carries its room's path, and so does a layout head
 * (#143), so the rooms that exist are exactly the paths those carry, and this module works them
 * out. A room appears when the first device or plan is filed under it and is gone when the last
 * one leaves; nothing has to be kept in step with anything.
 *
 * `path.ts` answers questions about one path. This is the layer above: the whole list, and what
 * a rename does to the devices in it. Like `documents/`, it **plans and does not write**, and a
 * rename returns only the devices that change, because on a shared project each document
 * rewritten is a document somebody else's phone downloads.
 *
 * @module
 */

import type { StoredDevice, Unsaved } from '../documents/types.js'
import type { LayoutHead } from '../layouts/head.js'
import type { ShapePath } from '../layouts/outlines.js'
import type { Outline } from '../sync/merge.js'
import {
  compareRoomPaths,
  isWithinRoom,
  renameRoomPath,
  roomPathKey,
  splitRoomPath,
} from './path.js'

/** One room, as the Rooms page lists it. */
export interface Room {
  /** The {@link roomPathKey} every spelling shares. Stable across spellings and replicas. */
  readonly key: string
  /**
   * Every distinct path the devices in this room carry, in {@link compareRoomPaths} order.
   *
   * Usually one. More than one when two people typed the room differently before their devices
   * synced (`Kitchen` and `kitchen`). None is chosen as the room's real name: the page shows
   * them all and offers a merge, so nobody's spelling quietly wins.
   */
  readonly spellings: readonly [string, ...string[]]
  /** Devices filed exactly here, disabled ones included. Sub-rooms count separately. */
  readonly deviceCount: number
  /**
   * How many of {@link deviceCount} are drafts (#358). A draft with a room is in it like any
   * device (ADR 0021); the Rooms page says how many, so the count is not taken for finished work.
   */
  readonly draftCount: number
  /**
   * Layouts (plans) filed exactly here (#143). A room with a plan and no device is still a room,
   * so a floor plan can be imported before anything is filed under the floor.
   */
  readonly layoutCount: number
}

/** Compares two strings by code point, returning the usual negative, zero or positive. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The rooms the devices and the layouts are in, sorted by path.
 *
 * Disabled devices count: a device somebody switched off is still in a room, and a room that
 * vanished from the list while its only device was out of service would be a rename nobody can
 * reach. A device with no usable path (an empty or missing `room`) belongs to no room.
 *
 * A layout's room counts like a device's, and its spelling joins the room's spellings, so a
 * plan filed as `ground floor` shows up in the merge the Rooms page offers like any device.
 *
 * @param devices every device in the project
 * @param compare how two path segments order. Defaults to code-point order; the web layer passes
 *   its locale collator so the list sorts as the device list does.
 * @param layouts every readable layout head in the project (`readLayoutHead`). Last and
 *   optional, so a caller that does not read layouts yet lists the rooms of its devices.
 */
export function roomsOf(
  devices: readonly StoredDevice[],
  compare: (a: string, b: string) => number = compareText,
  layouts: readonly LayoutHead[] = [],
): readonly Room[] {
  const byKey = new Map<
    string,
    { spellings: Set<string>; deviceCount: number; draftCount: number; layoutCount: number }
  >()
  /** Files one path under its room's key, adding to whichever counts the caller names. */
  const file = (path: string, add: { device: number; draft: number; layout: number }): void => {
    const key = roomPathKey(path)
    if (key === '') return
    const entry = byKey.get(key)
    if (entry === undefined) {
      byKey.set(key, {
        spellings: new Set([path]),
        deviceCount: add.device,
        draftCount: add.draft,
        layoutCount: add.layout,
      })
    } else {
      entry.spellings.add(path)
      entry.deviceCount += add.device
      entry.draftCount += add.draft
      entry.layoutCount += add.layout
    }
  }
  for (const device of devices) {
    // `?? ''`: a document written before ADR 0021 has `roomId` and no `room`. No repair is
    // made (ADR 0021), but it must not crash the page that lists rooms.
    file(device.room ?? '', { device: 1, draft: device.status === 'draft' ? 1 : 0, layout: 0 })
  }
  for (const layout of layouts) file(layout.room, { device: 0, draft: 0, layout: 1 })

  // Code point breaks a tie, so spellings the collator calls equal (a composed and a decomposed
  // `Küche`) still come out in one order on every replica, whatever order the devices came in.
  const byPath = (a: string, b: string): number =>
    compareRoomPaths(a, b, compare) || compareText(a, b)
  return [...byKey]
    .map(([key, { spellings, deviceCount, draftCount, layoutCount }]) => ({
      key,
      spellings: [...spellings].sort(byPath) as [string, ...string[]],
      deviceCount,
      draftCount,
      layoutCount,
    }))
    .sort((a, b) => byPath(a.spellings[0], b.spellings[0]))
}

/**
 * Where a rename files `path`: {@link renameRoomPath}, except that a rename into the room's own
 * subtree (`Floor` to `Floor/New`) leaves what is already under the target where it is.
 *
 * Why: such a target is itself inside `from`, so a document already moved there, by the first
 * attempt of a rename that failed part-way, would be matched again and nested once more
 * (`Floor/New/New`). Leaving it makes the retry safe, and reads as the reader meant it: move
 * `Floor`'s contents under `Floor/New`. Only a strictly deeper target counts, so renaming onto
 * another spelling of the same room (a merge) still rewrites every spelling.
 */
function renamedPath(path: string, from: string, to: string): string {
  const intoOwnSubtree =
    isWithinRoom(to, from) && splitRoomPath(to).length > splitRoomPath(from).length
  if (intoOwnSubtree && isWithinRoom(path, to)) return path
  return renameRoomPath(path, from, to)
}

/**
 * Renames a room and everything inside it, returning only the devices that change.
 *
 * Every spelling of `from`, and of every room inside it, is rewritten (see `renameRoomPath`), so
 * renaming is also how two spellings are merged into one. Renaming onto a room that already
 * exists simply files these devices there too; that is a merge, and it needs no special case
 * because a room is nothing but the devices in it.
 *
 * Safe to repeat after a partial failure: a device already renamed is no longer inside `from`,
 * so it is not matched a second time. A rename into the room's own subtree (`Kitchen` to
 * `Kitchen/Old`) is safe too, because what is already under the target stays (see
 * {@link renamedPath}).
 *
 * @param devices every device in the project
 * @param from any spelling of the room to rename
 * @param to its new path, which may be deeper or shallower than the old one
 * @throws {RoomPathError} If `from` or `to` is not a usable room path.
 */
export function renameRoom(
  devices: readonly StoredDevice[],
  from: string,
  to: string,
): readonly Unsaved<StoredDevice>[] {
  return devices.flatMap((device) => {
    const path = device.room ?? ''
    if (path === '') return []
    const renamed = renamedPath(path, from, to)
    if (renamed === path) return []
    // `updatedAt` dropped rather than carried: the repository owns the stamp, and it is half of
    // the total order the conflict merge depends on (ADR 0010).
    const { updatedAt: _stamp, ...rest } = device
    return [{ ...rest, room: renamed }]
  })
}

/**
 * A head's outlines after a rename (#464), or `undefined` when none changes.
 *
 * Each outline of a room inside `from` moves to the room's new path: a `removed` tombstone under
 * the old path, so an older replica cannot bring it back, and the outline under the new one,
 * both stamped `at` so they win the merge over what the rename replaced. An outline whose room
 * leaves the plan's room (`room`, after the rename) is only tombstoned: a plan outlines only
 * rooms inside its own. A tombstone stays where it is, since there is nothing to move.
 */
function renamedOutlines(
  outlines: Readonly<Record<string, Outline>> | undefined,
  room: string,
  from: string,
  to: string,
  at: string,
): Readonly<Record<string, Outline>> | undefined {
  if (outlines === undefined) return undefined
  const byRoom = new Map(Object.entries(outlines))
  // Spellings of one room rename to one room, so of the outlines moving to it the one that
  // showed moves: the latest, then the larger path, then the larger shape, as `liveOutlines`
  // chooses. Every source keeps a tombstone.
  type Moved = {
    readonly path: string
    readonly renamed: string
    readonly shape: ShapePath
    readonly at: string
  }
  const moving = new Map<string, Moved>()
  const shows = (a: Moved, b: Moved): boolean =>
    (compareText(a.at, b.at) ||
      compareText(a.path, b.path) ||
      compareText(a.shape.join('/'), b.shape.join('/'))) > 0
  for (const [path, entry] of Object.entries(outlines)) {
    if (entry.removed === true) continue
    const renamed = renamedPath(path, from, to)
    if (renamed === path) continue
    byRoom.set(path, { removed: true, at })
    const moved = { path, renamed, shape: entry.shape, at: entry.at }
    const key = roomPathKey(renamed)
    const rival = moving.get(key)
    if (rival === undefined || shows(moved, rival)) moving.set(key, moved)
  }
  const changed = moving.size > 0
  for (const { renamed, shape } of moving.values())
    if (isWithinRoom(renamed, room)) byRoom.set(renamed, { shape, at })
  // `Object.fromEntries` and code-point order, as the merge writes the map.
  return changed ? Object.fromEntries([...byRoom].sort(([a], [b]) => compareText(a, b))) : undefined
}

/**
 * Renames a room in the layout heads filed in it or below it, returning only the heads that
 * change (#143). The layout half of a rename: the caller saves these beside {@link renameRoom}'s
 * devices, so a plan moves with its room, offline included (heads are always local).
 *
 * `room` changes, with `roomAt`, on a head filed in the renamed room or below it. The drawing is
 * not touched, since the room is not in it. `roomAt` is stamped with `at` because the head merge
 * orders `room` by `roomAt`, not `updatedAt`: without it, a placement save made on a replica that
 * still had the old room would move the plan back. `updatedAt` is dropped, as `renameRoom` drops
 * it, because the repository owns that stamp.
 *
 * `outlines` (#464) changes on any head that outlines a renamed room, its own room renamed or not
 * (a floor plan outlining the kitchen that becomes the cuisine): see {@link renamedOutlines}.
 *
 * A separate function rather than more of `renameRoom`'s result, so that `renameRoom`'s callers
 * stay as they are until the layout repository exists to save heads (#143 PR 4). Same matching,
 * same retry safety: a head already renamed is no longer inside `from`, and an outline already
 * moved is a tombstone.
 *
 * @param layouts every readable layout head in the project
 * @param from any spelling of the room to rename
 * @param to its new path
 * @param at when the rename happens, ISO-8601 UTC. Passed in, because `core` reads no clock.
 * @throws {RoomPathError} If `from` or `to` is not a usable room path.
 */
export function renameRoomLayouts(
  layouts: readonly LayoutHead[],
  from: string,
  to: string,
  at: string,
): readonly Unsaved<LayoutHead>[] {
  return layouts.flatMap((layout) => {
    const renamed = renamedPath(layout.room, from, to)
    const outlines = renamedOutlines(layout.outlines, renamed, from, to, at)
    if (renamed === layout.room && outlines === undefined) return []
    const { updatedAt: _stamp, ...rest } = layout
    return [
      {
        ...rest,
        ...(renamed === layout.room ? {} : { room: renamed, roomAt: at }),
        ...(outlines === undefined ? {} : { outlines }),
      },
    ]
  })
}
