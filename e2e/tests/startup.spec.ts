import type { Page } from '@playwright/test'
import {
  ACCOUNT,
  expect,
  goOffline,
  json,
  openSignedIn,
  problem,
  recordDevice,
  refreshToken,
  refuses,
  signsIn,
  test,
} from './fixtures'

/**
 * Session-first startup (ADR 0024, #387) on the built site: the service worker, the stored
 * refresh token and real IndexedDB, which the browser tests cannot reach together. One test per
 * startup state.
 */

/** Waits until the service worker controls the page, so a reload offline still opens it. */
async function installed(page: Page): Promise<void> {
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
}

test.describe('a browser that has never signed in', () => {
  test.use({ session: 'none' })

  test('online, gets the sign-in screen and nothing else', async ({ page }) => {
    await page.goto('/')

    await expect(page.locator('[data-startup="sign-in"]')).toBeVisible()
    await expect(page.locator('[data-google-sign-in]')).toBeFocused()
    await expect(page.locator('wa-page')).toHaveCount(0)
  })

  test('offline, is asked to sign in once while online', async ({ page, context }) => {
    await page.goto('/')
    await expect(page.locator('[data-startup="sign-in"]')).toBeVisible()
    await installed(page)

    await goOffline(context)
    await page.reload()

    await expect(page.locator('[data-startup="sign-in-once"]')).toBeVisible()
    await expect(page.locator('wa-page')).toHaveCount(0)
  })

  test('with local data from signed-out use, opens it and prompts to sign in', async ({
    page,
    context,
  }) => {
    // The data is made the way it was before accounts: on a deployment without sign-in.
    await context.route('**/api/auth/methods', (route) => route.fulfill(problem(404, 'Not Found')))
    await recordDevice(page, 'Porch light', 'Porch')

    await context.route('**/api/auth/methods', (route) =>
      route.fulfill(json({ google: true, github: false, email: true, passkeys: false })),
    )
    await page.goto('/#/devices')
    await page.reload()

    await expect(page.locator('[data-sign-in-prompt]')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Porch light', exact: true })).toBeVisible()
  })
})

test.describe('a browser that knows its user', () => {
  test('offline with an expired session, opens on its data with "Sign-in pending"', async ({
    page,
    context,
  }) => {
    await context.route('**/api/auth/token', signsIn(refreshToken(true)))
    await recordDevice(page, 'Cellar meter', 'Cellar')
    await installed(page)

    await goOffline(context)
    await page.reload()

    await expect(page.locator('[data-sign-in-pending]')).toBeVisible()
    await expect(page.locator('[data-offline]')).toBeVisible()
    await expect(page.locator('[data-user-email]')).toHaveText(ACCOUNT.email)
    await expect(page.getByRole('link', { name: 'Cellar meter', exact: true })).toBeVisible()
  })

  test('offline with a valid session, opens as plain offline', async ({ page, context }) => {
    await recordDevice(page, 'Cellar meter', 'Cellar')
    await installed(page)

    await goOffline(context)
    await page.reload()

    await expect(page.getByRole('link', { name: 'Cellar meter', exact: true })).toBeVisible()
    await expect(page.locator('[data-offline]')).toBeVisible()
    await expect(page.locator('[data-sign-in-pending]')).toHaveCount(0)
  })

  test('online, a session the server ended (a backend restart) gets the sign-in screen, and the data survives', async ({
    page,
    context,
  }) => {
    await recordDevice(page, 'Hall sensor', 'Hall')

    await context.route('**/api/auth/token', refuses)
    await page.reload()
    await expect(page.locator('[data-startup="sign-in"]')).toBeVisible()

    // Signing in again (the handoff exchange answering) finds everything where it was.
    await context.route('**/api/auth/token', signsIn(refreshToken()))
    await page.goto('/#/devices')
    await page.reload()
    await expect(page.getByRole('link', { name: 'Hall sensor', exact: true })).toBeVisible()
  })
})

test.describe('a signed-in Free account', () => {
  test('sees the slots Home would add, locked, beside My SmartHome (#388, #389)', async ({
    page,
    context,
  }) => {
    // `GET /plans` as since backend #101: the columns, and each plan's enforced limits beside
    // them. Free keeps one project; Home would give three, so two slots show locked.
    await context.route('**/api/plans', (route) =>
      route.fulfill(
        json({
          free: { Projects: 1 },
          home: { Projects: 3 },
          pro: { Projects: 'Unlimited' },
          limits: {
            free: { projects: 1, members: 0 },
            home: { projects: 3, members: 5 },
            pro: { projects: null, members: null },
          },
        }),
      ),
    )
    await openSignedIn(page)
    // No naming step since #389: the account's default project is simply there.
    await expect(page.locator('[data-row] [data-name]')).toHaveText('My SmartHome')

    await expect(page.locator('[data-slot-locked]')).toHaveCount(2)
    // An action, not a disabled control: it can take focus and offers the upgrade.
    const unlock = page.locator('[data-unlock]').first()
    await expect(unlock).toBeEnabled()
    await unlock.click()
    await expect(page.locator('[data-upgrade-dialog]')).toHaveAttribute('open', '')
  })
})
