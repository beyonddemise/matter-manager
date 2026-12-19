import type { BrowserContext, Page } from '@playwright/test'
import { ACCOUNT, expect, goOffline, json, openSignedIn, reconnect, test } from './fixtures'

/**
 * Plan changes (#433): one button per change on the account page. An upgrade, a change to a
 * lower plan and a cancellation each open a Stripe Customer Portal flow for exactly that change
 * (`POST /billing/change`); Keep takes a scheduled change back without leaving the app
 * (`POST /billing/undo`); "Payment method and invoices" opens the Portal home. One test per
 * scenario of the issue's acceptance criteria.
 *
 * No backend runs here: `/profile` is answered per state, and switched to the state the webhook
 * would leave once the flow is done; the Stripe pages are routed on a host of their own, so the
 * journey never reaches the internet. What Stripe itself shows (the prorated charge) is the
 * sandbox run's to check (backend #119), not this suite's.
 */

/** A noon-UTC instant: the same calendar day in every zone from UTC-11 to UTC+11. */
const NOON = '2027-01-14T12:00:00Z'
const DAY = 'Jan 14, 2027'
const FLOW = 'https://billing.stripe.test/p/session/flow_e2e'
const PORTAL = 'https://billing.stripe.test/p/session/home_e2e'

const ACTIVE = { status: 'active', currentPeriodEnd: NOON, cancelAtPeriodEnd: false }

const renewing = (plan: string, amount: number) => ({
  plan,
  billing: ACTIVE,
  account: {
    state: 'renewing',
    plan,
    nextPayment: { amount, currency: 'eur', at: NOON },
    periodEnd: NOON,
  },
})

const changing = (plan: string, to: string, kind: 'cancel' | 'downgrade') => ({
  plan,
  billing: { ...ACTIVE, cancelAtPeriodEnd: kind === 'cancel' },
  account: {
    state: 'changing',
    plan,
    change: { plan: to, at: NOON, kind },
    periodEnd: NOON,
    ...(kind === 'downgrade' ? { nextPayment: { amount: 900, currency: 'eur', at: NOON } } : {}),
  },
})

type Profile = ReturnType<typeof renewing> | ReturnType<typeof changing>

/** What the API was asked, in order. */
interface Calls {
  readonly changes: unknown[]
  undos: number
  portals: number
}

/**
 * Answers the account as `profile.current` says, sells Home and Pro, and records each billing
 * call. `after` is the profile the webhook leaves behind a confirmed flow or a Keep: the stub
 * switches to it on the call, so the return and the reread find it.
 */
async function account(context: BrowserContext, start: Profile, after?: Profile): Promise<Calls> {
  const calls: Calls = { changes: [], undos: 0, portals: 0 }
  let current = start
  await context.route('**/api/billing', (route) => route.fulfill(json({ plans: ['home', 'pro'] })))
  await context.route('**/api/profile', (route) =>
    route.fulfill(
      json({ ...ACCOUNT, displayName: 'Ada', locale: 'en', projectLimit: 3, ...current }),
    ),
  )
  await context.route('**/api/billing/change', (route) => {
    calls.changes.push(JSON.parse(route.request().postData() ?? 'null'))
    if (after !== undefined) current = after
    return route.fulfill(json({ url: FLOW }))
  })
  await context.route('**/api/billing/undo', (route) => {
    calls.undos += 1
    if (after !== undefined) current = after
    return route.fulfill({ status: 204 })
  })
  await context.route('**/api/billing/portal', (route) => {
    calls.portals += 1
    return route.fulfill(json({ url: PORTAL }))
  })
  await context.route('https://billing.stripe.test/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Stripe</title><h1>Stripe Customer Portal</h1>',
    }),
  )
  return calls
}

const card = (page: Page) => page.locator('account-view')
const headline = (page: Page) => card(page).locator('[data-account-headline]')
const action = (page: Page, name: string) =>
  card(page).locator('[data-billing] wa-button', { hasText: name })

/** Presses `name`, lands on the routed Stripe page, and comes back as Stripe sends the browser. */
async function confirmInStripe(page: Page, name: string, url = FLOW): Promise<void> {
  await action(page, name).click()
  await page.waitForURL(url)
  await expect(page.locator('h1')).toHaveText('Stripe Customer Portal')
  await page.goto('/#/account?change=success')
}

test('upgrade is immediate and prorated', async ({ page, context }) => {
  const calls = await account(context, renewing('home', 900), renewing('pro', 1900))
  await page.goto('/#/account')
  await expect(headline(page)).toHaveText('Home')

  await confirmInStripe(page, 'Upgrade to Pro')
  expect(calls.changes).toEqual([{ plan: 'pro' }])

  await expect(card(page).locator('[data-change-return]')).toContainText(
    'Your change is being applied',
  )
  await expect(headline(page)).toHaveText('Pro')
  await expect(card(page).locator('[data-account-payment]')).toHaveText(
    `Next payment €19.00 on ${DAY}`,
  )
  // Taken off the URL, so a reload does not say it again.
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#/account')
})

test('downgrade at period end', async ({ page, context }) => {
  const calls = await account(context, renewing('pro', 1900), changing('pro', 'home', 'downgrade'))
  await page.goto('/#/account')

  await confirmInStripe(page, 'Change to Home')
  expect(calls.changes).toEqual([{ plan: 'home' }])
  await expect(headline(page)).toHaveText(`Pro until ${DAY}, then Home`)
})

test('cancel at period end', async ({ page, context }) => {
  const calls = await account(context, renewing('home', 900), changing('home', 'free', 'cancel'))
  await page.goto('/#/account')
  await expect(action(page, 'Change to Free')).toHaveCount(0)

  await confirmInStripe(page, 'Cancel subscription')
  expect(calls.changes).toEqual([{ plan: 'free' }])
  await expect(headline(page)).toHaveText(`Home until ${DAY}, then Free`)
  await expect(action(page, 'Change to Free')).toHaveCount(0)
})

test('one-click undo', async ({ page, context }) => {
  const calls = await account(context, changing('pro', 'home', 'downgrade'), renewing('pro', 1900))
  await page.goto('/#/account')
  await expect(headline(page)).toHaveText(`Pro until ${DAY}, then Home`)

  await action(page, 'Keep Pro').click()
  await expect(headline(page)).toHaveText('Pro')
  expect(calls.undos).toBe(1)
  // Without leaving the app.
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#/account')
  await expect(page.locator('account-view p[role="status"]')).toHaveText(
    'Your plan stays Pro. The scheduled change was taken back.',
  )
})

test('no upgrade while a change is scheduled', async ({ page, context }) => {
  await account(context, changing('home', 'free', 'cancel'), renewing('home', 900))
  await page.goto('/#/account')
  await expect(action(page, 'Keep Home')).toBeVisible()
  await expect(action(page, 'Upgrade to Pro')).toHaveCount(0)

  await action(page, 'Keep Home').click()
  await expect(action(page, 'Upgrade to Pro')).toBeVisible()
})

test('payment method and invoices', async ({ page, context }) => {
  const calls = await account(context, renewing('home', 900))
  await page.goto('/#/account')
  await action(page, 'Payment method and invoices').click()
  await page.waitForURL(PORTAL)
  expect(calls.portals).toBe(1)
  expect(calls.changes).toEqual([])
})

test('offline', async ({ page, context }) => {
  await account(context, renewing('home', 900))
  await openSignedIn(page, '/#/account')
  await expect(action(page, 'Upgrade to Pro')).toBeEnabled()

  await goOffline(context)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))

  for (const name of ['Upgrade to Pro', 'Cancel subscription', 'Payment method and invoices'])
    await expect(action(page, name)).toHaveAttribute('disabled', '')
  await expect(card(page).locator('[data-billing-offline]')).toHaveText('Needs a connection')

  // And back: the routes laid above still answer once the aborts are lifted.
  await reconnect(context)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  for (const name of ['Upgrade to Pro', 'Cancel subscription', 'Payment method and invoices'])
    await expect(action(page, name)).not.toHaveAttribute('disabled', '')
  await expect(card(page).locator('[data-billing-offline]')).toHaveCount(0)
})
