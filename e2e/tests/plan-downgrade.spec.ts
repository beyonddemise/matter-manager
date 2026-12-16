import { createHash, generateKeyPairSync } from 'node:crypto'
import type { BrowserContext } from '@playwright/test'
import { FakeCouch } from './fake-couch'
import { expect, PAYLOAD, recordDevice, test } from './fixtures'

/**
 * Home → Free, the data-loss case of the downgrade work (#398): every server project of a Free
 * owner is read-only and deleted about 120 days later, so the owner keeps one on this device —
 * and every one of its codes must still read, offline, from the copy that is left.
 *
 * The journey is the real one through the shipped bundle: a Home account creates a synchronized
 * project, records a device in it (its setup code encrypted, ADR 0022), and the copies reach the
 * "server" — a small CouchDB fake behind `/db/**` ({@link FakeCouch}). Then the plan becomes
 * Free and the project read-only, as the backend's grace lifecycle leaves it. The owner keeps it
 * on this device, the network goes, and the code is shown from the kept copy.
 *
 * The API is answered by routes, as in `billing.spec.ts`: a signed-in session, a profile whose
 * plan the test switches, the project list, and an escrow public key — a real RSA key, so
 * promoting can wrap the project's key for it exactly as it would for the server's.
 */

/**
 * The reference payload's manual pairing code (`fixtures.ts`): the long form, since the payload
 * carries vendor and product IDs. The verified anchor is `test/domain/matter/manual-code.test.ts`.
 */
const MANUAL_CODE = '749701123365521327687'

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

/** What the routed API currently says: the plan, and the projects it lists. */
interface Account {
  plan: 'home' | 'free'
  readonly projects: Record<string, unknown>[]
}

/** Answers the API for one signed-in account, whose plan and projects the test controls. */
async function signedIn(context: BrowserContext, account: Account): Promise<void> {
  const spki = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  }).publicKey.toString('base64')
  const escrow = {
    kid: createHash('sha256').update(Buffer.from(spki, 'base64')).digest('hex'),
    alg: 'RSA-OAEP-256',
    publicKey: spki,
  }

  // First registered, last matched: the specific routes below win over this one.
  await context.route('**/api/**', (route) =>
    route.fulfill(json({ title: 'Not Found', status: 404 }, 404)),
  )
  await context.route('**/api/auth/token', (route) =>
    route.fulfill(json({ accessToken: 'e2e-token', refreshToken: 'e2e-refresh', expiresIn: 3600 })),
  )
  await context.route('**/api/profile', (route) =>
    route.fulfill(
      json({
        sub: 'google|e2e',
        email: 'ada@example.org',
        displayName: 'Ada',
        locale: 'en',
        plan: account.plan,
        projectLimit: account.plan === 'home' ? 3 : 1,
      }),
    ),
  )
  await context.route('**/api/escrowkey', (route) => route.fulfill(json(escrow)))
  await context.route('**/api/profile/devicekeys', (route) =>
    route.fulfill({ status: 204, body: '' }),
  )
  await context.route('**/api/projects', (route) => {
    if (route.request().method() !== 'POST') return route.fulfill(json(account.projects))
    const { name } = route.request().postDataJSON() as { name: string }
    const project = {
      projectId: 'p-villa',
      dbName: 'project_p-villa',
      name,
      role: 'owner',
      owner: { ownerType: 'user', ownerId: 'google|e2e' },
      archived: false,
    }
    account.projects.push(project)
    return route.fulfill(json(project, 201))
  })
}

test('Home → Free: a kept project still reads every code, offline', async ({ page, context }) => {
  test.setTimeout(90_000)
  const couch = new FakeCouch()
  await couch.install(context)
  const account: Account = { plan: 'home', projects: [] }
  await signedIn(context, account)

  // A Home account creates a synchronized project and opens it, once the page knows the plan:
  // until the profile is read it is Free, which creates on this device (#403). The first run
  // names its catalogue first.
  await page.goto('/#/')
  await expect(page.locator('main')).toContainText('Projects your plan includes: 3.')
  await page.locator('[data-name-project] [data-field="name"] input').fill('Home')
  await page.locator('[data-name-project] [data-save]').click()
  const slot = page.locator('[data-slot-empty]').first()
  await slot.locator('[data-field="name"] input').fill('Villa Rosa')
  await slot.locator('[data-create]').click()
  const row = page.locator('[data-row="project_p-villa"]')
  await expect(row.locator('[data-location]')).toContainText('Synchronized')
  await row.locator('[data-open]').click()

  // A device is recorded in it, and its encrypted code reaches the server.
  await recordDevice(page, 'Kitchen light', 'Ground Floor/Kitchen')
  await expect
    .poll(() =>
      [...couch.documents('project_p-villa').keys()].some((id) => id.startsWith('device:')),
    )
    .toBe(true)
  const onServer = [...couch.documents('project_p-villa').values()].find((stored) =>
    String(stored.doc._id).startsWith('device:'),
  )
  // Ciphertext on the server, never the code itself.
  expect(JSON.stringify(onServer?.doc)).not.toContain(MANUAL_CODE)
  expect(JSON.stringify(onServer?.doc)).not.toContain(PAYLOAD)

  // The subscription ends: Free, and the grace makes the project read-only.
  account.plan = 'free'
  account.projects[0] = { ...account.projects[0], readOnly: true, graceUntil: 1_893_456_000 }
  await page.goto('/#/')
  await page.reload()
  await expect(page.locator('[data-grace]')).toContainText(
    'Projects on the server, read-only on your plan: 1.',
  )

  // Keep on this device, confirmed.
  const card = page.locator('[data-row="project_p-villa"]')
  await card.locator('[data-actions-trigger]').click()
  await card.locator('[data-action="keep"]').click()
  const dialog = page.locator('[data-confirm-dialog][open]')
  await expect(dialog).toContainText('It no longer synchronizes.')
  await dialog.locator('[data-confirm]').click()

  // The kept copy is a project on this device, editable; the server project is still listed.
  const kept = page.locator('[data-row^="project_local_"]')
  await expect(kept).toHaveCount(1)
  await expect(kept.locator('[data-name]')).toHaveText('Villa Rosa')
  await expect(page.locator('[data-row="project_p-villa"]')).toHaveCount(1)

  // Offline, from a reload: every code of the kept project reads.
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await context.setOffline(true)
  // The fakes stand down too, so the codes can only come from this device: routes added last
  // are matched first.
  await context.route('**/api/**', (route) => route.abort())
  await context.route('**/db/**', (route) => route.abort())
  await page.reload()
  await page.locator('[data-row^="project_local_"] [data-open]').click()
  await page.getByRole('link', { name: 'Kitchen light', exact: true }).click()
  await expect(page.locator('[data-manual-code]')).toHaveText(MANUAL_CODE)
})
