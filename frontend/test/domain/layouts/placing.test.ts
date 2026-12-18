import { describe, expect, it } from 'vitest'
import {
  documentId,
  type LayoutHead,
  nudged,
  type PlacingChange,
  placementsAfter,
  planCentre,
  planPercent,
  pointOnPlan,
  type StoredDevice,
  wovenPlacements,
} from '../../../src/domain/index.js'

/**
 * Placing devices on a plan (#143, spec *Placing* and *Who writes what*): the geometry the
 * pointer and the keyboard share, what a save writes into the head, and which placements the
 * woven copy carries.
 */

const DIGEST = `sha256-${'A'.repeat(43)}=`
const AT = '2026-11-24T10:00:00.000Z'
const LATER = '2026-12-19T08:00:00.000Z'
/** A non-zero origin, so a formula that forgets `minX` or `minY` is caught. */
const VIEW_BOX = [100, 50, 1000, 500] as const

const head = (placements: LayoutHead['placements']): LayoutHead => ({
  _id: documentId('layout', 'plan-1'),
  _rev: '1-a',
  type: 'layout',
  room: 'Ground Floor',
  title: 'Ground floor plan',
  viewBox: VIEW_BOX,
  plan: { bytes: 100, digest: DIGEST },
  placements,
  roomAt: AT,
  titleAt: AT,
  createdAt: AT,
  updatedAt: AT,
})

const device = (uuid: string, room: string, extra: Record<string, unknown> = {}) =>
  ({
    _id: documentId('device', uuid),
    _rev: '1-a',
    type: 'device',
    name: `Device ${uuid}`,
    room,
    updatedAt: AT,
    ...extra,
  }) as unknown as StoredDevice

describe('pointOnPlan', () => {
  it('maps a fraction of the box to user units, origin included', () => {
    expect(pointOnPlan(VIEW_BOX, 0, 0)).toEqual({ x: 100, y: 50 })
    expect(pointOnPlan(VIEW_BOX, 0.5, 0.5)).toEqual({ x: 600, y: 300 })
    expect(pointOnPlan(VIEW_BOX, 1, 1)).toEqual({ x: 1100, y: 550 })
  })

  it('rounds to two decimals and clamps into the viewBox', () => {
    expect(pointOnPlan(VIEW_BOX, 1 / 3, 1 / 7)).toEqual({ x: 433.33, y: 121.43 })
    expect(pointOnPlan(VIEW_BOX, -0.2, 1.4)).toEqual({ x: 100, y: 550 })
  })
})

describe('planCentre', () => {
  it('is the middle of the viewBox: where an unplaced device appears', () => {
    expect(planCentre(VIEW_BOX)).toEqual({ x: 600, y: 300 })
  })
})

describe('nudged', () => {
  it('moves by 1 % of the viewBox per step, each axis by its own side', () => {
    expect(nudged(VIEW_BOX, { x: 600, y: 300 }, 1, 0, false)).toEqual({ x: 610, y: 300 })
    expect(nudged(VIEW_BOX, { x: 600, y: 300 }, 0, -1, false)).toEqual({ x: 600, y: 295 })
  })

  it('moves by 10 % with Shift', () => {
    expect(nudged(VIEW_BOX, { x: 600, y: 300 }, -1, 1, true)).toEqual({ x: 500, y: 350 })
  })

  it('stops at the edge of the plan', () => {
    expect(nudged(VIEW_BOX, { x: 1095, y: 52 }, 1, -1, true)).toEqual({ x: 1100, y: 50 })
  })
})

describe('planPercent', () => {
  it('says how far across and down a position is, in whole percent', () => {
    expect(planPercent(VIEW_BOX, { x: 500, y: 175 })).toEqual({ across: 40, down: 25 })
    expect(planPercent(VIEW_BOX, { x: 433.33, y: 50 })).toEqual({ across: 33, down: 0 })
  })
})

describe('placementsAfter', () => {
  const kitchen = device('kitchen', 'Ground Floor/Kitchen')
  const hall = device('hall', 'Ground Floor/Hall')
  const attic = device('attic', 'Attic')

  it('writes each change with the save time, and keeps every other entry as it was', () => {
    const before = head({
      kitchen: { x: 1, y: 2, at: AT },
      hall: { x: 3, y: 4, at: AT },
    })
    const changes = new Map<string, PlacingChange>([['kitchen', { x: 600, y: 300 }]])
    expect(placementsAfter(before, changes, LATER, [kitchen, hall])).toEqual({
      kitchen: { x: 600, y: 300, at: LATER },
      hall: { x: 3, y: 4, at: AT },
    })
  })

  it('writes a removal as a tombstone, so an older replica cannot bring it back', () => {
    const before = head({ kitchen: { x: 1, y: 2, at: AT } })
    const changes = new Map<string, PlacingChange>([['kitchen', 'removed']])
    expect(placementsAfter(before, changes, LATER, [kitchen])).toEqual({
      kitchen: { removed: true, at: LATER },
    })
  })

  it('prunes the entry of a device that has moved out of the plan room', () => {
    const before = head({ kitchen: { x: 1, y: 2, at: AT }, attic: { x: 5, y: 6, at: AT } })
    expect(placementsAfter(before, new Map(), LATER, [kitchen, attic])).toEqual({
      kitchen: { x: 1, y: 2, at: AT },
    })
  })

  it('drops a pending move of a device that has meanwhile moved out of the plan room', () => {
    const before = head({ attic: { x: 5, y: 6, at: AT } })
    const changes = new Map<string, PlacingChange>([
      ['attic', { x: 600, y: 300 }],
      ['kitchen', { x: 700, y: 400 }],
      ['unknown', { x: 1, y: 1 }],
    ])
    expect(placementsAfter(before, changes, LATER, [kitchen, attic])).toEqual({
      kitchen: { x: 700, y: 400, at: LATER },
      unknown: { x: 1, y: 1, at: LATER },
    })
  })

  it('keeps the entry of a device this replica does not know, which may not have arrived yet', () => {
    const before = head({ elsewhere: { x: 1, y: 2, at: AT } })
    expect(placementsAfter(before, new Map(), LATER, [kitchen])).toEqual({
      elsewhere: { x: 1, y: 2, at: AT },
    })
  })

  it('keeps a `__proto__` key an entry, not a prototype', () => {
    const before = head(JSON.parse('{"__proto__": {"x": 1, "y": 2, "at": "x"}}'))
    const after = placementsAfter(before, new Map(), LATER, [])
    expect(Object.hasOwn(after, '__proto__')).toBe(true)
  })
})

describe('wovenPlacements', () => {
  it('carries the visible placements only, sorted by device id, as woven devices', () => {
    const devices = [
      device('zeta', 'Ground Floor', { status: 'draft' }),
      device('alpha', 'Ground Floor/Kitchen', { deviceTypeId: 266, productName: 'Bulb' }),
      device('gone', 'Ground Floor'),
      device('out', 'Attic'),
      device('unplaced', 'Ground Floor'),
    ]
    const placements = head({
      zeta: { x: 10, y: 20, at: AT },
      alpha: { x: 30, y: 40, at: AT },
      gone: { removed: true, at: AT },
      out: { x: 1, y: 1, at: AT },
    })
    expect(wovenPlacements(placements, devices)).toEqual([
      {
        device: {
          uuid: 'alpha',
          name: 'Device alpha',
          room: 'Ground Floor/Kitchen',
          deviceTypeId: 266,
          productName: 'Bulb',
          draft: false,
        },
        x: 30,
        y: 40,
      },
      {
        device: { uuid: 'zeta', name: 'Device zeta', room: 'Ground Floor', draft: true },
        x: 10,
        y: 20,
      },
    ])
  })

  it('never carries a setup code or a serial', () => {
    const full = device('full', 'Ground Floor', {
      payload: 'MT:Y.K9042C00KA0648G00',
      manualCode: '34970112332',
      serial: 'SN-1',
      remarks: [{ text: 'behind the sofa' }],
    })
    const [entry] = wovenPlacements(head({ full: { x: 1, y: 1, at: AT } }), [full])
    expect(Object.keys(entry?.device ?? {}).sort()).toEqual(['draft', 'name', 'room', 'uuid'])
  })
})
