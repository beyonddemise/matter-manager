import { expect, recordDevice, test } from './fixtures'

/**
 * The journey the application exists for: a code that cannot be scanned is typed, filed, and
 * found again.
 *
 * Through the built site, because what this is for is the part unit tests cannot reach — the
 * bundle that actually ships, a real IndexedDB, and the reload that proves the device is kept
 * rather than merely displayed.
 */

/*
 * No storage clean-up between tests, deliberately. Playwright gives each test its own browser
 * context, and a context has its own IndexedDB — so every journey starts on a browser holding
 * nothing without being told to.
 *
 * The first version deleted the databases in `beforeEach`, which was worse than unnecessary:
 * the page already held open handles, so `deleteDatabase` blocked, resolved anyway, and then
 * completed *after* the test had written its device. Two of three journeys failed for a
 * clean-up that was doing nothing except racing them.
 */

test('the first run names its project, opens it, and records a device in it', async ({ page }) => {
  // A brand-new device lands on the projects page with one project waiting for a name: the
  // catalogue every device has (ruling C-R7).
  await page.goto('/')
  await expect(page.getByText('Name your project')).toBeVisible()

  await page.locator('[data-name-project] [data-field="name"] input').fill('Musterstraße 12')
  await page.locator('[data-name-project] [data-save]').click()

  // Named, it is the project to continue with, and opening it goes to its devices.
  await page.locator('[data-open]').click()
  await expect(page).toHaveURL(/#\/devices$/)

  await recordDevice(page, 'Kitchen ceiling light', 'Ground Floor/Kitchen')
  await expect(page.getByRole('link', { name: 'Kitchen ceiling light', exact: true })).toBeVisible()

  // And it is in the project that was named: back on the projects page, that is the one shown.
  await page.goto('/')
  await expect(page.locator('[data-open]')).toContainText('Musterstraße 12')
})

test('a device that is recorded can be found again', async ({ page }) => {
  await recordDevice(page, 'Kitchen ceiling light', 'Ground Floor/Kitchen')

  await expect(page.getByRole('link', { name: 'Kitchen ceiling light', exact: true })).toBeVisible()
})

test('it is still there after a reload, which is the whole promise', async ({ page }) => {
  // The one thing every unit test in this repository takes on trust: that what was written
  // reaches storage the browser keeps. A device held only in memory would pass every test in
  // the frontend and fail here.
  await recordDevice(page, 'Hall sensor', 'Ground Floor/Hall')
  // Waited for before reloading. Saving navigates to the list, and reloading during the write
  // would test whether the reload beat the write rather than whether the device was kept.
  await expect(page.getByRole('link', { name: 'Hall sensor', exact: true })).toBeVisible()

  await page.reload()

  await expect(page.getByRole('link', { name: 'Hall sensor', exact: true })).toBeVisible()
})

test('the room typed on the form becomes a room', async ({ page }) => {
  await recordDevice(page, 'Porch light', 'Porch')
  await expect(page.getByRole('link', { name: 'Porch light', exact: true })).toBeVisible()

  await page.goto('/#/rooms')

  await expect(page.locator('[data-room-path]', { hasText: 'Porch' })).toBeVisible()
})
