import { describe, expect, it } from 'vitest'
import {
  compareRevisions,
  type LayoutRevision,
  latestRevision,
  mergeDevice,
  mergeLayoutHead,
  mergeRemarks,
  type Outline,
  type Placement,
  type Remark,
  type Revision,
} from '../../../src/domain/sync/merge.js'

const remark = (id: string, createdAt: string, text = `remark ${id}`): Remark => ({
  id,
  text,
  authorSub: 'auth0|someone',
  authorName: 'Someone',
  createdAt,
})

/**
 * Typed against the real interfaces rather than inferred from object literals. Inference
 * dropped `_deleted` whenever the other argument lacked it, which hid the property from the
 * compiler in precisely the tests that are about `_deleted`.
 */
type DeviceFixture = Revision & {
  readonly remarks: readonly Remark[]
  readonly name: string
  readonly room?: string
  readonly vendorName?: string
  readonly supportUrl?: string
  readonly catalogCheckedAt?: string
  readonly catalogSource?: 'found' | 'missing' | 'test-vendor' | 'unusable'
  readonly status?: 'draft'
  readonly vendorId?: number
  readonly productId?: number
}

const device = (
  _rev: string,
  updatedAt: string,
  remarks: readonly Remark[] = [],
  extra: Partial<DeviceFixture> = {},
): DeviceFixture => ({
  _id: 'device:1',
  _rev,
  updatedAt,
  remarks,
  name: 'Kitchen light',
  // A catalogue block is only ever written for a code that names its product, so a fixture
  // carrying one names it too; the merge copies a block only between known, equal products.
  vendorId: 0xfff1,
  productId: 0x8000,
  ...extra,
})

/**
 * CouchDB revision ids are `generation-hash`. Comparing them as plain strings is wrong in a
 * way that looks right: `'10-aaa' < '9-zzz'` lexicographically, so generation 10 would lose to
 * generation 9 and the newer write would be discarded.
 *
 * The comparison still has to be a *total* order. ADR 0010 is explicit that an ordering with
 * undefined ties lets replicas pick different winners and never converge, which is worse than
 * picking the wrong winner because there is no longer a single answer to converge on.
 */
describe('compareRevisions', () => {
  it('orders by generation numerically, not lexicographically', () => {
    expect(compareRevisions('10-aaa', '9-zzz')).toBeGreaterThan(0)
    expect(['9-zzz', '10-aaa'].sort(compareRevisions).at(-1)).toBe('10-aaa')
  })

  it('breaks equal generations by hash', () => {
    expect(compareRevisions('3-bbb', '3-aaa')).toBeGreaterThan(0)
    expect(compareRevisions('3-aaa', '3-bbb')).toBeLessThan(0)
  })

  it('reports identical revisions as equal', () => {
    expect(compareRevisions('3-aaa', '3-aaa')).toBe(0)
  })

  it('is antisymmetric, so sorting is stable whichever way the input arrives', () => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ['1-a', '2-a'],
      ['10-a', '9-z'],
      ['3-aaa', '3-aab'],
    ]
    for (const [a, b] of pairs) {
      expect(Math.sign(compareRevisions(a, b))).toBe(-Math.sign(compareRevisions(b, a)))
    }
  })

  it('never reports two distinct revisions as equal', () => {
    // A tie between distinct revisions is the failure ADR 0010 warns about: replicas diverge
    // permanently rather than converging on a single answer.
    const revs = ['1-a', '2-a', '10-a', '3-aaa', '3-aab', '9-zzz']
    for (const a of revs) {
      for (const b of revs) {
        if (a !== b) expect(compareRevisions(a, b)).not.toBe(0)
      }
    }
  })
})

/**
 * A revision id that is not `generation-hash` should not reach here. The comparator still
 * needs a defined answer for one, because throwing from inside a sort is a far worse failure
 * than ordering an unexpected value consistently.
 */
describe('compareRevisions tolerates malformed revision ids', () => {
  it.each([
    ['no separator at all', 'abc', '1-a'],
    ['a non-numeric generation', 'x-aaa', '1-a'],
  ])('orders %s below a well-formed one rather than throwing', (_label, bad, good) => {
    expect(() => compareRevisions(bad, good)).not.toThrow()
    expect(compareRevisions(bad, good)).toBeLessThan(0)
  })

  it('still gives a total order among malformed ids', () => {
    expect(compareRevisions('abc', 'abd')).toBeLessThan(0)
    expect(compareRevisions('abc', 'abc')).toBe(0)
  })
})

describe('latestRevision', () => {
  it('refuses an empty list rather than inventing a document', () => {
    // There is no document to return, and any fallback would be fabricated data written back
    // to the database as though it were a merge result.
    expect(() => latestRevision([])).toThrow(RangeError)
    expect(() => latestRevision([])).toThrow(/empty/i)
  })

  it('picks the most recent updatedAt', () => {
    const older = device('1-a', '2026-08-01T00:00:00.000Z')
    const newer = device('1-b', '2026-08-02T00:00:00.000Z')
    expect(latestRevision([older, newer])._rev).toBe('1-b')
  })

  it('breaks equal timestamps by revision, not by argument order', () => {
    const a = device('1-aaa', '2026-08-01T00:00:00.000Z')
    const b = device('1-bbb', '2026-08-01T00:00:00.000Z')
    expect(latestRevision([a, b])._rev).toBe('1-bbb')
    expect(latestRevision([b, a])._rev).toBe('1-bbb')
  })

  it('prefers a later timestamp even when the revision is lower', () => {
    // updatedAt is the primary key; _rev only breaks ties.
    const lowRevLate = device('1-aaa', '2026-08-09T00:00:00.000Z')
    const highRevEarly = device('9-zzz', '2026-08-01T00:00:00.000Z')
    expect(latestRevision([lowRevLate, highRevEarly])._rev).toBe('1-aaa')
  })
})

describe('mergeRemarks', () => {
  const a = remark('aaa', '2026-08-01T10:00:00.000Z')
  const b = remark('bbb', '2026-08-01T11:00:00.000Z')
  const c = remark('ccc', '2026-08-01T12:00:00.000Z')

  it('keeps every remark from every revision exactly once', () => {
    const merged = mergeRemarks([device('1-a', 'x', [a, b]), device('1-b', 'y', [a, c])])
    expect(merged.map((r) => r.id)).toEqual(['aaa', 'bbb', 'ccc'])
  })

  it('orders by createdAt', () => {
    const merged = mergeRemarks([device('1-a', 'x', [c, a]), device('1-b', 'y', [b])])
    expect(merged.map((r) => r.createdAt)).toEqual([
      '2026-08-01T10:00:00.000Z',
      '2026-08-01T11:00:00.000Z',
      '2026-08-01T12:00:00.000Z',
    ])
  })

  it('breaks equal createdAt by remark id', () => {
    const same = '2026-08-01T10:00:00.000Z'
    const merged = mergeRemarks([
      device('1-a', 'x', [remark('zzz', same), remark('aaa', same)]),
      device('1-b', 'y', [remark('mmm', same)]),
    ])
    expect(merged.map((r) => r.id)).toEqual(['aaa', 'mmm', 'zzz'])
  })

  it('gives the same result whatever order the revisions arrive in', () => {
    const one = device('1-a', 'x', [b, a])
    const two = device('1-b', 'y', [c])
    const three = device('1-c', 'z', [a])
    expect(mergeRemarks([one, two, three])).toEqual(mergeRemarks([three, one, two]))
    expect(mergeRemarks([one, two, three])).toEqual(mergeRemarks([two, three, one]))
  })

  it('tolerates revisions with no remarks at all', () => {
    const merged = mergeRemarks([
      device('1-a', 'x', [a]),
      { _id: 'device:1', _rev: '1-b', updatedAt: 'y' },
    ])
    expect(merged.map((r) => r.id)).toEqual(['aaa'])
  })

  it('returns nothing when no revision has remarks', () => {
    expect(mergeRemarks([device('1-a', 'x'), device('1-b', 'y')])).toEqual([])
  })

  /**
   * Remarks are immutable once written, so the same id carrying different text should not
   * happen. It still needs a defined answer: an undefined one lets two replicas keep
   * different text forever, which is the divergence ADR 0010 exists to prevent.
   */
  it('resolves the same id carrying different text by the containing revision', () => {
    const early = device('1-a', '2026-08-01T00:00:00.000Z', [remark('aaa', 'T', 'first text')])
    const late = device('1-b', '2026-08-02T00:00:00.000Z', [remark('aaa', 'T', 'second text')])

    expect(mergeRemarks([early, late])[0]?.text).toBe('second text')
    expect(mergeRemarks([late, early])[0]?.text).toBe('second text')
  })
})

describe('mergeDevice', () => {
  const a = remark('aaa', '2026-08-01T10:00:00.000Z')
  const b = remark('bbb', '2026-08-01T11:00:00.000Z')
  const c = remark('ccc', '2026-08-01T12:00:00.000Z')

  it('unions the remarks and takes scalars from the latest revision', () => {
    const winner = device('1-a', '2026-08-01T00:00:00.000Z', [a, b], { name: 'Old name' })
    const other = device('1-b', '2026-08-02T00:00:00.000Z', [a, c], { name: 'New name' })

    const merged = mergeDevice(winner, [other])

    expect(merged.name).toBe('New name')
    expect(merged.remarks.map((r) => r.id)).toEqual(['aaa', 'bbb', 'ccc'])
  })

  it('takes the scalar from the higher revision when timestamps are equal', () => {
    const same = '2026-08-01T00:00:00.000Z'
    const low = device('1-aaa', same, [], { name: 'Low' })
    const high = device('1-bbb', same, [], { name: 'High' })

    expect(mergeDevice(low, [high]).name).toBe('High')
    expect(mergeDevice(high, [low]).name).toBe('High')
  })

  /**
   * The requirement from ADR 0010: the merge is a pure function of the *set* of conflicting
   * revisions. Which one CouchDB happened to name the winner must not change the answer, or
   * two replicas merging the same conflict reach different results and never converge.
   */
  it('gives an identical result for every permutation of the same revisions', () => {
    const one = device('1-a', '2026-08-01T00:00:00.000Z', [a], { name: 'One' })
    const two = device('2-b', '2026-08-02T00:00:00.000Z', [b], { name: 'Two' })
    const three = device('1-c', '2026-08-01T00:00:00.000Z', [c], { name: 'Three' })

    const permutations = [
      mergeDevice(one, [two, three]),
      mergeDevice(one, [three, two]),
      mergeDevice(two, [one, three]),
      mergeDevice(two, [three, one]),
      mergeDevice(three, [one, two]),
      mergeDevice(three, [two, one]),
    ]
    for (const result of permutations) expect(result).toEqual(permutations[0])
  })

  it('is idempotent: merging a merged result changes nothing', () => {
    const one = device('1-a', '2026-08-01T00:00:00.000Z', [a])
    const two = device('2-b', '2026-08-02T00:00:00.000Z', [b])
    const once = mergeDevice(one, [two])
    expect(mergeDevice(once, [])).toEqual(once)
  })

  it('returns the winner unchanged when there is nothing to merge', () => {
    const only = device('1-a', '2026-08-01T00:00:00.000Z', [a])
    expect(mergeDevice(only, [])).toEqual(only)
  })

  it('does not mutate its inputs', () => {
    const winner = device('1-a', '2026-08-01T00:00:00.000Z', [a])
    const other = device('1-b', '2026-08-02T00:00:00.000Z', [b])
    const snapshot = JSON.stringify([winner, other])

    mergeDevice(winner, [other])

    expect(JSON.stringify([winner, other])).toBe(snapshot)
  })
})

/**
 * The property the whole module exists to guarantee. Anything not carried in the documents -
 * local time, arrival order, which replica ran the merge - breaks convergence, and the
 * symptom is two replicas that disagree permanently rather than an error anyone can see.
 */
describe('the merge consults nothing outside the documents', () => {
  it('produces byte-identical output across repeated runs', () => {
    const one = device('1-a', '2026-08-01T00:00:00.000Z', [remark('aaa', '2026-08-01T10:00:00Z')])
    const two = device('2-b', '2026-08-02T00:00:00.000Z', [remark('bbb', '2026-08-01T11:00:00Z')])

    const results = Array.from({ length: 5 }, () => JSON.stringify(mergeDevice(one, [two])))
    expect(new Set(results).size).toBe(1)
  })

  it('does not depend on the current time', () => {
    const one = device('1-a', '2099-01-01T00:00:00.000Z', [])
    const two = device('2-b', '1999-01-01T00:00:00.000Z', [], { name: 'Ancient' })

    // A revision timestamped in the future still wins: the rule is "latest updatedAt",
    // not "latest that is not in the future".
    expect(mergeDevice(two, [one])._rev).toBe('1-a')
  })
})

/**
 * The catalogue block is a unit (spec §Merging). The common case it protects: backfill on one
 * replica fills the names while somebody renames the device on another. The rename is newer and
 * wins the scalars; without this rule it would also carry its *absent* block and erase the names.
 */
describe('mergeDevice and the catalogue block', () => {
  const FOUND = {
    vendorName: 'Aqara',
    supportUrl: 'https://www.aqara.com/support',
    catalogCheckedAt: '2026-10-05T10:00:00.000Z',
    catalogSource: 'found' as const,
  }

  it('keeps the block from the revision that looked it up, under a newer edit without one', () => {
    const backfilled = device('2-a', '2026-10-05T10:00:01.000Z', [], FOUND)
    const renamed = device('2-b', '2026-10-05T11:00:00.000Z', [], { name: 'Hall sensor' })

    const merged = mergeDevice(renamed, [backfilled])

    expect(merged.name).toBe('Hall sensor')
    expect(merged.vendorName).toBe('Aqara')
    expect(merged.catalogSource).toBe('found')
  })

  it('takes the whole block from the newer check, removing fields the newer one lacks', () => {
    const older = device('2-a', '2026-10-06T00:00:00.000Z', [], FOUND)
    const newer = device('2-b', '2026-10-05T00:00:00.000Z', [], {
      catalogCheckedAt: '2026-10-05T12:00:00.000Z',
      catalogSource: 'found',
      vendorName: 'Aqara Home',
    })

    const merged = mergeDevice(older, [newer])

    // `older` wins the scalars by updatedAt; `newer` wins the block by catalogCheckedAt.
    expect(merged._rev).toBe('2-a')
    expect(merged.vendorName).toBe('Aqara Home')
    expect(merged).not.toHaveProperty('supportUrl')
  })

  it('breaks a tie in catalogCheckedAt by (updatedAt, _rev), so replicas agree', () => {
    const one = device('2-a', '2026-10-05T10:00:00.000Z', [], { ...FOUND, vendorName: 'One' })
    const two = device('2-b', '2026-10-05T10:00:00.000Z', [], { ...FOUND, vendorName: 'Two' })
    expect(mergeDevice(one, [two]).vendorName).toBe('Two')
    expect(mergeDevice(two, [one]).vendorName).toBe('Two')
  })

  it('leaves a document with no block on any side unchanged', () => {
    const one = device('1-a', '2026-08-01T00:00:00.000Z')
    const two = device('2-b', '2026-08-02T00:00:00.000Z')
    expect(mergeDevice(one, [two])).not.toHaveProperty('catalogCheckedAt')
  })

  it('lets a stale backfill win only the block, never the scalars of a newer rename', () => {
    // Ruling R26. X renames and moves the device offline at 10:00. Y, still holding the 09:00
    // copy, backfills at 10:05. The backfill keeps the 09:00 updatedAt (a catalogue-only write
    // is not an edit), so although its `_rev` sorts after the rename's, the rename is later.
    const renamed = device('2-a', '2026-10-05T10:00:00.000Z', [], {
      name: 'Hall sensor',
      room: 'Hall',
    })
    const backfilled = device('2-b', '2026-10-05T09:00:00.000Z', [], {
      room: 'Kitchen',
      ...FOUND,
      catalogCheckedAt: '2026-10-05T10:05:00.000Z',
    })

    for (const merged of [mergeDevice(renamed, [backfilled]), mergeDevice(backfilled, [renamed])]) {
      expect(merged.name).toBe('Hall sensor')
      expect(merged.room).toBe('Hall')
      expect(merged.vendorName).toBe('Aqara')
      expect(merged.catalogCheckedAt).toBe('2026-10-05T10:05:00.000Z')
    }
  })

  it('stays permutation-independent with blocks involved', () => {
    const a = device('2-a', '2026-10-05T10:00:01.000Z', [], FOUND)
    const b = device('2-b', '2026-10-05T11:00:00.000Z', [], { name: 'Hall sensor' })
    const c = device('1-c', '2026-10-04T00:00:00.000Z', [], {
      catalogCheckedAt: '2026-10-04T00:00:00.000Z',
      catalogSource: 'missing',
    })
    const results = [mergeDevice(a, [b, c]), mergeDevice(b, [c, a]), mergeDevice(c, [a, b])]
    for (const result of results) expect(result).toEqual(results[0])
  })
})

describe('mergeDevice and drafts (#358)', () => {
  const finished = device('3-f', '2026-11-24T10:00:00.000Z', [], { name: 'Finished' })
  const draftLater = device(
    '3-d',
    '2026-11-24T11:00:00.000Z',
    [remark('r1', '2026-11-24T11:00:00.000Z')],
    {
      name: 'Draft edit',
      status: 'draft',
    },
  )

  it('a complete revision beats a draft, however late the draft was written', () => {
    for (const merged of [
      mergeDevice(finished, [draftLater]),
      mergeDevice(draftLater, [finished]),
    ]) {
      expect(merged).not.toHaveProperty('status')
      expect(merged.name).toBe('Finished')
      // Remarks are still unioned: nothing written on the draft side is lost there.
      expect(merged.remarks.map((each) => each.id)).toEqual(['r1'])
    }
  })

  it('between drafts only, the latest wins as before', () => {
    const early = device('2-d', '2026-11-24T09:00:00.000Z', [], { name: 'Early', status: 'draft' })
    expect(mergeDevice(early, [draftLater])).toMatchObject({ name: 'Draft edit', status: 'draft' })
  })

  it('takes the catalogue block only from a revision naming the same product', () => {
    const named = device('2-a', '2026-11-24T09:00:00.000Z', [], {
      vendorId: 1,
      productId: 1,
      vendorName: 'Old product',
      catalogCheckedAt: '2026-11-24T12:00:00.000Z',
      catalogSource: 'found',
    })
    const recoded = device('3-b', '2026-11-24T10:00:00.000Z', [], { vendorId: 2, productId: 2 })
    for (const merged of [mergeDevice(named, [recoded]), mergeDevice(recoded, [named])]) {
      expect(merged.vendorId).toBe(2)
      expect(merged).not.toHaveProperty('vendorName')
      expect(merged).not.toHaveProperty('catalogCheckedAt')
    }
  })

  it('copies no block between revisions whose product is unknown', () => {
    // Two short codes carry no ids, so "both undefined" says nothing about being one product.
    const unknown = (fixture: DeviceFixture): DeviceFixture => {
      const { vendorId: _vendor, productId: _product, ...rest } = fixture
      return rest
    }
    const named = unknown(
      device('2-a', '2026-11-24T09:00:00.000Z', [], {
        vendorName: 'Old code',
        catalogCheckedAt: '2026-11-24T12:00:00.000Z',
        catalogSource: 'found',
      }),
    )
    const recoded = unknown(device('3-b', '2026-11-24T10:00:00.000Z', [], { name: 'New code' }))
    for (const merged of [mergeDevice(named, [recoded]), mergeDevice(recoded, [named])]) {
      expect(merged.name).toBe('New code')
      expect(merged).not.toHaveProperty('vendorName')
    }
  })
})

/**
 * A layout head (#143). Typed against `LayoutRevision`, which is what the merge sees; the
 * head's other fields (viewBox, plan) are import-time constants and ride along with `latest`.
 */
const layout = (
  _rev: string,
  updatedAt: string,
  placements: Readonly<Record<string, Placement>> = {},
  extra: Partial<LayoutRevision> = {},
): LayoutRevision => ({
  _id: 'layout:1',
  _rev,
  updatedAt,
  room: 'Ground Floor',
  roomAt: '2026-11-24T09:00:00.000Z',
  title: 'Ground floor plan',
  titleAt: '2026-11-24T09:00:00.000Z',
  placements,
  ...extra,
})

const at = (x: number, y: number, when: string): Placement => ({ x, y, at: when })
const removed = (when: string): Placement => ({ removed: true, at: when })

/** Every order of a list, so a property can be checked over all of them. */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]]
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  )
}

/** Merges a list as the conflict watcher would: the first as CouchDB's winner. */
const mergeAll = (revisions: readonly LayoutRevision[]): LayoutRevision => {
  const [winner, ...conflicts] = revisions
  if (winner === undefined) throw new RangeError('nothing to merge')
  return mergeLayoutHead(winner, conflicts)
}

describe('mergeLayoutHead: placements (#143)', () => {
  it('unions placements by device', () => {
    const a = layout('2-a', '2026-11-24T10:00:00.000Z', {
      one: at(1, 1, '2026-11-24T10:00:00.000Z'),
    })
    const b = layout('2-b', '2026-11-24T10:01:00.000Z', {
      two: at(2, 2, '2026-11-24T10:01:00.000Z'),
    })

    expect(mergeLayoutHead(a, [b]).placements).toEqual({
      one: at(1, 1, '2026-11-24T10:00:00.000Z'),
      two: at(2, 2, '2026-11-24T10:01:00.000Z'),
    })
  })

  it('keeps the later position of a device, whichever head carries it', () => {
    // The head with the *older* updatedAt carries the newer position: per entry, not per head.
    const older = layout('3-a', '2026-11-24T12:00:00.000Z', {
      one: at(1, 1, '2026-11-24T10:00:00.000Z'),
    })
    const newer = layout('2-b', '2026-11-24T11:00:00.000Z', {
      one: at(9, 9, '2026-11-24T11:00:00.000Z'),
    })

    for (const merged of [mergeLayoutHead(older, [newer]), mergeLayoutHead(newer, [older])]) {
      expect(merged.placements.one).toEqual(at(9, 9, '2026-11-24T11:00:00.000Z'))
    }
  })

  it('lets a removal beat an older placement, and a later placement beat a removal', () => {
    // Each head that carries the losing entry is the newer head, so a per-head rule would fail.
    const placed = layout('2-c', '2026-11-24T12:00:00.000Z', {
      one: at(1, 1, '2026-11-24T10:00:00.000Z'),
    })
    const gone = layout('2-b', '2026-11-24T11:00:00.000Z', {
      one: removed('2026-11-24T10:05:00.000Z'),
    })
    const back = layout('2-a', '2026-11-24T10:06:00.000Z', {
      one: at(3, 3, '2026-11-24T10:06:00.000Z'),
    })

    expect(mergeLayoutHead(placed, [gone]).placements.one).toEqual(
      removed('2026-11-24T10:05:00.000Z'),
    )
    expect(mergeLayoutHead(gone, [placed]).placements.one).toEqual(
      removed('2026-11-24T10:05:00.000Z'),
    )
    expect(mergeLayoutHead(gone, [back]).placements.one).toEqual(
      at(3, 3, '2026-11-24T10:06:00.000Z'),
    )
  })

  it('lets a removal beat a placement made at the same moment', () => {
    const when = '2026-11-24T10:00:00.000Z'
    const placed = layout('2-b', when, { one: at(1, 1, when) })
    const gone = layout('2-a', when, { one: removed(when) })

    expect(mergeLayoutHead(placed, [gone]).placements.one).toEqual(removed(when))
    expect(mergeLayoutHead(gone, [placed]).placements.one).toEqual(removed(when))
  })

  it('breaks a tie between two placements by the larger x, then the larger y', () => {
    const when = '2026-11-24T10:00:00.000Z'
    const left = layout('2-c', when, { one: at(1, 5, when) })
    const right = layout('2-b', when, { one: at(2, 0, when) })
    const higher = layout('2-a', when, { one: at(2, 3, when) })

    for (const order of permutations([left, right, higher])) {
      expect(mergeAll(order).placements.one).toEqual(at(2, 3, when))
    }
  })

  it('ends at one position for equal-time placements, whatever head is merged in between', () => {
    // The spec's regression: a tie broken by the carrying head's (updatedAt, _rev) would change
    // when an unrelated, newer head joins the merge, and two replicas could keep different
    // positions for one device forever.
    const when = '2026-11-24T10:00:00.000Z'
    const a = layout('2-a', '2026-11-24T10:00:00.000Z', { one: at(1, 1, when) })
    const b = layout('2-b', '2026-11-24T10:00:00.000Z', { one: at(2, 2, when) })
    const unrelated = layout('5-z', '2026-11-24T23:00:00.000Z', {
      other: at(7, 7, '2026-11-24T23:00:00.000Z'),
    })

    const direct = mergeLayoutHead(a, [b]).placements.one
    const reversed = mergeLayoutHead(b, [a]).placements.one
    const throughUnrelated = mergeLayoutHead(mergeLayoutHead(a, [unrelated]), [b]).placements.one
    const otherWay = mergeLayoutHead(mergeLayoutHead(b, [unrelated]), [a]).placements.one

    expect(direct).toEqual(at(2, 2, when))
    expect(reversed).toEqual(direct)
    expect(throughUnrelated).toEqual(direct)
    expect(otherWay).toEqual(direct)
  })

  it('is idempotent', () => {
    const a = layout('2-a', '2026-11-24T10:00:00.000Z', {
      one: at(1, 1, '2026-11-24T10:00:00.000Z'),
      two: removed('2026-11-24T10:00:00.000Z'),
    })
    expect(mergeLayoutHead(a, [a])).toEqual(a)
    expect(mergeLayoutHead(a, [])).toEqual(a)
  })

  it('is commutative and associative over a set of heads', () => {
    const heads = [
      layout('2-a', '2026-11-24T10:00:00.000Z', {
        one: at(1, 1, '2026-11-24T10:00:00.000Z'),
        two: at(5, 5, '2026-11-24T10:00:00.000Z'),
      }),
      layout(
        '3-b',
        '2026-11-24T11:00:00.000Z',
        {
          one: removed('2026-11-24T10:00:00.000Z'),
          three: at(3, 3, '2026-11-24T11:00:00.000Z'),
        },
        { room: 'Upstairs', roomAt: '2026-11-24T09:30:00.000Z' },
      ),
      layout(
        '2-c',
        '2026-11-24T10:30:00.000Z',
        {
          two: at(6, 4, '2026-11-24T10:00:00.000Z'),
        },
        { title: 'Wiring', titleAt: '2026-11-24T10:30:00.000Z' },
      ),
    ] as const
    const [a, b, c] = heads
    const expected = mergeAll(heads)

    for (const order of permutations(heads)) expect(mergeAll(order)).toEqual(expected)
    expect(mergeLayoutHead(mergeLayoutHead(a, [b]), [c])).toEqual(expected)
    expect(mergeLayoutHead(a, [mergeLayoutHead(b, [c])])).toEqual(expected)
    expect(mergeLayoutHead(mergeLayoutHead(c, [a]), [b])).toEqual(expected)
    expect(expected.placements).toEqual({
      one: removed('2026-11-24T10:00:00.000Z'),
      two: at(6, 4, '2026-11-24T10:00:00.000Z'),
      three: at(3, 3, '2026-11-24T11:00:00.000Z'),
    })
  })

  it('keeps an entry keyed __proto__ as an entry', () => {
    const placements = JSON.parse(
      '{"__proto__":{"x":1,"y":2,"at":"2026-11-24T10:00:00.000Z"}}',
    ) as Record<string, Placement>
    const merged = mergeLayoutHead(layout('2-a', '2026-11-24T10:00:00.000Z', placements), [
      layout('2-b', '2026-11-24T10:00:00.000Z'),
    ])

    expect(Object.getPrototypeOf(merged.placements)).toBe(Object.prototype)
    expect(Object.keys(merged.placements)).toEqual(['__proto__'])
  })
})

describe('mergeLayoutHead: room and title (#143)', () => {
  it('keeps an offline rename against a later placement save from a replica with the old room', () => {
    // Replica A renamed the room offline at 10:00. Replica B, still on the old room, saved
    // placements at 11:00. B's head is newer by updatedAt, and must not move the plan back.
    const renamed = layout(
      '3-a',
      '2026-11-24T10:00:00.000Z',
      {},
      {
        room: 'Ground Floor/Hall',
        roomAt: '2026-11-24T10:00:00.000Z',
      },
    )
    const placed = layout('3-b', '2026-11-24T11:00:00.000Z', {
      one: at(1, 1, '2026-11-24T11:00:00.000Z'),
    })

    for (const merged of [mergeLayoutHead(renamed, [placed]), mergeLayoutHead(placed, [renamed])]) {
      expect(merged.room).toBe('Ground Floor/Hall')
      expect(merged.roomAt).toBe('2026-11-24T10:00:00.000Z')
      expect(merged.placements.one).toEqual(at(1, 1, '2026-11-24T11:00:00.000Z'))
      expect(merged.updatedAt).toBe('2026-11-24T11:00:00.000Z')
    }
  })

  it('keeps an offline retitle against a later placement save, the same way', () => {
    const retitled = layout(
      '3-a',
      '2026-11-24T10:00:00.000Z',
      {},
      {
        title: 'Wiring plan',
        titleAt: '2026-11-24T10:00:00.000Z',
      },
    )
    const placed = layout('3-b', '2026-11-24T11:00:00.000Z', {
      one: at(1, 1, '2026-11-24T11:00:00.000Z'),
    })

    for (const merged of [
      mergeLayoutHead(retitled, [placed]),
      mergeLayoutHead(placed, [retitled]),
    ]) {
      expect(merged.title).toBe('Wiring plan')
      expect(merged.titleAt).toBe('2026-11-24T10:00:00.000Z')
    }
  })

  it('takes room and title each from its own latest write, not from one head', () => {
    const renamed = layout(
      '2-a',
      '2026-11-24T10:00:00.000Z',
      {},
      {
        room: 'Cellar',
        roomAt: '2026-11-24T10:00:00.000Z',
      },
    )
    const retitled = layout(
      '2-b',
      '2026-11-24T09:30:00.000Z',
      {},
      {
        title: 'Cellar wiring',
        titleAt: '2026-11-24T09:30:00.000Z',
      },
    )

    const merged = mergeLayoutHead(renamed, [retitled])
    expect(merged.room).toBe('Cellar')
    expect(merged.title).toBe('Cellar wiring')
  })

  it('breaks a tie in room or title by the larger value, in code-point order', () => {
    const when = '2026-11-24T10:00:00.000Z'
    const a = layout(
      '2-a',
      '2026-11-24T10:00:00.000Z',
      {},
      { room: 'Attic', roomAt: when, title: 'b', titleAt: when },
    )
    const b = layout(
      '9-z',
      '2026-11-24T12:00:00.000Z',
      {},
      { room: 'Annex', roomAt: when, title: 'a', titleAt: when },
    )

    for (const merged of [mergeLayoutHead(a, [b]), mergeLayoutHead(b, [a])]) {
      expect(merged.room).toBe('Attic')
      expect(merged.title).toBe('b')
    }
  })
})

/**
 * Room outlines (#464): `outlines` merges like `placements`, a union by room, each entry
 * last-write-wins by its own `at`, a removal tombstone winning a tie, then the larger shape
 * path. A head written before #464 has no `outlines`, and merging only such heads adds none.
 */
describe('mergeLayoutHead: outlines (#464)', () => {
  const outline = (shape: readonly number[], when: string): Outline => ({ shape, at: when })
  const cleared = (when: string): Outline => ({ removed: true, at: when })
  const T1 = '2026-12-19T10:00:00.000Z'
  const T2 = '2026-12-19T11:00:00.000Z'

  it('adds no outlines to heads that have none', () => {
    const merged = mergeLayoutHead(layout('2-a', T1), [layout('2-b', T2)])
    expect(merged).not.toHaveProperty('outlines')
  })

  it('unions two rooms outlined on two replicas', () => {
    const a = layout('2-a', T1, {}, { outlines: { Kitchen: outline([0], T1) } })
    const b = layout('2-b', T2, {}, { outlines: { Hall: outline([1], T2) } })

    for (const merged of [mergeLayoutHead(a, [b]), mergeLayoutHead(b, [a])]) {
      expect(merged.outlines).toEqual({ Hall: outline([1], T2), Kitchen: outline([0], T1) })
    }
  })

  it('keeps a head’s outlines when merged with a head from before #464', () => {
    const outlined = layout('2-a', T1, {}, { outlines: { Kitchen: outline([0], T1) } })
    const old = layout('3-b', T2, { one: at(1, 1, T2) })

    for (const merged of [mergeLayoutHead(outlined, [old]), mergeLayoutHead(old, [outlined])]) {
      expect(merged.outlines).toEqual({ Kitchen: outline([0], T1) })
      expect(merged.placements.one).toEqual(at(1, 1, T2))
    }
  })

  it('keeps the later outline of a room, whichever head carries it', () => {
    // The head with the older updatedAt carries the newer outline: per entry, not per head.
    const olderEntry = layout('5-a', T2, {}, { outlines: { Kitchen: outline([0], T1) } })
    const newerEntry = layout('2-b', T1, {}, { outlines: { Kitchen: outline([3], T2) } })

    for (const merged of [
      mergeLayoutHead(olderEntry, [newerEntry]),
      mergeLayoutHead(newerEntry, [olderEntry]),
    ]) {
      expect(merged.outlines?.Kitchen).toEqual(outline([3], T2))
    }
  })

  it('lets a removal beat an older outline, and a later outline beat a removal', () => {
    const tagged = layout('2-a', T2, {}, { outlines: { Kitchen: outline([0], T1) } })
    const gone = layout(
      '2-b',
      T1,
      {},
      { outlines: { Kitchen: cleared('2026-12-19T10:30:00.000Z') } },
    )
    const back = layout('2-c', T1, {}, { outlines: { Kitchen: outline([4], T2) } })

    expect(mergeLayoutHead(tagged, [gone]).outlines?.Kitchen).toEqual(
      cleared('2026-12-19T10:30:00.000Z'),
    )
    expect(mergeAll([gone, back, tagged]).outlines?.Kitchen).toEqual(outline([4], T2))
  })

  it('breaks a tie by a removal, then by the larger shape path, whatever the order', () => {
    const a = layout('2-a', T1, {}, { outlines: { Kitchen: outline([2, 0], T1) } })
    const b = layout('2-b', T1, {}, { outlines: { Kitchen: outline([2, 0, 1], T1) } })
    const c = layout('2-c', T1, {}, { outlines: { Kitchen: outline([10], T1) } })
    for (const order of permutations([a, b, c])) {
      // Compared as numbers, index by index: [10] after [2, …], and a longer path after its prefix.
      expect(mergeAll(order).outlines?.Kitchen).toEqual(outline([10], T1))
    }
    const d = layout('2-d', T1, {}, { outlines: { Kitchen: cleared(T1) } })
    for (const order of permutations([a, c, d])) {
      expect(mergeAll(order).outlines?.Kitchen).toEqual(cleared(T1))
    }
    expect(mergeAll([a, b]).outlines?.Kitchen).toEqual(outline([2, 0, 1], T1))
  })

  it('keeps both entries when two replicas outline one shape for two rooms', () => {
    // At most one room per shape is a rule of the read (`liveOutlines`), not of the merge: the
    // merge cannot know which one the reader meant, so it keeps both and every replica agrees.
    const a = layout('2-a', T1, {}, { outlines: { Kitchen: outline([0], T1) } })
    const b = layout('2-b', T2, {}, { outlines: { Pantry: outline([0], T2) } })
    expect(mergeLayoutHead(a, [b]).outlines).toEqual({
      Kitchen: outline([0], T1),
      Pantry: outline([0], T2),
    })
  })

  it('is commutative, associative and idempotent over outlines', () => {
    const heads = [
      layout('2-a', T1, {}, { outlines: { Kitchen: outline([0], T1), Hall: outline([1], T1) } }),
      layout('3-b', T2, {}, { outlines: { Kitchen: cleared(T1), Den: outline([2], T2) } }),
      layout('2-c', T1, {}, { outlines: { Hall: outline([5], T1) } }),
    ] as const
    const [a, b, c] = heads
    const expected = mergeAll(heads)

    for (const order of permutations(heads)) expect(mergeAll(order)).toEqual(expected)
    expect(mergeLayoutHead(mergeLayoutHead(a, [b]), [c])).toEqual(expected)
    expect(mergeLayoutHead(a, [mergeLayoutHead(b, [c])])).toEqual(expected)
    expect(mergeLayoutHead(expected, [expected])).toEqual(expected)
    expect(expected.outlines).toEqual({
      Den: outline([2], T2),
      Hall: outline([5], T1),
      Kitchen: cleared(T1),
    })
  })
})
