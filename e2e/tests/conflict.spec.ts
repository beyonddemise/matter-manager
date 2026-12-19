import {
  constants,
  createHash,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
} from 'node:crypto'
import type { Browser, BrowserContext, Page } from '@playwright/test'
import { FakeCouch } from './fake-couch'
import {
  ACCOUNT,
  answerApi,
  expect,
  goOffline,
  json,
  openSignedIn,
  reconnect,
  recordDevice,
  test,
} from './fixtures'

/**
 * Two browsers, one device, no network (ADR 0010, #148): both edit the same device offline,
 * both reconnect, and both remarks survive on both — while the newer name wins on both.
 *
 * The journey ADR 0010 asks the suite for, and the one the e2e README listed as missing because
 * it needs two signed-in browsers. Two contexts are two browsers here: their own IndexedDB,
 * their own device key. They meet at one server — {@link FakeCouch}, which keeps both branches
 * of a conflict as CouchDB does and merges nothing, so whatever converges was merged by the
 * shipped bundle (`mergeDevice`).
 *
 * The account is a Home account on the suite's session (`fixtures.ts`). The first browser makes
 * the default project on the "server" and records the device; the second finds the project in
 * the server list, opens it locked (the project key is wrapped for the first browser only, ADR
 * 0022) and is let in by escrow, which this test plays: it holds the escrow private key and
 * re-wraps the key for the second browser's device key, as the backend does on `POST /escrow`.
 */

/**
 * The reference payload's manual pairing code (`fixtures.ts`), as `plan-downgrade.spec.ts`
 * anchors it: shown only once the project's key opens on this browser.
 */
const MANUAL_CODE = '749701123365521327687'

/** The project the "server" makes for the account. */
const DB_NAME = 'project_p-home'

/** The server's side of one account, shared by both browsers. */
interface Server {
  readonly couch: FakeCouch
  readonly projects: Record<string, unknown>[]
  /** Registered device keys: kid → SPKI (base64 DER). */
  readonly deviceKeys: Map<string, string>
  readonly escrow: { readonly kid: string; readonly publicKey: string; readonly privateKey: Buffer }
}

/** A kid as the application derives one: SHA-256 of the SPKI, lowercase hex. */
const kidOf = (spki: string) =>
  createHash('sha256').update(Buffer.from(spki, 'base64')).digest('hex')

/** RSA-OAEP with SHA-256, the one wrap algorithm the application speaks. */
const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' } as const

function newServer(): Server {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  })
  const publicKey = pair.publicKey.toString('base64')
  return {
    couch: new FakeCouch(),
    projects: [],
    deviceKeys: new Map(),
    escrow: { kid: kidOf(publicKey), publicKey, privateKey: pair.privateKey },
  }
}

/**
 * Answers the API for one browser of the account: a Home profile, the shared project list, the
 * device-key registry and escrow. Laid over the suite's answers (`answerApi`): later routes win.
 */
async function connect(context: BrowserContext, server: Server): Promise<void> {
  await answerApi(context, 'signed-in')
  await server.couch.install(context)
  await context.route('**/api/profile', (route) =>
    route.fulfill(
      json({ ...ACCOUNT, displayName: 'Ada', locale: 'en', plan: 'home', projectLimit: 3 }),
    ),
  )
  await context.route('**/api/escrowkey', (route) =>
    route.fulfill(
      json({ kid: server.escrow.kid, alg: 'RSA-OAEP-256', publicKey: server.escrow.publicKey }),
    ),
  )
  await context.route('**/api/profile/devicekeys', (route) => {
    const { publicKey } = route.request().postDataJSON() as { publicKey: string }
    server.deviceKeys.set(kidOf(publicKey), publicKey)
    return route.fulfill({ status: 204, body: '' })
  })
  // `POST /escrow`: unwrap `key:escrow` with the escrow private key, wrap it for the asking
  // device, and write `key:<kid>` into the project database, where the next pull finds it.
  await context.route('**/api/escrow', (route) => {
    const { deviceKeyId } = route.request().postDataJSON() as { deviceKeyId: string }
    const spki = server.deviceKeys.get(deviceKeyId)
    const escrowWrap = server.couch.documents(DB_NAME).get('key:escrow')?.doc
    if (spki === undefined || escrowWrap === undefined) {
      return route.fulfill(json({ title: 'Refused', status: 400 }, 400))
    }
    const dek = privateDecrypt(
      { key: server.escrow.privateKey, format: 'der', type: 'pkcs8', ...oaep },
      Buffer.from(String(escrowWrap.wrapped), 'base64'),
    )
    const wrapped = publicEncrypt(
      { key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki', ...oaep },
      dek,
    ).toString('base64')
    server.couch.create(DB_NAME, {
      _id: `key:${deviceKeyId}`,
      type: 'projectKey',
      kid: deviceKeyId,
      alg: 'RSA-OAEP-256',
      wrapped,
      createdAt: new Date().toISOString(),
    })
    return route.fulfill({ status: 204, body: '' })
  })
  await context.route('**/api/projects', (route) => {
    if (route.request().method() !== 'POST') return route.fulfill(json(server.projects))
    const { name } = route.request().postDataJSON() as { name: string }
    const project = {
      projectId: 'p-home',
      dbName: DB_NAME,
      name,
      role: 'owner',
      owner: { ownerType: 'user', ownerId: ACCOUNT.sub },
      archived: false,
    }
    server.projects.push(project)
    // The backend writes the project document at provisioning; escrow is asked with a copy of it.
    server.couch.create(DB_NAME, { _id: 'project', type: 'project', name, serverDb: DB_NAME })
    return route.fulfill(json(project, 201))
  })
}

/**
 * Opens the project from the projects page. The browser that made it has a synchronized copy;
 * the other finds it only on the server and downloads it first, as a person would from the
 * row's menu — which is what starts its replication.
 */
async function openProject(page: Page, download = false): Promise<void> {
  await openSignedIn(page, '/#/')
  const row = page.locator(`[data-row="${DB_NAME}"]`)
  if (download) {
    await expect(row.locator('[data-location]')).toContainText('On the server')
    await row.locator('[data-actions-trigger]').click()
    await row.locator('[data-action="download"]').click()
  }
  await expect(row.locator('[data-location]')).toContainText('Synchronized')
  await row.locator('[data-open]').click()
}

/** Adds a remark on the device page that is showing. */
async function addRemark(page: Page, text: string): Promise<void> {
  await page.locator('[data-remark-text] textarea').fill(text)
  await page.locator('[data-add-remark]').click()
  await expect(page.locator('[data-remark-body]').filter({ hasText: text })).toHaveCount(1)
}

/** Renames the device whose page is showing, through its edit form, and returns to its page. */
async function rename(page: Page, name: string): Promise<void> {
  await page.locator('[data-edit]').click()
  const field = page.locator('[data-field="name"] input')
  await expect(field).not.toHaveValue('')
  await field.fill(name)
  await page.locator('form wa-button[type="submit"]').click()
  await expect(page.locator('h1')).toContainText(name)
}

/**
 * The shared start of both journeys: the first browser makes the default project on the
 * "server" and records a device in it; the second finds the project in the server list, is let
 * in by escrow, and opens the same device. Both end on that device's page, unlocked.
 */
async function oneDeviceOnTwoBrowsers(browser: Browser, first: BrowserContext, a: Page) {
  const server = newServer()
  await connect(first, server)

  // The first browser: the default project, on the server, and a device in it.
  await openProject(a)
  await recordDevice(a, 'Kitchen light', 'Ground Floor/Kitchen')
  await expect
    .poll(() => [...server.couch.documents(DB_NAME).keys()].some((id) => id.startsWith('device:')))
    .toBe(true)
  await a.getByRole('link', { name: 'Kitchen light', exact: true }).click()
  const devicePath = new URL(a.url()).hash

  // The second browser: same account, the project from the server list, unlocked by escrow.
  const second = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  await connect(second, server)
  const b = await second.newPage()
  await openProject(b, true)
  // The device arrives by replication; its link appears in the list once it has.
  await b.getByRole('link', { name: 'Kitchen light', exact: true }).click()
  expect(new URL(b.url()).hash).toBe(devicePath)
  await expect(b.locator('h1')).toContainText('Kitchen light')
  // Unlocked, which escrow recovery makes so asynchronously after the first locked read: only
  // then does the pairing code show. Going offline before it would leave the second browser
  // locked, refusing every edit. (Edit is offered locked too, so it proves nothing.)
  await expect(b.locator('[data-manual-code]')).toHaveText(MANUAL_CODE)

  return { server, second, b }
}

/** Both browsers offline, each then served by its service worker. */
async function bothOffline(pairs: readonly (readonly [BrowserContext, Page])[]): Promise<void> {
  for (const [context, page] of pairs) {
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    await goOffline(context)
  }
}

test('two browsers edit one device offline: both remarks survive, the newer name wins', async ({
  browser,
  context: first,
  page: a,
}) => {
  test.setTimeout(120_000)
  const { server, second, b } = await oneDeviceOnTwoBrowsers(browser, first, a)

  // Both offline, served by their service workers; each edits the same device.
  await bothOffline([
    [first, a],
    [second, b],
  ])
  await addRemark(a, 'Replaced the batteries')
  await rename(a, 'Kitchen light (old name)')
  await addRemark(b, 'Behind the panel, needs the long screwdriver')
  // Later than the first browser's rename, so it is the newer write (ADR 0010: last write wins).
  await rename(b, 'Kitchen ceiling light')

  // Both reconnect. Replication carries each branch to the other browser, and the bundle merges.
  await reconnect(first)
  await reconnect(second)

  for (const page of [a, b]) {
    const remarks = page.locator('[data-remark-body]')
    await expect(remarks.filter({ hasText: 'Replaced the batteries' })).toHaveCount(1, {
      timeout: 30_000,
    })
    await expect(
      remarks.filter({ hasText: 'Behind the panel, needs the long screwdriver' }),
    ).toHaveCount(1, { timeout: 30_000 })
    await expect(page.locator('h1')).toContainText('Kitchen ceiling light', { timeout: 30_000 })
  }

  // And the server converged with them: one live revision, holding both remarks. Polled, as the
  // push above is: a browser shows the merge before it has pushed it, so until then the server's
  // winner is one of the two unmerged branches.
  const onServer = () => {
    const merged = [...server.couch.documents(DB_NAME).values()].find((stored) =>
      String(stored.doc._id).startsWith('device:'),
    )?.doc as { name?: string; remarks?: { text: string }[] } | undefined
    return { name: merged?.name, remarks: merged?.remarks?.map((remark) => remark.text).sort() }
  }
  await expect.poll(onServer, { timeout: 30_000 }).toEqual({
    name: 'Kitchen ceiling light',
    remarks: ['Behind the panel, needs the long screwdriver', 'Replaced the batteries'],
  })

  await second.close()
})

test('a conflict nobody opens is resolved in storage by the conflict watch (#457)', async ({
  browser,
  context: first,
  page: a,
}) => {
  test.setTimeout(120_000)
  const { server, second, b } = await oneDeviceOnTwoBrowsers(browser, first, a)
  const deviceId = `device:${new URL(a.url()).hash.split('/').at(-1)}`

  await bothOffline([
    [first, a],
    [second, b],
  ])
  await addRemark(a, 'Replaced the batteries')
  await addRemark(b, 'Behind the panel, needs the long screwdriver')

  // Away from the device, to a page that reads no device at all: from here on, a read cannot
  // be what merges the conflict. Only the watch on the open project can (ADR 0010).
  for (const page of [a, b]) {
    await page.evaluate(() => {
      location.hash = '#/settings'
    })
    await expect(page.locator('[data-remark-body]')).toHaveCount(0)
  }

  await reconnect(first)
  await reconnect(second)

  // The server keeps every branch it is sent and merges nothing (`FakeCouch`), so one live leaf
  // holding both remarks is a merge a browser made and pushed, and pruned the losing branch of.
  const onServer = () => {
    const merged = server.couch.documents(DB_NAME).get(deviceId)?.doc as
      | { remarks?: { text: string }[] }
      | undefined
    return {
      leaves: server.couch.liveLeaves(DB_NAME, deviceId),
      remarks: merged?.remarks?.map((remark) => remark.text).sort(),
    }
  }
  await expect.poll(onServer, { timeout: 30_000 }).toEqual({
    leaves: 1,
    remarks: ['Behind the panel, needs the long screwdriver', 'Replaced the batteries'],
  })

  await second.close()
})
