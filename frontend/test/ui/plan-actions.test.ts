import { describe, expect, it } from 'vitest'
import type { Plan } from '../../src/domain/plan.js'
import type { Account } from '../../src/ui/account-state.js'
import type { Billing, BillingStatus } from '../../src/ui/billing.js'
import { type PlanAction, planActions } from '../../src/ui/plan-actions.js'

/**
 * The plan actions per account state (#433, design #431 §4): which buttons the account page's
 * Plan card offers, in the order it offers them. One table over every state the backend sends,
 * the payment problem on top of them, and the older backend that sends no state.
 */

const AT = '2027-01-14T00:00:00Z'
const SELLS: readonly Plan[] = ['home', 'pro']

const sub = (status: BillingStatus, cancelAtPeriodEnd = false): Billing => ({
  status,
  currentPeriodEnd: AT,
  cancelAtPeriodEnd,
})

const renewing = (plan: Plan, extra: Partial<Account> = {}): Account => ({
  state: 'renewing',
  plan,
  periodEnd: AT,
  nextPayment: { amount: 900, currency: 'eur', at: AT },
  ...extra,
})

const changing = (plan: Plan, to: Plan, kind: 'cancel' | 'downgrade' | 'comp-end'): Account => ({
  state: 'changing',
  plan,
  change: { plan: to, at: AT, kind },
  ...(kind === 'comp-end' ? { complimentary: { endsAt: '2027-01-14', endsTo: to } } : {}),
})

interface Row {
  readonly name: string
  readonly plan: Plan
  readonly account: Account | undefined
  readonly billing?: Billing
  readonly offer?: readonly Plan[]
  readonly actions: readonly PlanAction[]
}

const ROWS: readonly Row[] = [
  {
    name: 'free: a Checkout per plan on sale',
    plan: 'free',
    account: { state: 'free', plan: 'free' },
    actions: [
      { kind: 'subscribe', plan: 'home' },
      { kind: 'subscribe', plan: 'pro' },
    ],
  },
  {
    name: 'free after an ended subscription: Checkout again, and its invoices',
    plan: 'free',
    account: { state: 'free', plan: 'free' },
    billing: sub('canceled'),
    actions: [
      { kind: 'subscribe', plan: 'home' },
      { kind: 'subscribe', plan: 'pro' },
      { kind: 'portal' },
    ],
  },
  {
    name: 'free with an unpaid subscription: no second Checkout, the portal to pay',
    plan: 'free',
    account: { state: 'free', plan: 'free' },
    billing: sub('unpaid'),
    actions: [{ kind: 'portal' }],
  },
  {
    name: 'renewing on Home: upgrade, cancel, payment method',
    plan: 'home',
    account: renewing('home'),
    billing: sub('active'),
    actions: [{ kind: 'upgrade', plan: 'pro' }, { kind: 'cancel' }, { kind: 'portal' }],
  },
  {
    name: 'renewing on Pro: change to Home, cancel, payment method',
    plan: 'pro',
    account: renewing('pro'),
    billing: sub('active'),
    actions: [{ kind: 'downgrade', plan: 'home' }, { kind: 'cancel' }, { kind: 'portal' }],
  },
  {
    name: 'renewing on Pro where Home is no longer sold: no change to it',
    plan: 'pro',
    account: renewing('pro'),
    billing: sub('active'),
    offer: ['pro'],
    actions: [{ kind: 'cancel' }, { kind: 'portal' }],
  },
  {
    name: 'renewing during a free extension: upgrades as usual',
    plan: 'home',
    account: renewing('home', { freeUntil: '2027-04-30' }),
    billing: sub('trialing'),
    actions: [{ kind: 'upgrade', plan: 'pro' }, { kind: 'cancel' }, { kind: 'portal' }],
  },
  {
    name: 'renewing with a failed payment: the payment method first, no upgrade',
    plan: 'home',
    account: renewing('home'),
    billing: sub('past_due'),
    actions: [{ kind: 'portal' }, { kind: 'cancel' }],
  },
  {
    name: 'renewing on Pro with a failed payment: the payment method first, then the lower ways',
    plan: 'pro',
    account: renewing('pro'),
    billing: sub('past_due'),
    actions: [{ kind: 'portal' }, { kind: 'downgrade', plan: 'home' }, { kind: 'cancel' }],
  },
  {
    name: 'renewing with no subscription behind it (an operator’s plan): nothing to change',
    plan: 'home',
    account: { state: 'renewing', plan: 'home' },
    actions: [],
  },
  {
    name: 'changing, a downgrade: Keep, and no upgrade',
    plan: 'pro',
    account: changing('pro', 'home', 'downgrade'),
    billing: sub('active'),
    actions: [{ kind: 'keep', plan: 'pro' }, { kind: 'portal' }],
  },
  {
    name: 'changing, a cancellation: Keep, and no upgrade',
    plan: 'home',
    account: changing('home', 'free', 'cancel'),
    billing: sub('active', true),
    actions: [{ kind: 'keep', plan: 'home' }, { kind: 'portal' }],
  },
  {
    name: 'changing with a failed payment: the payment method first, then Keep',
    plan: 'home',
    account: changing('home', 'free', 'cancel'),
    billing: sub('past_due', true),
    actions: [{ kind: 'portal' }, { kind: 'keep', plan: 'home' }],
  },
  {
    name: 'a complimentary plan ending: nothing to pay or keep, the operator decides',
    plan: 'pro',
    account: changing('pro', 'free', 'comp-end'),
    actions: [],
  },
  {
    name: 'complimentary: no payment actions',
    plan: 'pro',
    account: { state: 'complimentary', plan: 'pro' },
    actions: [],
  },
  {
    name: 'a deployment that sells nothing: nothing, whatever the state',
    plan: 'home',
    account: renewing('home'),
    billing: sub('active'),
    offer: [],
    actions: [],
  },
  {
    name: 'no state (a backend older than #118), no subscription: Subscribe',
    plan: 'free',
    account: undefined,
    actions: [
      { kind: 'subscribe', plan: 'home' },
      { kind: 'subscribe', plan: 'pro' },
    ],
  },
  {
    name: 'no state, a subscription: the portal home, where every change was made then',
    plan: 'home',
    account: undefined,
    billing: sub('active'),
    actions: [{ kind: 'portal' }],
  },
  {
    name: 'no state, an ended subscription: Subscribe again beside the portal',
    plan: 'home',
    account: undefined,
    billing: sub('canceled'),
    actions: [{ kind: 'subscribe', plan: 'pro' }, { kind: 'portal' }],
  },
]

describe('planActions', () => {
  it.each(ROWS)('$name', (row) => {
    expect(
      planActions({
        plan: row.plan,
        offer: row.offer ?? SELLS,
        billing: row.billing,
        account: row.account,
      }),
    ).toEqual(row.actions)
  })

  it('never offers a change to Free: cancelling is that change (#431)', () => {
    for (const row of ROWS) {
      const actions = planActions({
        plan: row.plan,
        offer: row.offer ?? SELLS,
        billing: row.billing,
        account: row.account,
      })
      expect(actions).not.toContainEqual({ kind: 'downgrade', plan: 'free' })
    }
  })

  it('never offers an upgrade while a change is scheduled (#431)', () => {
    for (const row of ROWS.filter((r) => r.account?.state === 'changing')) {
      const actions = planActions({
        plan: row.plan,
        offer: row.offer ?? SELLS,
        billing: row.billing,
        account: row.account,
      })
      expect(actions.map((action) => action.kind)).not.toContain('upgrade')
      expect(actions.map((action) => action.kind)).not.toContain('subscribe')
    }
  })
})
