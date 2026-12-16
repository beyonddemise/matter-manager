import { ACCOUNT, expect, json, openSignedIn, test } from './fixtures'

/**
 * The account's default project (#389, #390): a new Free or Home account finds "My SmartHome"
 * on the projects page, with nothing to name first; Pro starts empty, with "Add project".
 *
 * On the suite's signed-in session (`fixtures.ts`): the server knows the account and lists no
 * project for it, which is what makes the default due.
 */

/** `GET /profile` for the e2e account on `plan`. */
const profileOn = (plan: 'free' | 'home' | 'pro', projectLimit: number) =>
  json({ ...ACCOUNT, displayName: 'Ada', locale: 'en', plan, projectLimit })

test.describe('a new account', () => {
  test('on Free finds My SmartHome, with no naming step, and only one after a reload', async ({
    page,
  }) => {
    await openSignedIn(page)

    await expect(page.locator('[data-row] [data-name]')).toHaveText('My SmartHome')
    await expect(page.getByText('Name your project')).toHaveCount(0)

    // Made once per browser and account: the reload finds it, and makes no second one.
    await page.reload()
    await page.locator('[data-user-email]').waitFor()
    await expect(page.locator('[data-row] [data-name]')).toHaveText('My SmartHome')
    await expect(page.locator('[data-row]')).toHaveCount(1)
  })

  test('on Home finds My SmartHome too, kept here while the server cannot take it', async ({
    page,
    context,
  }) => {
    // This suite has no backend, so `POST /projects` answers 404: the synchronized creation
    // stops after its local half, and the project stays on this device (CreatedLocallyError).
    await context.route('**/api/profile', (route) => route.fulfill(profileOn('home', 3)))
    await openSignedIn(page)

    await expect(page.locator('[data-row] [data-name]')).toHaveText('My SmartHome')
    await expect(page.locator('[data-row]')).toHaveCount(1)
    await expect(page.getByText('Name your project')).toHaveCount(0)
  })

  test('on Pro starts empty, with nothing made for it', async ({ page, context }) => {
    await context.route('**/api/profile', (route) => route.fulfill(profileOn('pro', -1)))
    await openSignedIn(page)

    // The table layout's "Add project", enabled: the plan is heard and nothing was made.
    await expect(page.locator('[data-add-project]')).toBeEnabled()
    await expect(page.locator('[data-row]')).toHaveCount(0)
    await expect(page.getByText('My SmartHome')).toHaveCount(0)
  })
})
