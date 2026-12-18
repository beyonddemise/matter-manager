import type { BrowserContext } from '@playwright/test'
import { ACCOUNT, expect, json, test } from './fixtures'

/**
 * The account page per account state (#432): the Plan card leads with what the backend's
 * `account` says, and the header offers no Upgrade to a complimentary account.
 *
 * No backend runs here: `/profile` is answered per state on top of the suite's signed-in session
 * (`fixtures.ts`), on a deployment that sells Home and Pro. The days in these answers are UTC
 * days an operator picked, or instants at noon UTC, so the words are the same in the runner's zone.
 */

/** A noon-UTC instant: the same calendar day in every zone from UTC-11 to UTC+11. */
const NOON = '2027-01-14T12:00:00Z'

/** Answers `/profile` for an account on `plan` in `account`'s state, and sells Home and Pro. */
async function profileIn(
  context: BrowserContext,
  plan: string,
  account: Record<string, unknown>,
): Promise<void> {
  await context.route('**/api/billing', (route) => route.fulfill(json({ plans: ['home', 'pro'] })))
  await context.route('**/api/profile', (route) =>
    route.fulfill(
      json({ ...ACCOUNT, displayName: 'Ada', locale: 'en', plan, projectLimit: 3, account }),
    ),
  )
}

const states: ReadonlyArray<{
  readonly name: string
  readonly plan: string
  readonly account: Record<string, unknown>
  readonly headline: string
  readonly payment?: string
  readonly upgrade: boolean
}> = [
  {
    name: 'free',
    plan: 'free',
    account: { state: 'free', plan: 'free' },
    headline: 'Free plan',
    upgrade: true,
  },
  {
    name: 'renewing',
    plan: 'home',
    account: {
      state: 'renewing',
      plan: 'home',
      nextPayment: { amount: 900, currency: 'eur', at: NOON },
      periodEnd: NOON,
    },
    headline: 'Home',
    payment: 'Next payment €9.00 on Jan 14, 2027',
    upgrade: true,
  },
  {
    name: 'changing',
    plan: 'pro',
    account: {
      state: 'changing',
      plan: 'pro',
      change: { plan: 'home', at: NOON, kind: 'downgrade' },
      nextPayment: { amount: 900, currency: 'eur', at: NOON },
      periodEnd: NOON,
    },
    headline: 'Pro until Jan 14, 2027, then Home',
    payment: 'No further payment for Pro. From Jan 14, 2027: €9.00 per month.',
    upgrade: false,
  },
  {
    name: 'a free extension',
    plan: 'home',
    account: {
      state: 'renewing',
      plan: 'home',
      freeUntil: '2027-04-30',
      nextPayment: { amount: 900, currency: 'eur', at: '2027-04-30T00:00:00Z' },
    },
    headline: 'Home',
    payment: 'Free until Apr 30, 2027, then €9.00 per month',
    upgrade: true,
  },
  {
    name: 'complimentary',
    plan: 'pro',
    account: { state: 'complimentary', plan: 'pro' },
    headline: 'Pro · complimentary',
    upgrade: false,
  },
  {
    name: 'complimentary ending',
    plan: 'pro',
    account: {
      state: 'changing',
      plan: 'pro',
      change: { plan: 'free', at: '2027-02-15T00:00:00Z', kind: 'comp-end' },
      complimentary: { endsAt: '2027-02-15', endsTo: 'free' },
    },
    headline: 'Pro, complimentary until Feb 15, 2027, then Free',
    upgrade: false,
  },
]

for (const state of states) {
  test(`the account page leads with the ${state.name} state`, async ({ page, context }) => {
    await profileIn(context, state.plan, state.account)
    await page.goto('/#/account')

    const card = page.locator('account-view [data-account-state]')
    await expect(card.locator('[data-account-headline]')).toHaveText(state.headline)
    if (state.payment === undefined)
      await expect(card.locator('[data-account-payment]')).toHaveCount(0)
    else await expect(card.locator('[data-account-payment]')).toHaveText(state.payment)
    // A Pro account has nothing above it to buy, so only a lower plan says whether Upgrade shows.
    if (state.plan !== 'pro')
      await expect(page.locator('[data-upgrade]')).toHaveCount(state.upgrade ? 1 : 0)
  })
}

test('a complimentary Home account is offered no Upgrade, though Pro is for sale', async ({
  page,
  context,
}) => {
  await profileIn(context, 'home', { state: 'complimentary', plan: 'home' })
  await page.goto('/#/account')
  await expect(page.locator('account-view [data-account-headline]')).toHaveText(
    'Home · complimentary',
  )
  await expect(page.locator('[data-upgrade]')).toHaveCount(0)
  await expect(
    page.locator('account-view [data-subscribe], account-view [data-manage-billing]'),
  ).toHaveCount(0)
})

test('the projects page announces a complimentary plan’s end', async ({ page, context }) => {
  await profileIn(context, 'pro', {
    state: 'changing',
    plan: 'pro',
    change: { plan: 'free', at: '2027-02-15T12:00:00Z', kind: 'comp-end' },
    complimentary: { endsAt: '2027-02-15', endsTo: 'free' },
  })
  await page.goto('/')
  await expect(page.locator('projects-view [data-plan-change]')).toBeVisible()
})
