import { describe, expect, it } from 'vitest'
import {
  type Account,
  amountText,
  isAccount,
  isComplimentary,
  planChangeOf,
  utcDayText,
} from '../../src/ui/account-state.js'

/**
 * The account's state on the profile (#432, backend #118): the guard at the trust boundary, the
 * change it schedules, and how its amounts and days are written.
 */

const RENEWING: Account = {
  state: 'renewing',
  plan: 'home',
  nextPayment: { amount: 900, currency: 'eur', at: '2027-01-14T00:00:00Z' },
  periodEnd: '2027-01-14T00:00:00Z',
}

describe('isAccount', () => {
  it.each<[string, unknown]>([
    ['free', { state: 'free', plan: 'free' }],
    ['renewing', RENEWING],
    [
      'changing, a downgrade',
      {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'home', at: '2027-01-14T00:00:00Z', kind: 'downgrade' },
        nextPayment: { amount: 900, currency: 'eur', at: '2027-01-14T00:00:00Z' },
        periodEnd: '2027-01-14T00:00:00Z',
      },
    ],
    ['complimentary', { state: 'complimentary', plan: 'pro' }],
    [
      'a complimentary plan ending',
      {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'free', at: '2027-02-15T00:00:00Z', kind: 'comp-end' },
        complimentary: { endsAt: '2027-02-15', endsTo: 'free' },
      },
    ],
    ['a free extension', { ...RENEWING, freeUntil: '2027-04-30' }],
  ])('reads %s', (_label, value) => {
    expect(isAccount(value)).toBe(true)
  })

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['null', null],
    ['a string', 'renewing'],
    ['an unknown state', { state: 'gifted', plan: 'pro' }],
    ['no plan', { state: 'free' }],
    ['an unknown plan', { state: 'renewing', plan: 'gold' }],
    [
      'an amount that is not a whole number',
      { ...RENEWING, nextPayment: { amount: 9.5, currency: 'eur', at: '2027-01-14T00:00:00Z' } },
    ],
    [
      'a currency that is not a code',
      { ...RENEWING, nextPayment: { amount: 900, currency: 'euro', at: '2027-01-14T00:00:00Z' } },
    ],
    ['a payment with no date', { ...RENEWING, nextPayment: { amount: 900, currency: 'eur' } }],
    [
      'a payment date that is not one',
      { ...RENEWING, nextPayment: { amount: 900, currency: 'eur', at: 'soon' } },
    ],
    [
      'an unknown change kind',
      {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'home', at: '2027-01-14T00:00:00Z', kind: 'swap' },
      },
    ],
    [
      'a change to an unknown plan',
      {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'gold', at: '2027-01-14T00:00:00Z', kind: 'downgrade' },
      },
    ],
    ['a free extension that is not a day', { ...RENEWING, freeUntil: '2027-04-30T00:00:00Z' }],
    ['a period end that is not a date', { ...RENEWING, periodEnd: 12 }],
    [
      'an end of a complimentary plan to Pro',
      { state: 'changing', plan: 'pro', complimentary: { endsAt: '2027-02-15', endsTo: 'pro' } },
    ],
    [
      'an end of a complimentary plan with no day',
      { state: 'changing', plan: 'pro', complimentary: { endsTo: 'free' } },
    ],
  ])('refuses %s', (_label, value) => {
    expect(isAccount(value)).toBe(false)
  })
})

describe('planChangeOf', () => {
  const at = '2027-01-14T00:00:00Z'
  const seconds = Date.parse(at) / 1000

  it.each(['cancel', 'downgrade', 'comp-end'] as const)(
    'reads the scheduled %s as the plan and its instant',
    (kind) => {
      const account: Account = {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'free', at, kind },
      }
      // An operator's end is a UTC day, said as that day; Stripe's changes are moments.
      expect(planChangeOf(account, undefined)).toEqual({
        plan: 'free',
        at: seconds,
        ...(kind === 'comp-end' ? { utcDay: true } : {}),
      })
    },
  )

  it('reads no change from an account that is not changing, whatever the subscription says', () => {
    const billing = {
      status: 'active' as const,
      cancelAtPeriodEnd: true,
      pendingChange: { plan: 'free', at },
    }
    expect(planChangeOf(RENEWING, billing)).toBeUndefined()
  })

  it('falls back to the subscription’s pending change from an older backend', () => {
    const billing = {
      status: 'active' as const,
      cancelAtPeriodEnd: true,
      pendingChange: { plan: 'free', at },
    }
    expect(planChangeOf(undefined, billing)).toEqual({ plan: 'free', at: seconds })
    expect(planChangeOf(undefined, undefined)).toBeUndefined()
  })
})

describe('isComplimentary', () => {
  it('is a complimentary account, and one whose complimentary plan is ending', () => {
    expect(isComplimentary({ state: 'complimentary', plan: 'pro' })).toBe(true)
    expect(
      isComplimentary({
        state: 'changing',
        plan: 'pro',
        change: { plan: 'free', at: '2027-02-15T00:00:00Z', kind: 'comp-end' },
      }),
    ).toBe(true)
  })

  it('is not a paying, a cancelling or a free account, nor an older backend', () => {
    expect(isComplimentary(RENEWING)).toBe(false)
    expect(
      isComplimentary({
        state: 'changing',
        plan: 'pro',
        change: { plan: 'free', at: '2027-02-15T00:00:00Z', kind: 'cancel' },
      }),
    ).toBe(false)
    expect(isComplimentary({ state: 'free', plan: 'free' })).toBe(false)
    expect(isComplimentary(undefined)).toBe(false)
  })
})

describe('amountText', () => {
  it.each<[string, number, string, string]>([
    ['euros in English', 900, 'eur', '€9.00'],
    ['euros in German', 900, 'eur', '9,00 €'],
    ['yen, which has no minor unit', 900, 'jpy', '¥900'],
    ['dinars, which have three', 9500, 'kwd', 'KWD 9.500'],
  ])('writes %s', (label, amount, currency, expected) => {
    const locale = label.endsWith('German') ? 'de' : 'en'
    expect(amountText({ amount, currency }, locale)).toBe(expected)
  })
})

describe('utcDayText', () => {
  it('writes the UTC day the operator picked, in either language', () => {
    expect(utcDayText('2027-04-30', 'en')).toBe('Apr 30, 2027')
    expect(utcDayText('2027-04-30', 'de')).toBe('30.04.2027')
  })

  it('shows a value it cannot read as it is', () => {
    expect(utcDayText('someday', 'en')).toBe('someday')
  })
})
