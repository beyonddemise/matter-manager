import { expect, goOffline, openSignedIn, test } from './fixtures'

/**
 * Plans (#143, spec *Test plan*, E2E): importing one and opening it again offline.
 *
 * Placing and export are the journey's later steps (PRs 7 and 8). What this proves already is
 * the part no unit test can: the shipped bundle imports a plan, and an installed application
 * draws it again with the network gone. That needs the drawing in IndexedDB **and** the
 * sanitiser's lazy chunk in the service worker's cache, since every render sanitises.
 */

const PLAN = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">
  <rect id="e2e-wall" width="400" height="200" fill="#dddddd" stroke="#333333"/>
  <script>window.__planRan = true</script>
</svg>`

test('a plan imported here is drawn again offline', async ({ page, context }) => {
  await openSignedIn(page, '/#/rooms')
  // Controlling, not merely registered, so the lazy chunks fetched below land in its cache.
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

  await page.locator('[data-add-plan-page]').click()
  await page.locator('[data-plan-file]').setInputFiles({
    name: 'ground-floor.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(PLAN),
  })
  await expect(page.locator('[data-plan-removed]')).toHaveText('Removed: 1 script.')
  await page.locator('[data-import-room] input').fill('Ground Floor')
  await page.locator('[data-import-title] input').fill('Ground floor plan')
  await page.locator('[data-save-plan]').click()

  await expect(page).toHaveURL(/#\/layouts\/[\w-]+$/)
  await expect(page.locator('[data-plan-state="shown"]')).toBeVisible()
  await expect(page.getByRole('img', { name: 'Ground floor plan' })).toBeVisible()

  await goOffline(context)
  await page.reload()

  await expect(page.locator('[data-plan-state="shown"]')).toBeVisible()
  await expect(page.locator('layout-view mm-plan-canvas').locator('#e2e-wall')).toBeAttached()
  expect(await page.evaluate(() => (window as { __planRan?: boolean }).__planRan)).toBeUndefined()

  // And it is listed under its room, offline too: the head is an ordinary local document.
  await page.goto('/#/rooms')
  await expect(page.locator('[data-room-plan]')).toHaveText('Ground floor plan')
})
