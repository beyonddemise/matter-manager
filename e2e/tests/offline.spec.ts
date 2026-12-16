import { expect, goOffline, goOnline, openSignedIn, recordDevice, test } from './fixtures'

/**
 * Offline behaviour, which is what ADR 0002 makes this application for.
 *
 * Every unit test in the frontend runs against a database that is simply there. What none of
 * them can show is that the *shipped* application opens, records and keeps a device with the
 * network switched off — which is the promise, and which depends on the service worker, the
 * bundle and real storage all being right at once.
 */

test('a device can be recorded with no connectivity at all', async ({ page, context }) => {
  // The scenario the product exists for: somebody in a basement, in front of a device, with a
  // label they cannot scan and no signal.
  await openSignedIn(page)
  await goOffline(context)

  await recordDevice(page, 'Cellar meter', 'Cellar')

  await expect(page.getByRole('link', { name: 'Cellar meter', exact: true })).toBeVisible()
})

test('it is still there when connectivity comes back', async ({ page, context }) => {
  await openSignedIn(page)
  await goOffline(context)
  await recordDevice(page, 'Cellar meter', 'Cellar')
  await expect(page.getByRole('link', { name: 'Cellar meter', exact: true })).toBeVisible()

  await goOnline(context)
  await page.reload()

  // Nothing was waiting on a network round trip to be real. A device that appeared while
  // offline and vanished on reconnection would be the worst outcome this application has.
  await expect(page.getByRole('link', { name: 'Cellar meter', exact: true })).toBeVisible()
})

test('says it is offline, quietly', async ({ page, context }) => {
  // Unobtrusive on purpose: nothing here is blocked by being offline, so this explains a delay
  // in sharing rather than a loss of function. A banner would overstate it.
  await openSignedIn(page)
  await goOffline(context)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))

  await expect(page.locator('[data-offline]')).toBeVisible()
})

test('stops saying so once the network is back', async ({ page, context }) => {
  await openSignedIn(page)
  await goOffline(context)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(page.locator('[data-offline]')).toBeVisible()

  await goOnline(context)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))

  await expect(page.locator('[data-offline]')).toHaveCount(0)
})

test('opens every view from the service worker with the network gone', async ({
  page,
  context,
}) => {
  // #214 split the views into chunks of their own, loaded per route. Lazy must not mean absent:
  // the worker precaches each view chunk (it reads them from the modulepreload links the build
  // injects into index.html), so an installed application opens *every* section offline — not
  // just the one route the first visit happened to render. Reloading offline first makes the
  // claim honest: nothing below can be living off the online visit's module registry.
  await openSignedIn(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

  await goOffline(context)
  await page.reload()

  const views: readonly [string, string][] = [
    ['/#/', 'projects-view'],
    ['/#/devices', 'device-list-view'],
    ['/#/devices/new', 'add-device-view'],
    ['/#/rooms', 'rooms-view'],
    ['/#/settings', 'settings-view'],
    ['/#/account', 'account-view'],
  ]
  for (const [path, view] of views) {
    await page.goto(path)
    await expect(page.locator(view)).toBeVisible()
  }
})

test('opens from the service worker with the network gone', async ({ page, context }) => {
  // The strongest claim the suite makes, and the only place it can be made: the application
  // opens with no connectivity at all. That depends on the worker having precached the shell
  // on the first visit, which no unit test can observe.
  await openSignedIn(page)
  // Waiting for the worker to be *controlling*, not merely registered. A registration that has
  // not taken control yet serves nothing, so reloading at that moment would test the network.
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

  await goOffline(context)
  const reloaded = await page.reload()

  // Served by the worker, with no network to serve it. A 200 here with `context.setOffline`
  // in force is the entire claim.
  expect(reloaded?.status()).toBe(200)
  await expect(page.locator('app-shell')).toBeVisible()
})
