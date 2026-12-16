import type { BrowserContext } from '@playwright/test'
import { expect, json, test } from './fixtures'

/**
 * Subscribing through Stripe (#263): the account page asks `/billing` what is for sale, Subscribe
 * starts a Checkout, and the browser leaves for the page the API answers — a top-level
 * navigation, which the built site's CSP must allow without naming Stripe. Then the return:
 * `#/account?checkout=success`, said once and taken off the URL.
 *
 * No backend runs here, so the API is answered by routes: the suite's signed-in free account
 * (`fixtures.ts`), plus an offer and a Checkout URL on a host that is itself routed, so the
 * journey never reaches the internet.
 */

const CHECKOUT = 'https://checkout.stripe.test/c/pay/cs_test_e2e'

/** Answers the API for a signed-in free account on a deployment that sells Home and Pro. */
async function signedInSelling(context: BrowserContext, checkouts: string[]): Promise<void> {
  // The suite's signed-in session (`fixtures.ts`) answers the rest of the API.
  await context.route('**/api/billing', (route) =>
    route.fulfill(json({ plans: ['member', 'pro'] })),
  )
  await context.route('**/api/billing/checkout', (route) => {
    checkouts.push(route.request().postData() ?? '')
    return route.fulfill(json({ url: CHECKOUT }))
  })
  await context.route('https://checkout.stripe.test/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Stripe Checkout</title><h1>Checkout</h1>',
    }),
  )
}

test('a free account subscribes to Pro through Stripe Checkout, and comes back', async ({
  page,
  context,
}) => {
  const checkouts: string[] = []
  await signedInSelling(context, checkouts)

  await page.goto('/#/account')
  // Upgrade leads here rather than to the waitlist once the deployment sells something.
  await expect(page.locator('[data-upgrade]')).toHaveAttribute('href', '#/account')
  const subscribe = page.locator('account-view [data-subscribe="pro"]')
  await expect(subscribe).toBeEnabled()
  await subscribe.click()

  await page.waitForURL(CHECKOUT)
  await expect(page.locator('h1')).toHaveText('Checkout')
  expect(checkouts.map((body) => JSON.parse(body))).toEqual([{ plan: 'pro' }])

  // Stripe sends the browser back to the backend's STRIPE_RETURN_URL with the query appended.
  await page.goto('/#/account?checkout=success')
  await expect(page.locator('account-view [data-checkout-return]')).toContainText('Thank you')
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#/account')
})
