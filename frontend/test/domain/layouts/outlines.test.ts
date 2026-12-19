import { describe, expect, it } from 'vitest'
import {
  documentId,
  isShapePath,
  type LayoutHead,
  liveOutlines,
  type Outline,
  outlinesAfter,
} from '../../../src/domain/index.js'

/**
 * Room outlines (#464): which room each shape of a plan outlines, as the view, the weave and the
 * placing announcement read them.
 *
 * The stored map may hold what no writer meant: two replicas outlining one shape for two rooms,
 * two spellings of one room, a room renamed out of the plan's subtree on a replica that had not
 * seen the outline. The merge keeps all of it (every replica must agree), so the read decides:
 * at most one outline per room, at most one room per shape, only rooms inside the plan's room.
 */

const T1 = '2026-12-19T10:00:00.000Z'
const T2 = '2026-12-19T11:00:00.000Z'
const T3 = '2026-12-19T12:00:00.000Z'

const outline = (shape: readonly number[], at: string): Outline => ({ shape, at })
const cleared = (at: string): Outline => ({ removed: true, at })

const head = (outlines?: Record<string, Outline>, room = 'Ground Floor'): LayoutHead =>
  ({
    _id: documentId('layout', 'l'),
    _rev: '1-a',
    type: 'layout',
    room,
    title: 'Ground floor plan',
    viewBox: [0, 0, 100, 100],
    plan: { bytes: 1, digest: `sha256-${'A'.repeat(43)}=` },
    placements: {},
    ...(outlines === undefined ? {} : { outlines }),
    roomAt: T1,
    titleAt: T1,
    createdAt: T1,
    updatedAt: T1,
  }) as LayoutHead

describe('isShapePath', () => {
  it.each<[string, unknown, boolean]>([
    ['one index', [0], true],
    ['a nested path', [2, 0, 5], true],
    ['nothing', [], false],
    ['a negative index', [-1], false],
    ['a fraction', [0.5], false],
    ['text', ['0'], false],
    ['an index past any plan', [100_000], false],
    ['65 levels', Array(65).fill(0), false],
    ['64 levels', Array(64).fill(0), true],
    ['not an array', '0', false],
  ])('%s: %s', (_label, value, expected) => {
    expect(isShapePath(value)).toBe(expected)
  })
})

describe('liveOutlines', () => {
  it('reads none from a head from before #464', () => {
    expect(liveOutlines(head())).toEqual([])
  })

  it('lists the outlined rooms by room path, removals left out', () => {
    const outlines = liveOutlines(
      head({
        'Ground Floor/Kitchen': outline([2, 0], T1),
        'Ground Floor/Hall': outline([1], T1),
        'Ground Floor/Den': cleared(T2),
      }),
    )
    expect(outlines).toEqual([
      { room: 'Ground Floor/Hall', shape: [1] },
      { room: 'Ground Floor/Kitchen', shape: [2, 0] },
    ])
  })

  it('lists the plan’s own room, and leaves out a room outside its subtree', () => {
    const outlines = liveOutlines(
      head({
        'Ground Floor': outline([0], T1),
        'First Floor/Bath': outline([1], T1),
        'Ground Floorboards': outline([2], T1),
      }),
    )
    expect(outlines).toEqual([{ room: 'Ground Floor', shape: [0] }])
  })

  it('keeps one outline per room: the latest of its spellings', () => {
    const outlines = liveOutlines(
      head({
        'Ground Floor/Kitchen': outline([1], T1),
        'ground floor/kitchen': outline([2], T2),
      }),
    )
    expect(outlines).toEqual([{ room: 'ground floor/kitchen', shape: [2] }])
  })

  it('keeps one room per shape: the latest outline of it, a tie to the larger room path', () => {
    expect(
      liveOutlines(
        head({ 'Ground Floor/Kitchen': outline([3], T2), 'Ground Floor/Pantry': outline([3], T1) }),
      ),
    ).toEqual([{ room: 'Ground Floor/Kitchen', shape: [3] }])
    expect(
      liveOutlines(
        head({ 'Ground Floor/Kitchen': outline([3], T1), 'Ground Floor/Pantry': outline([3], T1) }),
      ),
    ).toEqual([{ room: 'Ground Floor/Pantry', shape: [3] }])
  })
})

describe('outlinesAfter', () => {
  it('stamps each change and keeps every other entry as it was', () => {
    const before = head({
      'Ground Floor/Kitchen': outline([1], T1),
      'Ground Floor/Hall': outline([2], T1),
    })
    const after = outlinesAfter(
      before,
      new Map<string, readonly number[] | 'removed'>([
        ['Ground Floor/Kitchen', [4, 1]],
        ['Ground Floor/Hall', 'removed'],
        ['Ground Floor/Den', [5]],
      ]),
      T3,
    )
    expect(after).toEqual({
      'Ground Floor/Den': outline([5], T3),
      'Ground Floor/Hall': cleared(T3),
      'Ground Floor/Kitchen': outline([4, 1], T3),
    })
  })

  it('prunes entries for rooms that are no longer inside the plan’s room', () => {
    const after = outlinesAfter(
      head({ 'Attic/Store': outline([1], T1), 'Ground Floor/Hall': cleared(T1) }),
      new Map(),
      T3,
    )
    expect(after).toEqual({ 'Ground Floor/Hall': cleared(T1) })
  })

  it('writes no change for a room outside the plan’s room', () => {
    const after = outlinesAfter(head(), new Map([['Attic', [1]]]), T3)
    expect(after).toEqual({})
  })

  it('keeps a room named __proto__ as an entry', () => {
    const after = outlinesAfter(head({}, '__proto__'), new Map([['__proto__', [1]]]), T3)
    expect(Object.keys(after)).toEqual(['__proto__'])
    expect(Object.getPrototypeOf(after)).toBe(Object.prototype)
  })
})
