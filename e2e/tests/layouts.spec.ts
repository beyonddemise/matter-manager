import { expect, goOffline, openSignedIn, recordDevice, test } from './fixtures'

/**
 * Plans (#143, spec *Test plan*, E2E): importing one, placing a device on it by keyboard, and
 * opening it again offline.
 *
 * Export is the journey's last step (PR 8). What this proves already is the part no unit test
 * can: the shipped bundle imports a plan and saves a placement, and an installed application
 * draws both again with the network gone. That needs the drawing in IndexedDB **and** the
 * sanitiser's lazy chunk in the service worker's cache, since every render sanitises.
 */

const PLAN = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">
  <style>.room { stroke: none } .wall { fill: none; stroke: #333333; stroke-width: 4 }</style>
  <rect class="room" fill="#fdf1d6" width="160" height="200"/>
  <rect class="room" fill="#e3f0fb" x="160" width="240" height="200"/>
  <path id="e2e-wall" class="wall" d="M0 0 H400 V200 H0 Z M160 0 V80 M160 120 V200"/>
  <text x="12" y="24" font-family="sans-serif" font-size="14" fill="#444444">Kitchen</text>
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

test('a plan can be imported and drawn offline on a first visit, from the precache', async ({
  page,
  context,
}) => {
  // The sanitiser is reached with import() only. Nothing here loads it while online: the worker
  // must have precached its chunk from the shell's prefetch link, or no plan renders offline.
  await openSignedIn(page, '/#/rooms')
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await goOffline(context)
  await page.reload()

  await page.locator('[data-add-plan-page]').click()
  await page.locator('[data-plan-file]').setInputFiles({
    name: 'cellar.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(PLAN),
  })
  await expect(page.locator('[data-plan-preview] mm-plan-canvas')).toBeVisible()
  await page.locator('[data-import-room] input').fill('Cellar')
  await page.locator('[data-save-plan]').click()
  await expect(page.locator('[data-plan-state="shown"]')).toBeVisible()
})

test('a device placed by keyboard is still on the plan after a reload offline', async ({
  page,
  context,
}) => {
  await openSignedIn(page, '/#/devices')
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await recordDevice(page, 'Kitchen light', 'Ground Floor/Kitchen')

  await page.goto('/#/rooms')
  await page.locator('[data-add-plan-page]').click()
  await page.locator('[data-plan-file]').setInputFiles({
    name: 'ground-floor.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(PLAN),
  })
  await page.locator('[data-import-room] input').fill('Ground Floor')
  await page.locator('[data-import-title] input').fill('Ground floor plan')
  await page.locator('[data-save-plan]').click()

  // The import opens the plan in placing mode.
  await expect(page.locator('[data-placing-bar]')).toBeVisible()
  const place = page.getByRole('button', { name: /^Place ?: Kitchen light$/ })
  await place.focus()
  await page.keyboard.press('Enter')
  const marker = page.getByRole('button', { name: 'Kitchen light', exact: true })
  await expect(marker).toBeFocused()
  await expect(page.locator('[data-placing-status]')).toHaveText(
    'Kitchen light, 50% across, 50% down',
  )
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.press('Shift+ArrowUp')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-placing-status]')).toHaveText(
    'Kitchen light, 40% across, 40% down',
  )
  await page.locator('[data-save-placing]').click()
  await expect(page.locator('[data-place-devices]')).toBeVisible()

  await goOffline(context)
  await page.reload()

  await expect(page.locator('[data-plan-state="shown"]')).toBeVisible()
  const placed = page
    .getByRole('link', { name: 'Kitchen light' })
    .and(page.locator('[data-marker]'))
  await expect(placed).toBeVisible()
  await expect(placed).toHaveAttribute('style', /left: ?40%; ?top: ?40%/)
})
