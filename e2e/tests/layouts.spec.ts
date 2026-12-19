import { readFile } from 'node:fs/promises'
import type { Page } from '@playwright/test'
import { expect, goOffline, openSignedIn, PAYLOAD, recordDevice, test } from './fixtures'

/**
 * Plans (#143, spec *Test plan*, E2E): importing one, placing devices on it by keyboard, outlining
 * a room on it (#464), opening it again offline, and exporting it.
 *
 * What this proves is the part no unit test can: the shipped bundle imports a plan and saves a
 * placement, and an installed application draws both again with the network gone. That needs the
 * drawing in IndexedDB **and** the sanitiser's lazy chunk in the service worker's cache, since
 * every render sanitises. The export then hands over real files, read back from disk.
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

/** Chooses one of the plan's downloads from its ⋯ menu, and answers the file's name and text. */
async function download(page: Page, item: string): Promise<{ name: string; text: string }> {
  await page.getByRole('button', { name: 'Plan actions' }).click()
  const started = page.waitForEvent('download')
  await page.getByRole('menuitem', { name: item }).click()
  const file = await started
  return { name: file.suggestedFilename(), text: await readFile(await file.path(), 'utf8') }
}

test('devices placed by keyboard stay on the plan offline, and export with it', async ({
  page,
  context,
}) => {
  await openSignedIn(page, '/#/devices')
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await recordDevice(page, 'Kitchen light', 'Ground Floor/Kitchen')
  await recordDevice(page, 'Hall sensor', 'Ground Floor/Hall')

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
  await page.getByRole('button', { name: /^Place ?: Hall sensor$/ }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Hall sensor', exact: true })).toBeFocused()
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-placing-status]')).toHaveText(
    'Hall sensor, 60% across, 50% down',
  )
  await page.locator('[data-save-placing]').click()
  await expect(page.locator('[data-place-devices]')).toBeVisible()

  // Outline the kitchen (#464): its room from the picker, its shape from the numbered list, the
  // keyboard's way. The kitchen is the plan's first rect, shape 1.
  await page.locator('[data-outline-rooms]').click()
  await expect(page.locator('[data-outline-bar]')).toBeVisible()
  await page.locator('[data-outline-room-picker]').click()
  await page.getByRole('option', { name: 'Ground Floor/Kitchen' }).click()
  await page.getByRole('button', { name: 'Shape 1', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-placing-status]')).toHaveText(
    'Ground Floor/Kitchen is outlined by shape 1.',
  )
  await page.locator('[data-save-outlines]').click()
  await expect(page.locator('[data-outline-bar]')).toBeHidden()
  await expect(page.getByRole('link', { name: 'Devices in Ground Floor/Kitchen' })).toBeVisible()

  // A move inside the outline is announced with its room; Cancel keeps the saved position.
  await page.locator('[data-place-devices]').click()
  await page.getByRole('button', { name: /^Move ?: Kitchen light$/ }).focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowLeft')
  await expect(page.locator('[data-placing-status]')).toHaveText(
    'Kitchen light, 39% across, 40% down, in Kitchen',
  )
  await page.locator('[data-cancel-placing]').click()
  await expect(page.locator('[data-place-devices]')).toBeVisible()

  await goOffline(context)
  await page.reload()

  await expect(page.locator('[data-plan-state="shown"]')).toBeVisible()
  const placed = page
    .getByRole('link', { name: 'Kitchen light' })
    .and(page.locator('[data-marker]'))
  await expect(placed).toBeVisible()
  await expect(placed).toHaveAttribute('style', /left: ?40%; ?top: ?40%/)

  // Export, still offline: both files, each from the plan as sanitised again.
  const woven = await download(page, 'Download plan with devices')
  expect(woven.name).toMatch(/ – Ground floor plan\.svg$/)
  const links = [...woven.text.matchAll(/<a href="(#\/devices\/[\w-]+)"/g)].map((m) => m[1])
  expect(links).toHaveLength(2)
  expect(woven.text).toContain('<title>Kitchen light</title>')
  expect(woven.text).toContain('<title>Hall sensor</title>')
  expect(woven.text).toContain('id="e2e-wall"')
  // The outlined shape names its room, and only that shape (#464).
  expect(woven.text).toMatch(/<rect [^>]*data-mm-room="Ground Floor\/Kitchen"/)
  expect(woven.text.match(/<rect [^>]*data-mm-room=/g)).toHaveLength(1)
  // No setup code in any form: neither the QR payload nor an 11-digit manual code.
  expect(woven.text).not.toContain(PAYLOAD)
  expect(woven.text).not.toMatch(/\d{11}/)
  expect(woven.text).not.toMatch(/<script/i)

  const original = await download(page, 'Download original plan')
  expect(original.name).toMatch(/ – Ground floor plan \(original\)\.svg$/)
  expect(original.text).toContain('id="e2e-wall"')
  expect(original.text).not.toMatch(/#\/devices\/|<script/i)
})

test('a plan travels in the project export, and comes back with its import (#463)', async ({
  page,
}) => {
  await openSignedIn(page, '/#/rooms')
  await page.locator('[data-add-plan-page]').click()
  await page.locator('[data-plan-file]').setInputFiles({
    name: 'ground-floor.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(PLAN),
  })
  await page.locator('[data-import-room] input').fill('Ground Floor')
  await page.locator('[data-import-title] input').fill('Ground floor plan')
  await page.locator('[data-save-plan]').click()
  await expect(page.locator('[data-plan-state="shown"]')).toBeVisible()

  // Export the project from its row's menu, as a plain archive.
  await page.goto('/#/')
  const row = page.locator('[data-row]').first()
  await row.locator('[data-actions-trigger]').click()
  await row.locator('[data-action="export"]').click()
  const started = page.waitForEvent('download')
  await page.locator('[data-confirm-export]').click()
  const archive = await (await started).path()
  // The file names are readable even in a sealed zip; here they say the plan is in it.
  const bytes = await readFile(archive)
  expect(bytes.includes('/plan.svg')).toBe(true)
  expect(bytes.includes('woven.svg')).toBe(false)

  // Import it as a new project, which becomes the open one.
  await page.goto('/#/account')
  await page.locator('[data-import-file]').setInputFiles(archive)
  await expect(page.locator('[data-import-result]')).toContainText('(imported)')

  await page.goto('/#/rooms')
  await expect(page.locator('[data-room-plan]')).toHaveText('Ground floor plan')
  await page.locator('[data-room-plan]').click()
  await expect(page.locator('[data-plan-state="shown"]')).toBeVisible()
  await expect(page.locator('layout-view mm-plan-canvas').locator('#e2e-wall')).toBeAttached()
})
