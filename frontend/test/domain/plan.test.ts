import { describe, expect, it } from 'vitest'
import {
  allowsMore,
  canOwnAnother,
  DEFAULT_PLAN,
  emptySlotCount,
  exceedsLimit,
  getsDefaultProject,
  isLegacyLimit,
  isPlan,
  isWaitlistPlan,
  LAYOUTS,
  limitFor,
  lockedSlotCount,
  lowestPlanWith,
  PLAN_FEATURES,
  PLANS as PLANS_IN_ORDER,
  type Plan,
  planOf,
  planSyncs,
  plansAbove,
  plansForSale,
  readPlan,
  readProjectLimits,
  SYNCED_PLANS,
  showsUpgrade,
  UNHEARD_PROJECT_LIMIT,
  WIRE_PLANS,
  wirePlan,
  withinLimit,
} from '../../src/domain/plan.js'

const PLANS: readonly Plan[] = ['free', 'home', 'pro']

describe('the plan tables', () => {
  it('mirror the backend', () => {
    expect(SYNCED_PLANS).toEqual({ free: false, home: true, pro: true })
  })

  it.each([
    [0, 1, true],
    [1, 1, false],
    [4, 5, true],
    [5, 5, false],
    [0, 0, false],
    // -1 is tested before comparing: `0 >= -1` would make the unlimited plan unable to start.
    [0, -1, true],
    [1000, -1, true],
  ])('withinLimit(%i owned, limit %i) is %s', (owned, limit, expected) => {
    expect(withinLimit(owned, limit)).toBe(expected)
  })

  it('knows its plans and nothing else', () => {
    for (const plan of PLANS) expect(isPlan(plan)).toBe(true)
    for (const other of ['gold', '', undefined, null, 3, 'FREE']) expect(isPlan(other)).toBe(false)
  })

  it('reads anything unknown as free', () => {
    expect(planOf('pro')).toBe('pro')
    expect(planOf('platinum')).toBe('free')
    expect(planOf(undefined)).toBe('free')
  })

  it('assumes the plan that grants least when nothing is known', () => {
    expect(DEFAULT_PLAN).toBe('free')
    expect(planOf(undefined)).toBe(DEFAULT_PLAN)
  })

  it('asks the plan which layout, upgrade offer and sync it has', () => {
    // Free and Home share the slot list, so Free sees what Home gives (#388).
    expect(PLANS.map((p) => LAYOUTS[p])).toEqual(['slots', 'slots', 'table'])
    expect(PLANS.map(showsUpgrade)).toEqual([true, true, false])
    expect(PLANS.map(planSyncs)).toEqual([false, true, true])
    // Pro starts empty, with "Add project" (#389, decided 2026-12-16).
    expect(PLANS.map(getsDefaultProject)).toEqual([true, true, false])
  })
})

describe('the limit the page uses', () => {
  it('is one project when the server has not said, whatever the plan (ADR 0020)', () => {
    expect(limitFor()).toBe(1)
    expect(UNHEARD_PROJECT_LIMIT).toBe(1)
  })

  it('is what the server reported when it did, even -1 or 0', () => {
    expect(limitFor(3)).toBe(3)
    expect(limitFor(-1)).toBe(-1)
    expect(limitFor(0)).toBe(0)
  })
})

describe('whether another project may be owned', () => {
  it.each([
    [0, undefined, true],
    [1, undefined, false],
    [2, 3, true],
    [3, 3, false],
    [4, 5, true],
    [5, 5, false],
    [50, -1, true],
  ])('owning %i with limit %s may own another: %s', (owned, reported, allowed) => {
    expect(canOwnAnother(owned, reported)).toBe(allowed)
  })
})

describe('a legacy limit', () => {
  it.each([
    [5, 3, true],
    [3, 3, false],
    [3, 5, false],
    [-1, 5, true],
    [-1, 0, true],
    [5, -1, false],
    [-1, -1, false],
    [0, 0, false],
  ])('limit %i allows more than %i: %s', (a, b, expected) => {
    expect(allowsMore(a, b)).toBe(expected)
  })

  it('is an account limit above the plan limit, and unknown without the plan limit', () => {
    expect(isLegacyLimit(5, 3)).toBe(true)
    expect(isLegacyLimit(-1, 25)).toBe(true)
    expect(isLegacyLimit(3, 3)).toBe(false)
    expect(isLegacyLimit(5, undefined)).toBe(false)
  })
})

describe('whether an account owns more than its limit', () => {
  it.each([
    [1, 1, false],
    [2, 1, true],
    [6, 5, true],
    [5, 5, false],
    [0, 0, false],
    [1, 0, true],
    // Unlimited is never exceeded: `1000 > -1` would put every pro account over its limit.
    [1000, -1, false],
  ])('exceedsLimit(%i owned, limit %i) is %s', (owned, limit, expected) => {
    expect(exceedsLimit(owned, limit)).toBe(expected)
  })
})

describe('the plans in order', () => {
  it('lists every plan once, lowest first', () => {
    expect(PLANS_IN_ORDER).toEqual(['free', 'home', 'pro'])
    // Every plan the tables know, and no other: a fourth plan added to the tables but not here
    // would be missing from the comparison.
    expect([...PLANS_IN_ORDER].sort()).toEqual(Object.keys(SYNCED_PLANS).sort())
  })

  it.each([
    ['free', ['home', 'pro']],
    ['home', ['pro']],
    ['pro', []],
  ] satisfies [Plan, Plan[]][])('above %s: %j', (plan, above) => {
    expect(plansAbove(plan)).toEqual(above)
  })

  it.each([
    ['free', false],
    ['home', true],
    ['pro', true],
    ['gold', false],
    ['', false],
    [undefined, false],
    [null, false],
    [2, false],
  ])('can wait for %j: %s', (value, expected) => {
    expect(isWaitlistPlan(value)).toBe(expected)
  })

  it('compares client name, transfer and price per plan', () => {
    expect(PLAN_FEATURES).toEqual({
      free: { clientName: false, transfer: false, price: 'free' },
      home: { clientName: false, transfer: false, price: 'subscription' },
      pro: { clientName: true, transfer: true, price: 'subscription' },
    })
  })

  it.each([
    ['free', ['home', 'pro'], ['home', 'pro']],
    ['free', ['pro'], ['pro']],
    ['home', ['home', 'pro'], ['pro']],
    ['pro', ['home', 'pro'], []],
    ['free', [], []],
  ] satisfies [Plan, Plan[], Plan[]][])(
    'for sale above %s when %j is sold: %j',
    (plan, offered, forSale) => {
      expect(plansForSale(plan, offered)).toEqual(forSale)
    },
  )

  it.each([
    [0, 1, 1],
    [1, 1, 0],
    [1, 3, 2],
    [5, 3, 0],
    // Unlimited shows one: always room for the next, never an unbounded list.
    [7, -1, 1],
  ])('emptySlotCount(%i owned, limit %i) is %i', (owned, limit, expected) => {
    expect(emptySlotCount(owned, limit)).toBe(expected)
  })

  it.each([
    [1, 3, 2],
    [1, 5, 4],
    [3, 3, 0],
    [4, 3, 0],
    [1, -1, 1],
  ])('lockedSlotCount(%i shown, next plan %i) is %i', (shown, upgradeLimit, expected) => {
    expect(lockedSlotCount(shown, upgradeLimit)).toBe(expected)
  })

  it('cannot be changed from outside', () => {
    expect(Object.isFrozen(PLANS_IN_ORDER)).toBe(true)
    expect(Object.isFrozen(PLAN_FEATURES)).toBe(true)
  })
})

describe('reading a plan name from outside this build', () => {
  it.each([
    ['free', 'free'],
    ['home', 'home'],
    ['pro', 'pro'],
    // The read alias (#384): profiles cached before the rename, and a server not yet deployed,
    // still say `member`. Without the alias those accounts would read as Free.
    ['member', 'home'],
  ] satisfies [string, Plan][])('%s reads as the %s plan', (name, plan) => {
    expect(readPlan(name)).toBe(plan)
    expect(planOf(name)).toBe(plan)
  })

  it('keeps the alias out of the type guard: `member` is read, never a Plan value', () => {
    expect(isPlan('member')).toBe(false)
    expect(isWaitlistPlan('member')).toBe(false)
  })

  it('answers undefined for a name this build does not know', () => {
    // Not an error: the dialog shows such a matrix column without "Your plan" or waitlist
    // actions, so a fourth plan displays before this build learns it.
    expect(readPlan('enterprise')).toBeUndefined()
    expect(readPlan(undefined)).toBeUndefined()
    expect(readPlan(3)).toBeUndefined()
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'never answers %s off the prototype chain',
    (key) => {
      // The key is server data; a bare record lookup would answer with a function.
      expect(readPlan(key)).toBeUndefined()
    },
  )
})

describe('the plan name a request carries, until backend #105 is deployed (#384)', () => {
  it('sends Home as member, which servers before and after #105 both accept', () => {
    expect(PLANS.map(wirePlan)).toEqual(['free', 'member', 'pro'])
  })

  it('names only plans that read back as themselves', () => {
    // What is sent must come back as the same plan, or a reread profile would disagree.
    for (const plan of PLANS) expect(readPlan(wirePlan(plan))).toBe(plan)
    expect(Object.keys(WIRE_PLANS)).toEqual(['home'])
  })
})

describe("each plan's project limit, as GET /plans serves it (backend #101)", () => {
  it('reads integers as they are and null as unlimited, the -1 every limit here uses', () => {
    const limits = {
      free: { projects: 1, members: 0 },
      home: { projects: 3, members: 5 },
      pro: { projects: null, members: null },
    }

    expect(readProjectLimits(limits)).toEqual({ free: 1, home: 3, pro: -1 })
  })

  it('leaves out a plan it cannot read, so the page shows no locked slot from a guess', () => {
    const limits = {
      free: { members: 0 }, // the backend's "the matrix cannot say": projects absent
      home: { projects: 2.5 },
      pro: { projects: -3 },
      member: { projects: 3 }, // not a plan key: the alias is for plan names, not this map
    }

    expect(readProjectLimits(limits)).toEqual({})
  })

  it.each([
    ['absent, from a server before #101', undefined],
    ['null', null],
    ['an array', [{ projects: 1 }]],
    ['a string', 'three'],
  ])('reads nothing from limits that are %s', (_name, limits) => {
    expect(readProjectLimits(limits)).toEqual({})
  })

  it('reads a plan entry that is not an object as nothing, and keeps the others', () => {
    expect(readProjectLimits({ free: 1, home: { projects: 3 } })).toEqual({ home: 3 })
  })
})

describe('lowestPlanWith (#399)', () => {
  it('names the first plan, in upgrade order, that includes the feature', () => {
    expect(lowestPlanWith('transfer')).toBe('pro')
    expect(lowestPlanWith('clientName')).toBe('pro')
  })
})
