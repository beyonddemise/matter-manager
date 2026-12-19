import { describe, expect, it } from 'vitest'
import type { DeviceDocument, DraftDeviceDocument } from '../../../src/domain/index.js'
import {
  documentId,
  type LayoutHead,
  RoomPathError,
  renameRoom,
  renameRoomLayouts,
  roomPathKey,
  roomsOf,
} from '../../../src/domain/index.js'

/**
 * The room list, derived from the devices (ADR 0021).
 *
 * There is no room document. A room is the set of devices whose `room` folds to one
 * `roomPathKey`, so the list is a pure function of the devices and a rename is a rewrite of
 * them. Like `documents/`, everything here **plans and does not write**: a rename returns the
 * devices to save, and only those that change.
 */

const device = (
  uuid: string,
  room: string,
  extra: Partial<DeviceDocument> = {},
): DeviceDocument => ({
  _id: documentId('device', uuid),
  _rev: `1-${uuid}`,
  updatedAt: '2026-08-20T08:00:00.000Z',
  type: 'device',
  name: 'A lamp',
  room,
  manualCode: '34970112332',
  installedAt: '2026-08-19',
  addedAt: '2026-08-19T08:00:00.000Z',
  disabled: false,
  remarks: [],
  ...extra,
})

/** A device written before ADR 0021: it has a `roomId` and no `room`. No repair is made. */
const legacy = (uuid: string): DeviceDocument => {
  const { room: _room, ...rest } = device(uuid, '')
  return { ...rest, roomId: 'room:gone' } as unknown as DeviceDocument
}

describe('the rooms the devices are in', () => {
  it('orders spellings a collator calls equal the same way, whichever device comes first', () => {
    // Composed and decomposed `Küche` fold to one room, and a locale collator compares them as
    // equal. Without a tiebreak, the first spelling (the link and the merge default) would be
    // whichever device was read first, and two replicas could disagree.
    const composed = 'K\u00fcche'
    const decomposed = 'Ku\u0308che'
    const collator = new Intl.Collator('de').compare
    const devices = [device('a', composed), device('b', decomposed)]

    const one = roomsOf(devices, collator)
    const other = roomsOf([...devices].reverse(), collator)

    expect(one).toHaveLength(1)
    expect(one[0]?.spellings).toHaveLength(2)
    expect(one[0]?.spellings).toEqual(other[0]?.spellings)
  })

  it('lists each path the devices carry, with how many devices are in it', () => {
    const rooms = roomsOf([
      device('a', 'Ground Floor/Kitchen'),
      device('b', 'Ground Floor/Kitchen'),
      device('c', 'Attic'),
    ])

    expect(rooms).toEqual([
      {
        key: roomPathKey('Attic'),
        spellings: ['Attic'],
        deviceCount: 1,
        draftCount: 0,
        layoutCount: 0,
      },
      {
        key: roomPathKey('Ground Floor/Kitchen'),
        spellings: ['Ground Floor/Kitchen'],
        deviceCount: 2,
        draftCount: 0,
        layoutCount: 0,
      },
    ])
  })

  it('is empty when there are no devices and no plans, because a room cannot exist without one', () => {
    expect(roomsOf([])).toEqual([])
  })

  it('groups the spellings of one room by key, and lists them all', () => {
    // Two people typed the kitchen differently before their devices synced. Neither spelling
    // is chosen as the room's real name; the page shows all three and offers a merge.
    const rooms = roomsOf([
      device('a', 'kitchen'),
      device('b', 'Kitchen'),
      device('c', 'kitCHEN'),
      device('d', 'Kitchen'),
    ])

    expect(rooms).toHaveLength(1)
    expect(rooms[0]?.key).toBe(roomPathKey('Kitchen'))
    expect(rooms[0]?.deviceCount).toBe(4)
  })

  it('sorts the spellings, so every replica lists them in the same order', () => {
    const one = roomsOf([device('a', 'kitchen'), device('b', 'Kitchen'), device('c', 'kitCHEN')])
    const other = roomsOf([device('c', 'kitCHEN'), device('a', 'kitchen'), device('b', 'Kitchen')])

    // Code-point order by default: upper case before lower case.
    expect(one[0]?.spellings).toEqual(['Kitchen', 'kitCHEN', 'kitchen'])
    expect(other[0]?.spellings).toEqual(one[0]?.spellings)
  })

  it('counts a disabled device, which is still in a room', () => {
    // A room that vanished while its only device was out of service would be a rename nobody
    // could reach.
    const rooms = roomsOf([device('a', 'Cellar', { disabled: true })])

    expect(rooms).toEqual([
      {
        key: roomPathKey('Cellar'),
        spellings: ['Cellar'],
        deviceCount: 1,
        draftCount: 0,
        layoutCount: 0,
      },
    ])
  })

  it('counts devices filed exactly here, not those in sub-rooms', () => {
    const rooms = roomsOf([
      device('a', 'Ground Floor'),
      device('b', 'Ground Floor/Kitchen'),
      device('c', 'Ground Floor/Kitchen'),
    ])

    expect(rooms.map((room) => [room.spellings[0], room.deviceCount])).toEqual([
      ['Ground Floor', 1],
      ['Ground Floor/Kitchen', 2],
    ])
  })

  it('leaves out a device with no room, rather than listing an empty one', () => {
    // A document from before ADR 0021 has `roomId` and no `room`. It must not crash the page,
    // and it must not appear as a room with no name.
    const rooms = roomsOf([legacy('old'), device('a', ''), device('b', '  '), device('c', 'Hall')])

    expect(rooms.map((room) => room.spellings)).toEqual([['Hall']])
  })

  it('sorts rooms segment by segment, so a sub-room follows its parent (#242)', () => {
    const rooms = roomsOf([
      device('a', 'Attic Bedroom'),
      device('b', 'Attic/Studio'),
      device('c', 'Attic'),
      device('d', 'Cellar'),
    ])

    expect(rooms.map((room) => room.spellings[0])).toEqual([
      'Attic',
      'Attic/Studio',
      'Attic Bedroom',
      'Cellar',
    ])
  })

  it('orders segments with the comparator it is given', () => {
    // The web layer passes its locale collator, so the list sorts as the device list does.
    const reversed = (a: string, b: string): number => (a < b ? 1 : a > b ? -1 : 0)
    const rooms = roomsOf([device('a', 'Attic'), device('b', 'Cellar')], reversed)

    expect(rooms.map((room) => room.spellings[0])).toEqual(['Cellar', 'Attic'])
  })
})

describe('renaming a room', () => {
  it('rewrites every device in the room and in the rooms inside it', () => {
    const renamed = renameRoom(
      [
        device('a', 'Floor 1'),
        device('b', 'Floor 1/Kitchen'),
        device('c', 'Floor 1/Kitchen/Pantry'),
      ],
      'Floor 1',
      'Ground Floor',
    )

    expect(renamed.map((entry) => entry.room)).toEqual([
      'Ground Floor',
      'Ground Floor/Kitchen',
      'Ground Floor/Kitchen/Pantry',
    ])
  })

  it('returns only the devices that change', () => {
    // On a shared project every document rewritten is one somebody else's phone downloads.
    const renamed = renameRoom(
      [device('a', 'Floor 1/Kitchen'), device('b', 'Attic'), device('c', 'Floor 10/Kitchen')],
      'Floor 1',
      'Ground Floor',
    )

    expect(renamed.map((entry) => entry._id)).toEqual([documentId('device', 'a')])
  })

  it('returns nothing when no device is in the room', () => {
    expect(renameRoom([device('a', 'Attic')], 'Cellar', 'Basement')).toEqual([])
  })

  it('returns nothing when the new name is the old one', () => {
    expect(renameRoom([device('a', 'Attic')], 'Attic', 'Attic')).toEqual([])
  })

  it('merges every spelling of the room into one', () => {
    // Rename doubles as merge: every spelling folds to the key being renamed, so every one is
    // rewritten and afterwards the room is listed once, with one spelling.
    const devices = [device('a', 'Kitchen'), device('b', 'kitchen'), device('c', 'kitCHEN')]
    const renamed = renameRoom(devices, 'Kitchen', 'Kitchen')

    // `Kitchen` itself does not change, so it is not returned; the other two are.
    expect(renamed.map((entry) => [entry._id, entry.room])).toEqual([
      [documentId('device', 'b'), 'Kitchen'],
      [documentId('device', 'c'), 'Kitchen'],
    ])
    const after = devices.map((one) => renamed.find((entry) => entry._id === one._id) ?? one)
    expect(roomsOf(after as DeviceDocument[])).toEqual([
      {
        key: roomPathKey('Kitchen'),
        spellings: ['Kitchen'],
        deviceCount: 3,
        draftCount: 0,
        layoutCount: 0,
      },
    ])
  })

  it('merges the spellings of a sub-room too, keeping what lies below', () => {
    const renamed = renameRoom(
      [device('a', 'ground floor/Pantry'), device('b', 'GROUND FLOOR')],
      'Ground Floor',
      'Ground Floor',
    )

    expect(renamed.map((entry) => entry.room)).toEqual(['Ground Floor/Pantry', 'Ground Floor'])
  })

  it('merges into a room that already exists, needing no special case', () => {
    // A room is nothing but the devices in it, so filing these under `Hall` is the merge.
    const devices = [device('a', 'Hallway'), device('b', 'Hall')]
    const renamed = renameRoom(devices, 'Hallway', 'Hall')

    expect(renamed.map((entry) => [entry._id, entry.room])).toEqual([
      [documentId('device', 'a'), 'Hall'],
    ])
  })

  it('drops updatedAt, which the repository owns', () => {
    // It is half of the total order the conflict merge depends on (ADR 0010).
    const [renamed] = renameRoom([device('a', 'Attic')], 'Attic', 'Loft')

    expect(renamed).toBeDefined()
    expect(renamed).not.toHaveProperty('updatedAt')
  })

  it('carries the rest of each device through untouched', () => {
    const original = device('a', 'Attic', { spot: 'by the hatch', disabled: true })
    const [renamed] = renameRoom([original], 'Attic', 'Loft')

    const { updatedAt: _stamp, ...rest } = original
    expect(renamed).toEqual({ ...rest, room: 'Loft' })
  })

  it('does not modify the devices it was given', () => {
    const devices = [device('a', 'Attic')]
    const snapshot = JSON.stringify(devices)

    renameRoom(devices, 'Attic', 'Loft')

    expect(JSON.stringify(devices)).toBe(snapshot)
  })

  it('is safe to repeat a rename into the room’s own subtree', () => {
    // `Floor` to `Floor/New`: a device already moved is still inside `Floor`, and renaming it
    // again would file it under `Floor/New/New`. What is already under the target stays.
    const devices = [device('a', 'Floor/New'), device('b', 'Floor'), device('c', 'Floor/Hall')]
    const retry = renameRoom(devices, 'Floor', 'Floor/New')
    expect(Object.fromEntries(retry.map((entry) => [entry._id, entry.room]))).toEqual({
      [documentId('device', 'b')]: 'Floor/New',
      [documentId('device', 'c')]: 'Floor/New/Hall',
    })
  })

  it('still merges every spelling of a room into one, which is not a move into the subtree', () => {
    const devices = [device('a', 'kitchen'), device('b', 'Kitchen')]
    expect(renameRoom(devices, 'kitchen', 'Kitchen').map((entry) => entry.room)).toEqual([
      'Kitchen',
    ])
  })

  it('passes over a device with no room', () => {
    expect(renameRoom([legacy('old'), device('a', '')], 'Attic', 'Loft')).toEqual([])
  })

  it('is safe to repeat after a partial failure', () => {
    // A device already renamed is no longer inside `from`, so a retry does not touch it again.
    const devices = [device('a', 'Floor 1/Kitchen'), device('b', 'Floor 1/Hall')]
    const [first] = renameRoom(devices, 'Floor 1', 'Ground Floor')
    if (first === undefined) throw new Error('the rename should have changed device a')

    const retry = renameRoom(
      [
        { ...first, updatedAt: '2026-08-21T08:00:00.000Z' } as DeviceDocument,
        devices[1] as DeviceDocument,
      ],
      'Floor 1',
      'Ground Floor',
    )

    expect(retry.map((entry) => entry._id)).toEqual([documentId('device', 'b')])
  })

  it('refuses an unusable path at either end', () => {
    const devices = [device('a', 'Attic')]

    expect(() => renameRoom(devices, '', 'Loft')).toThrow(RoomPathError)
    expect(() => renameRoom(devices, 'Attic', 'Lo//ft')).toThrow(RoomPathError)
  })
})

describe('drafts in rooms (#358)', () => {
  const draft = (uuid: string, room?: string): DraftDeviceDocument => ({
    _id: documentId('device', uuid),
    _rev: `1-${uuid}`,
    updatedAt: '2026-11-24T08:00:00.000Z',
    type: 'device',
    status: 'draft',
    name: 'Half done',
    ...(room === undefined ? {} : { room }),
    addedAt: '2026-11-24T08:00:00.000Z',
    disabled: false,
    remarks: [],
  })

  it('a draft with a room is in it, and counted as a draft; one without is in none', () => {
    const rooms = roomsOf([device('a', 'Hall'), draft('b', 'Hall'), draft('c')])
    expect(rooms).toEqual([
      {
        key: roomPathKey('Hall'),
        spellings: ['Hall'],
        deviceCount: 2,
        draftCount: 1,
        layoutCount: 0,
      },
    ])
  })

  it('renames a draft with the room, like any device in it', () => {
    const [moved] = renameRoom([draft('b', 'Hall')], 'Hall', 'Lobby')
    expect(moved).toMatchObject({ room: 'Lobby', status: 'draft' })
  })
})

describe('layouts in rooms (#143)', () => {
  const layout = (uuid: string, room: string): LayoutHead => ({
    _id: documentId('layout', uuid),
    _rev: `1-${uuid}`,
    updatedAt: '2026-11-24T10:00:00.000Z',
    type: 'layout',
    room,
    title: `${room} plan`,
    viewBox: [0, 0, 1200, 800],
    plan: { bytes: 1024, digest: `sha256-${'A'.repeat(43)}=` },
    placements: { a: { x: 1, y: 2, at: '2026-11-24T10:00:00.000Z' } },
    roomAt: '2026-11-24T09:00:00.000Z',
    titleAt: '2026-11-24T09:00:00.000Z',
    createdAt: '2026-11-24T09:00:00.000Z',
  })
  const RENAMED_AT = '2026-12-18T12:00:00.000Z'

  it('lists a room that has a plan and no device yet', () => {
    // A writer may import the floor plan before filing anything under the floor (ADR 0023).
    expect(roomsOf([], undefined, [layout('p', 'Ground Floor')])).toEqual([
      {
        key: roomPathKey('Ground Floor'),
        spellings: ['Ground Floor'],
        deviceCount: 0,
        draftCount: 0,
        layoutCount: 1,
      },
    ])
  })

  it("counts plans beside devices, and adds a plan's spelling to the room's", () => {
    const rooms = roomsOf(
      [device('a', 'Ground Floor'), device('b', 'Ground Floor/Kitchen')],
      undefined,
      [layout('p', 'ground floor'), layout('q', 'Ground Floor')],
    )

    expect(rooms).toEqual([
      {
        key: roomPathKey('Ground Floor'),
        spellings: ['Ground Floor', 'ground floor'],
        deviceCount: 1,
        draftCount: 0,
        layoutCount: 2,
      },
      {
        key: roomPathKey('Ground Floor/Kitchen'),
        spellings: ['Ground Floor/Kitchen'],
        deviceCount: 1,
        draftCount: 0,
        layoutCount: 0,
      },
    ])
  })

  it('renames the plans in the subtree and nothing outside it', () => {
    const heads = [
      layout('p', 'Floor 1'),
      layout('q', 'floor 1/Kitchen'),
      layout('r', 'Floor 10'),
      layout('s', 'Attic'),
    ]

    const renamed = renameRoomLayouts(heads, 'Floor 1', 'Ground Floor', RENAMED_AT)

    expect(renamed.map((head) => [head._id, head.room])).toEqual([
      [documentId('layout', 'p'), 'Ground Floor'],
      [documentId('layout', 'q'), 'Ground Floor/Kitchen'],
    ])
  })

  it('stamps roomAt with the rename and leaves everything else as it was', () => {
    // roomAt is what lets this rename win against a placement save made on a replica that still
    // had the old room (the head merge orders room by roomAt, not updatedAt).
    const original = layout('p', 'Attic')
    const [renamed] = renameRoomLayouts([original], 'Attic', 'Loft', RENAMED_AT)

    const { updatedAt: _stamp, ...rest } = original
    expect(renamed).toEqual({ ...rest, room: 'Loft', roomAt: RENAMED_AT })
    expect(renamed).not.toHaveProperty('updatedAt')
  })

  it('is safe to repeat a rename into the room’s own subtree', () => {
    const heads = [layout('p', 'Floor/New'), layout('q', 'Floor')]
    const retry = renameRoomLayouts(heads, 'Floor', 'Floor/New', RENAMED_AT)
    expect(retry.map((head) => [head._id, head.room])).toEqual([
      [documentId('layout', 'q'), 'Floor/New'],
    ])
  })

  it('returns nothing for a rename that changes no plan', () => {
    expect(renameRoomLayouts([layout('p', 'Attic')], 'Attic', 'Attic', RENAMED_AT)).toEqual([])
    expect(renameRoomLayouts([layout('p', 'Attic')], 'Cellar', 'Loft', RENAMED_AT)).toEqual([])
  })

  it('is safe to repeat after a partial failure', () => {
    const heads = [layout('p', 'Floor 1'), layout('q', 'Floor 1/Hall')]
    const [first] = renameRoomLayouts(heads, 'Floor 1', 'Ground Floor', RENAMED_AT)
    if (first === undefined) throw new Error('the rename should have changed plan p')

    const retry = renameRoomLayouts(
      [{ ...first, updatedAt: '2026-12-18T12:00:01.000Z' } as LayoutHead, heads[1] as LayoutHead],
      'Floor 1',
      'Ground Floor',
      RENAMED_AT,
    )

    expect(retry.map((head) => head._id)).toEqual([documentId('layout', 'q')])
  })

  it('refuses an unusable path at either end', () => {
    expect(() => renameRoomLayouts([layout('p', 'Attic')], '', 'Loft', RENAMED_AT)).toThrow(
      RoomPathError,
    )
    expect(() => renameRoomLayouts([layout('p', 'Attic')], 'Attic', 'Lo//ft', RENAMED_AT)).toThrow(
      RoomPathError,
    )
  })
})

/**
 * Room outlines move with their room (#464). An outline is keyed by its room's path, so a
 * rename re-keys it: a tombstone under the old path, so an older replica cannot bring it back,
 * and the outline under the new path, both stamped with the rename. A head whose own room is
 * outside the rename is still rewritten when a room inside it is renamed, and `roomAt` is then
 * left alone: the plan did not move.
 */
describe('outlines in a rename (#464)', () => {
  const T0 = '2026-12-01T09:00:00.000Z'
  const RENAMED_AT = '2026-12-19T12:00:00.000Z'
  const layout = (room: string, outlines: LayoutHead['outlines']): LayoutHead => ({
    _id: documentId('layout', 'p'),
    _rev: '1-p',
    updatedAt: T0,
    type: 'layout',
    room,
    title: 'Plan',
    viewBox: [0, 0, 100, 100],
    plan: { bytes: 1024, digest: `sha256-${'A'.repeat(43)}=` },
    placements: {},
    ...(outlines === undefined ? {} : { outlines }),
    roomAt: T0,
    titleAt: T0,
    createdAt: T0,
  })

  it('re-keys the outline of a renamed room inside the plan, leaving the plan where it is', () => {
    const [renamed] = renameRoomLayouts(
      [layout('Ground Floor', { 'Ground Floor/Kitchen': { shape: [1], at: T0 } })],
      'Ground Floor/Kitchen',
      'Ground Floor/Cuisine',
      RENAMED_AT,
    )
    expect(renamed?.room).toBe('Ground Floor')
    expect(renamed?.roomAt).toBe(T0)
    expect(renamed?.outlines).toEqual({
      'Ground Floor/Cuisine': { shape: [1], at: RENAMED_AT },
      'Ground Floor/Kitchen': { removed: true, at: RENAMED_AT },
    })
  })

  it('re-keys the rooms inside a renamed room, and the plan with them', () => {
    const [renamed] = renameRoomLayouts(
      [
        layout('Floor 1', {
          'Floor 1/Kitchen': { shape: [1], at: T0 },
          'Floor 1/Hall': { removed: true, at: T0 },
        }),
      ],
      'Floor 1',
      'Ground Floor',
      RENAMED_AT,
    )
    expect(renamed?.room).toBe('Ground Floor')
    expect(renamed?.roomAt).toBe(RENAMED_AT)
    // A tombstone stays a tombstone where it is: nothing was outlined to move.
    expect(renamed?.outlines).toEqual({
      'Floor 1/Hall': { removed: true, at: T0 },
      'Floor 1/Kitchen': { removed: true, at: RENAMED_AT },
      'Ground Floor/Kitchen': { shape: [1], at: RENAMED_AT },
    })
  })

  it('moves the outline that shows when two spellings of the room rename to one (CodeRabbit)', () => {
    // `Ground Floor/Kitchen` sorts first and is the newer; the older spelling must not win.
    const T1 = '2026-12-02T09:00:00.000Z'
    const [renamed] = renameRoomLayouts(
      [
        layout('Ground Floor', {
          'Ground Floor/Kitchen': { shape: [2], at: T1 },
          'ground floor/kitchen': { shape: [1], at: T0 },
        }),
      ],
      'Ground Floor/Kitchen',
      'Ground Floor/Cuisine',
      RENAMED_AT,
    )
    expect(renamed?.outlines).toEqual({
      'Ground Floor/Cuisine': { shape: [2], at: RENAMED_AT },
      'Ground Floor/Kitchen': { removed: true, at: RENAMED_AT },
      'ground floor/kitchen': { removed: true, at: RENAMED_AT },
    })
  })

  it('drops the outline of a room moved out of the plan’s room', () => {
    const [renamed] = renameRoomLayouts(
      [layout('Ground Floor', { 'Ground Floor/Kitchen': { shape: [1], at: T0 } })],
      'Ground Floor/Kitchen',
      'Annex/Kitchen',
      RENAMED_AT,
    )
    expect(renamed?.outlines).toEqual({
      'Ground Floor/Kitchen': { removed: true, at: RENAMED_AT },
    })
  })

  it('changes no head whose outlines and room are outside the rename', () => {
    const heads = [
      layout('Ground Floor', { 'Ground Floor/Kitchen': { shape: [1], at: T0 } }),
      layout('Attic', undefined),
    ]
    expect(renameRoomLayouts(heads, 'Cellar', 'Basement', RENAMED_AT)).toEqual([])
  })

  it('is safe to repeat after a partial failure', () => {
    const before = layout('Ground Floor', { 'Ground Floor/Kitchen': { shape: [1], at: T0 } })
    const [once] = renameRoomLayouts(
      [before],
      'Ground Floor/Kitchen',
      'Ground Floor/Cuisine',
      RENAMED_AT,
    )
    if (once === undefined) throw new Error('the rename should have changed the plan')
    const again = renameRoomLayouts(
      [{ ...once, updatedAt: RENAMED_AT } as LayoutHead],
      'Ground Floor/Kitchen',
      'Ground Floor/Cuisine',
      RENAMED_AT,
    )
    expect(again).toEqual([])
  })
})
