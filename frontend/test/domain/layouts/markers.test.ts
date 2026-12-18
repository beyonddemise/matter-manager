import { describe, expect, it } from 'vitest'
import {
  documentId,
  type LayoutHead,
  layoutDevices,
  layoutsPlacing,
  markerOffset,
  type StoredDevice,
} from '../../../src/domain/index.js'

/**
 * What the layout view shows over a plan (#143, spec *Viewing*): which devices have a marker,
 * where, in what order, and which are listed under "Not on the plan".
 *
 * Markers come from the head and the live devices, never from the woven copy, so a device moved
 * out of the plan's room disappears from the view at once and a removed placement never shows.
 */

const DIGEST = `sha256-${'A'.repeat(43)}=`

const head = (
  placements: LayoutHead['placements'],
  extra: Partial<LayoutHead> = {},
): LayoutHead => ({
  _id: documentId('layout', 'plan-1'),
  _rev: '1-a',
  type: 'layout',
  room: 'Ground Floor',
  title: 'Ground floor plan',
  viewBox: [100, 50, 1000, 500],
  plan: { bytes: 100, digest: DIGEST },
  placements,
  roomAt: '2026-11-24T09:58:00.000Z',
  titleAt: '2026-11-24T09:58:00.000Z',
  createdAt: '2026-11-24T09:58:00.000Z',
  updatedAt: '2026-11-24T10:05:00.000Z',
  ...extra,
})

const device = (uuid: string, name: string | undefined, room: string, draft = false) =>
  ({
    _id: documentId('device', uuid),
    _rev: '1-a',
    type: 'device',
    ...(name === undefined ? {} : { name }),
    room,
    ...(draft ? { status: 'draft' } : {}),
    updatedAt: '2026-11-24T10:00:00.000Z',
  }) as unknown as StoredDevice

const AT = '2026-11-24T10:00:00.000Z'
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const names = (list: readonly { readonly name?: string }[]): (string | undefined)[] =>
  list.map((entry) => entry.name)

describe('markerOffset', () => {
  it('maps user units to percentages of the box, origin included', () => {
    expect(markerOffset([100, 50, 1000, 500], 100, 50)).toEqual({ left: 0, top: 0 })
    expect(markerOffset([100, 50, 1000, 500], 600, 300)).toEqual({ left: 50, top: 50 })
    expect(markerOffset([100, 50, 1000, 500], 1100, 550)).toEqual({ left: 100, top: 100 })
    expect(markerOffset([0, 0, 200, 400], 50, 100)).toEqual({ left: 25, top: 25 })
  })

  it('clamps a position outside the viewBox onto its edge', () => {
    // A head may carry coordinates outside the box (a writer clamps, a direct write need not):
    // the marker stays on the plan, at the edge, rather than leaving it.
    expect(markerOffset([0, 0, 100, 100], -20, 250)).toEqual({ left: 0, top: 100 })
  })
})

describe('layoutDevices', () => {
  it('places devices in the subtree that have a position, in name order', () => {
    const devices = [
      device('b', 'Hall sensor', 'Ground Floor/Hall'),
      device('a', 'Kitchen light', 'Ground Floor/Kitchen'),
      device('c', 'Floor lamp', 'Ground Floor'),
    ]
    const { placed, unplaced } = layoutDevices(
      head({
        a: { x: 600, y: 300, at: AT },
        b: { x: 100, y: 50, at: AT },
        c: { x: 200, y: 100, at: AT },
      }),
      devices,
      byText,
    )
    expect(placed.map((entry) => entry.device.name)).toEqual([
      'Floor lamp',
      'Hall sensor',
      'Kitchen light',
    ])
    expect(placed.find((entry) => entry.device.name === 'Kitchen light')).toMatchObject({
      left: 50,
      top: 50,
    })
    expect(unplaced).toEqual([])
  })

  it('lists devices in the subtree without a position as not on the plan', () => {
    const { placed, unplaced } = layoutDevices(
      head({ gone: { removed: true, at: AT } }),
      [
        device('gone', 'Taken off', 'Ground Floor'),
        device('never', 'Never placed', 'ground floor/Kitchen'),
      ],
      byText,
    )
    expect(placed).toEqual([])
    expect(names(unplaced)).toEqual(['Never placed', 'Taken off'])
  })

  it('leaves out a device outside the subtree, even with a position', () => {
    // Moved out of the room elsewhere: the marker goes at once, before anyone prunes the entry.
    const { placed, unplaced } = layoutDevices(
      head({ out: { x: 1, y: 1, at: AT } }),
      [device('out', 'Attic fan', 'Attic'), device('nowhere', 'No room', '')],
      byText,
    )
    expect(placed).toEqual([])
    expect(unplaced).toEqual([])
  })

  it('shows a draft, and orders a draft without a name last', () => {
    const { placed } = layoutDevices(
      head({ d: { x: 1, y: 1, at: AT }, n: { x: 1, y: 1, at: AT } }),
      [device('d', undefined, 'Ground Floor', true), device('n', 'Zone', 'Ground Floor')],
      byText,
    )
    expect(placed.map((entry) => entry.device._id)).toEqual(['device:n', 'device:d'])
  })
})

describe('layoutsPlacing', () => {
  it('names the plans a device has a marker on, by title', () => {
    const kitchen = device('a', 'Kitchen light', 'Ground Floor/Kitchen')
    const heads = [
      head({ a: { x: 1, y: 1, at: AT } }, { _id: 'layout:2', title: 'Wiring' }),
      head({ a: { removed: true, at: AT } }, { _id: 'layout:3', title: 'Old plan' }),
      head({ a: { x: 1, y: 1, at: AT } }, { _id: 'layout:4', title: 'Attic', room: 'Attic' }),
      head({ a: { x: 1, y: 1, at: AT } }, { _id: 'layout:1', title: 'Floor plan' }),
      head({}, { _id: 'layout:5', title: 'Empty' }),
    ]
    expect(layoutsPlacing(heads, kitchen, byText).map((found) => found._id)).toEqual([
      'layout:1',
      'layout:2',
    ])
  })
})
