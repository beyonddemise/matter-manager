import { describe, expect, it } from 'vitest'
import { documentId, type LayoutHead, readLayoutHead } from '../../../src/domain/index.js'

/**
 * Reading a layout head (#143, spec "Document shape").
 *
 * A head is untrusted on read: any member's client, or a direct CouchDB write, may have produced
 * it. An invalid placement is dropped from the read and the rest of the head kept; an invalid
 * head field makes the whole head unreadable. Nothing here writes, so nothing is "repaired".
 */

const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
const DEVICE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
const DIGEST = `sha256-${'A'.repeat(43)}=`

const head = (extra: Record<string, unknown> = {}): LayoutHead =>
  ({
    _id: documentId('layout', UUID),
    _rev: '1-a',
    type: 'layout',
    room: 'Ground Floor',
    title: 'Ground floor plan',
    viewBox: [0, 0, 1200, 800],
    plan: { bytes: 412337, digest: DIGEST },
    placements: {
      [DEVICE]: { x: 412.5, y: 220, at: '2026-11-24T10:00:00.000Z' },
      'gone-1': { removed: true, at: '2026-11-24T10:05:00.000Z' },
    },
    roomAt: '2026-11-24T09:58:00.000Z',
    titleAt: '2026-11-24T09:58:00.000Z',
    createdAt: '2026-11-24T09:58:00.000Z',
    updatedAt: '2026-11-24T10:05:00.000Z',
    ...extra,
  }) as LayoutHead

describe('reading a layout head', () => {
  it('returns a valid head unchanged', () => {
    const valid = head()
    expect(readLayoutHead(valid)).toEqual(valid)
  })

  it('keeps fields a later version may add', () => {
    // An old client must still read a head a newer one wrote, as `isProjectDocument` does.
    const newer = head({ legend: { kitchen: 'path-12' } })
    expect(readLayoutHead(newer)).toEqual(newer)
  })

  it.each([
    ['not an object', null],
    ['an array', []],
    ['a string', 'layout'],
  ])('refuses %s', (_label, value) => {
    expect(readLayoutHead(value)).toBeUndefined()
  })

  it.each<[string, Record<string, unknown>]>([
    ['another type', { type: 'device' }],
    ['a device id', { _id: documentId('device', UUID) }],
    ['an id with no uuid', { _id: 'layout:' }],
    ['no revision', { _rev: undefined }],
    ['an empty room', { room: '' }],
    ['a room with an empty segment', { room: 'Ground Floor//Kitchen' }],
    ['a room that is not text', { room: 7 }],
    ['an empty title', { title: '' }],
    ['a blank title', { title: '   ' }],
    ['a title over 120 characters', { title: 'x'.repeat(121) }],
    ['a title that is not text', { title: ['plan'] }],
    ['a viewBox of three numbers', { viewBox: [0, 0, 1200] }],
    ['a viewBox of five numbers', { viewBox: [0, 0, 1200, 800, 1] }],
    ['a viewBox that is not an array', { viewBox: '0 0 1200 800' }],
    ['a viewBox with a string', { viewBox: [0, '0', 1200, 800] }],
    ['a viewBox with NaN', { viewBox: [Number.NaN, 0, 1200, 800] }],
    ['a viewBox with Infinity', { viewBox: [0, 0, Number.POSITIVE_INFINITY, 800] }],
    ['a zero width', { viewBox: [0, 0, 0, 800] }],
    ['a negative height', { viewBox: [0, 0, 1200, -1] }],
    ['no plan', { plan: undefined }],
    ['a plan of no bytes', { plan: { bytes: 0, digest: DIGEST } }],
    ['a fractional byte count', { plan: { bytes: 1.5, digest: DIGEST } }],
    ['a digest of another algorithm', { plan: { bytes: 1, digest: `sha1-${'A'.repeat(27)}=` } }],
    ['a digest that is not base64', { plan: { bytes: 1, digest: `sha256-${'!'.repeat(43)}=` } }],
    ['placements that are not an object', { placements: [] }],
    ['no placements', { placements: undefined }],
    ['no roomAt', { roomAt: undefined }],
    ['an empty titleAt', { titleAt: '' }],
    ['no createdAt', { createdAt: undefined }],
    ['no updatedAt', { updatedAt: 7 }],
  ])('refuses a head with %s', (_label, extra) => {
    expect(readLayoutHead(head(extra))).toBeUndefined()
  })

  it('accepts a title of exactly 120 characters, counted as characters, not code units', () => {
    // An emoji is two UTF-16 code units; a person typed one character.
    expect(readLayoutHead(head({ title: 'x'.repeat(120) }))).toBeDefined()
    expect(readLayoutHead(head({ title: '🏠'.repeat(120) }))).toBeDefined()
  })

  it('accepts a viewBox with a negative origin', () => {
    expect(readLayoutHead(head({ viewBox: [-50, -25.5, 100, 50] }))).toBeDefined()
  })

  it.each<[string, string, unknown]>([
    ['a key with a slash', 'a/b', { x: 1, y: 1, at: '2026-11-24T10:00:00.000Z' }],
    ['a key with a colon', 'device:a', { x: 1, y: 1, at: '2026-11-24T10:00:00.000Z' }],
    ['an empty key', '', { x: 1, y: 1, at: '2026-11-24T10:00:00.000Z' }],
    ['no x', 'k', { y: 1, at: '2026-11-24T10:00:00.000Z' }],
    ['a string y', 'k', { x: 1, y: '1', at: '2026-11-24T10:00:00.000Z' }],
    ['an infinite x', 'k', { x: Number.POSITIVE_INFINITY, y: 1, at: '2026-11-24T10:00:00.000Z' }],
    ['a NaN y', 'k', { x: 1, y: Number.NaN, at: '2026-11-24T10:00:00.000Z' }],
    ['no at', 'k', { x: 1, y: 1 }],
    ['an empty at', 'k', { removed: true, at: '' }],
    ['removed that is not true', 'k', { removed: 'yes', at: '2026-11-24T10:00:00.000Z' }],
    ['removed false and no position', 'k', { removed: false, at: '2026-11-24T10:00:00.000Z' }],
    ['an entry that is not an object', 'k', 'here'],
    ['an entry that is null', 'k', null],
  ])('drops a placement with %s and keeps the rest of the head', (_label, key, entry) => {
    const valid = head()
    const read = readLayoutHead({ ...valid, placements: { ...valid.placements, [key]: entry } })

    expect(read).toEqual(valid)
  })

  it('keeps a placement keyed __proto__ as an entry, without touching any prototype', () => {
    // `__proto__` is letters and underscores, so it is a well-formed device id part. Built by
    // assignment, it would set the result's prototype instead of adding an entry.
    // JSON.parse makes `__proto__` an own property, as a document from the database would have.
    const placements = JSON.parse(
      '{"__proto__":{"x":1,"y":2,"at":"2026-11-24T10:00:00.000Z"}}',
    ) as unknown
    const value: unknown = { ...head(), placements }
    const read = readLayoutHead(value)

    expect(Object.getPrototypeOf(read?.placements)).toBe(Object.prototype)
    expect(Object.keys(read?.placements ?? {})).toEqual(['__proto__'])
    expect(({} as Record<string, unknown>).x).toBeUndefined()
  })
})

/**
 * Room outlines (#464): `outlines` maps a room path to a shape of the plan, by its structural
 * path into the sanitised tree. Optional, because every head written before #464 has none. Like
 * a placement, an invalid entry is dropped and the head kept; an `outlines` that is not a map is
 * read as none, since the field is newer than the head and one bad field must not hide a plan.
 */
describe('reading the outlines of a layout head (#464)', () => {
  const AT = '2026-12-19T10:00:00.000Z'

  it('returns a head with valid outlines unchanged', () => {
    const valid = head({
      outlines: {
        'Ground Floor/Kitchen': { shape: [2, 0, 5], at: AT },
        'Ground Floor/Hall': { removed: true, at: AT },
      },
    })
    expect(readLayoutHead(valid)).toEqual(valid)
  })

  /**
   * An archive or a replica must not be able to drive unbounded work through outlines (review
   * of #472): a plan has one per room, and no house has a thousand rooms on one floor plan.
   * Past the bound the entries first by code point are kept, so every replica keeps the same.
   */
  it('reads at most 1,000 outlines, the first by room path, whatever order they come in', () => {
    const room = (i: number) => `Ground Floor/Room ${String(i).padStart(4, '0')}`
    const entries = Array.from({ length: 1_500 }, (_, i) => [room(i), { shape: [i], at: AT }])
    const read = readLayoutHead(head({ outlines: Object.fromEntries([...entries].reverse()) }))
    expect(Object.keys(read?.outlines ?? {})).toEqual(
      Array.from({ length: 1_000 }, (_, i) => room(i)),
    )
    const full = head({ outlines: Object.fromEntries(entries.slice(0, 1_000)) })
    expect(readLayoutHead(full)).toBe(full)
  })

  it('reads a head without outlines, as every head before #464 is', () => {
    expect(readLayoutHead(head())).not.toHaveProperty('outlines')
  })

  it.each<[string, unknown]>([
    ['an array', [[0]]],
    ['a string', 'Kitchen'],
    ['null', null],
  ])('reads outlines that are %s as none, and keeps the head', (_label, outlines) => {
    const read = readLayoutHead(head({ outlines }))
    expect(read).toEqual(head())
  })

  it.each<[string, string, unknown]>([
    ['an empty room', '', { shape: [0], at: AT }],
    ['a room with an empty segment', 'Ground Floor//Kitchen', { shape: [0], at: AT }],
    ['no shape', 'Ground Floor/Kitchen', { at: AT }],
    ['an empty shape path', 'Ground Floor/Kitchen', { shape: [], at: AT }],
    ['a negative index', 'Ground Floor/Kitchen', { shape: [0, -1], at: AT }],
    ['a fractional index', 'Ground Floor/Kitchen', { shape: [1.5], at: AT }],
    ['an index as text', 'Ground Floor/Kitchen', { shape: ['1'], at: AT }],
    ['an index past any plan', 'Ground Floor/Kitchen', { shape: [100_000], at: AT }],
    ['a path deeper than any plan', 'Ground Floor/Kitchen', { shape: Array(65).fill(0), at: AT }],
    ['a shape that is not an array', 'Ground Floor/Kitchen', { shape: '2/0/5', at: AT }],
    ['no at', 'Ground Floor/Kitchen', { shape: [0] }],
    ['a shape and a removal', 'Ground Floor/Kitchen', { shape: [0], removed: true, at: AT }],
    ['removed that is not true', 'Ground Floor/Kitchen', { removed: 1, at: AT }],
    ['an entry that is not an object', 'Ground Floor/Kitchen', [0]],
  ])('drops an outline with %s and keeps the rest', (_label, room, entry) => {
    const kept = { 'Ground Floor/Hall': { shape: [1], at: AT } }
    const read = readLayoutHead(head({ outlines: { ...kept, [room]: entry } }))

    expect(read).toEqual(head({ outlines: kept }))
  })

  it('keeps an outline keyed __proto__ as an entry', () => {
    const outlines = JSON.parse(`{"__proto__":{"shape":[0],"at":"${AT}"}}`) as unknown
    const read = readLayoutHead({ ...head(), outlines })

    expect(Object.keys(read?.outlines ?? {})).toEqual(['__proto__'])
    expect(Object.getPrototypeOf(read?.outlines)).toBe(Object.prototype)
  })
})
