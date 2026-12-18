import type { BrowserContext, Page, Route } from '@playwright/test'
import { test as base } from '@playwright/test'

/**
 * Whom the browser is signed in as when a test starts (ADR 0024: the app always knows its user).
 *
 * - `signed-in`: the default. A free account, through the real handoff path: the first
 *   `POST /auth/token` answers a token pair, and the application stores the refresh token in
 *   `mm-local` itself, exactly as after a Google return. No IndexedDB is poked from outside.
 * - `none`: a browser that has never signed in, on a deployment that serves sign-in. Startup
 *   shows the sign-in screen; the startup-state specs drive it from there.
 */
export type Session = 'signed-in' | 'none'

/** The account every signed-in test is: a free plan, one project. */
export const ACCOUNT = { sub: 'google|e2e', email: 'ada@example.org' } as const

/** A JSON answer. */
export const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

/** The API's own refusal: `problem+json` with its status repeated, the marker startup reads. */
export const problem = (status: number, title: string) => ({
  status,
  contentType: 'application/problem+json',
  body: JSON.stringify({ title, status }),
})

/** The base64url of a JSON value, for a JWT's segments. */
const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * A refresh token for {@link ACCOUNT}. The client reads its `exp` and identity, never its
 * signature (ADR 0024), so any signature will do.
 *
 * @param expired whether `exp` is a day in the past, which startup reads as an expired session
 */
export function refreshToken(expired = false): string {
  const now = Math.floor(Date.now() / 1000)
  const exp = expired ? now - 86_400 : now + 30 * 86_400
  return `${segment({ alg: 'RS256', typ: 'JWT' })}.${segment({ ...ACCOUNT, exp })}.e2e`
}

/** The methods a deployment with sign-in serves. */
const METHODS = { google: true, github: false, email: true, passkeys: false }

/** `POST /auth/token` signing the browser in, handing it `token` to store. */
export const signsIn = (token: string) => (route: Route) =>
  route.fulfill(json({ accessToken: 'e2e-access', refreshToken: token, expiresIn: 3600 }))

/** `POST /auth/token` refusing: no handoff and no usable token, or a session the server ended. */
export const refuses = (route: Route) => route.fulfill(problem(401, 'Not signed in'))

/**
 * Answers the API the way a deployment with sign-in does, with no backend running: the preview
 * server's proxy would otherwise answer every call with a connection error, logged as noise.
 * Everything not named answers the API's 404, which every client reads as "not here".
 *
 * Routed on the context, so every page and the service worker's fetches are covered. Later
 * routes win, so a test changes an answer by routing the same URL again. **Routes keep
 * answering after `context.setOffline(true)`**: a test that needs the API to be unreachable
 * goes offline with {@link goOffline}.
 */
export async function answerApi(context: BrowserContext, session: Session): Promise<void> {
  await context.route('**/api/**', (route) => route.fulfill(problem(404, 'Not Found')))
  await context.route('**/db/**', (route) =>
    route.fulfill(json({ error: 'not_found', reason: 'missing' }, 404)),
  )
  await context.route('**/api/auth/methods', (route) => route.fulfill(json(METHODS)))
  await context.route('**/api/profile', (route) =>
    route.fulfill(
      json({ ...ACCOUNT, displayName: 'Ada', locale: 'en', plan: 'free', projectLimit: 1 }),
    ),
  )
  await context.route('**/api/projects', (route) => route.fulfill(json([])))
  await context.route(
    '**/api/auth/token',
    session === 'signed-in' ? signsIn(refreshToken()) : refuses,
  )
}

/**
 * Takes the network away, the API included. `setOffline` alone stops real requests but not
 * routed ones, so the routed API would go on answering a browser that believes it is offline.
 */
export async function goOffline(context: BrowserContext): Promise<void> {
  await context.setOffline(true)
  for (const pattern of OFFLINE_PATTERNS) await context.route(pattern, disconnected)
}

/** The API and the CouchDB proxy, which {@link goOffline} takes away. */
const OFFLINE_PATTERNS = ['**/api/**', '**/db/**'] as const

/** What {@link goOffline} answers with; one function, so {@link reconnect} can lift exactly it. */
const disconnected = (route: Route) => route.abort('internetdisconnected')

/**
 * Brings the network back and lifts {@link goOffline}'s aborts, leaving every other route as the
 * test laid it — a server fake, a profile — where {@link goOnline} lays the suite's defaults
 * over them.
 */
export async function reconnect(context: BrowserContext): Promise<void> {
  await context.setOffline(false)
  for (const pattern of OFFLINE_PATTERNS) await context.unroute(pattern, disconnected)
}

/**
 * Opens `path` and waits until the seeded session is in: the header names the account. A test
 * that goes offline straight after `goto` would otherwise race the first sign-in, and a browser
 * that never finished signing in rightly asks to sign in once while online.
 */
export async function openSignedIn(page: Page, path = '/'): Promise<void> {
  await page.goto(path)
  await page.locator('[data-user-email]').waitFor()
}

/** Brings the network back, and the API with it: its routes are laid again over the aborts. */
export async function goOnline(context: BrowserContext, session: Session = 'signed-in') {
  await context.setOffline(false)
  await answerApi(context, session)
}

/** The suite's `test`: Playwright's, with the API answered and a session seeded (`session`). */
export const test = base.extend<{ session: Session }>({
  session: ['signed-in', { option: true }],
  context: async ({ context, session }, use) => {
    await answerApi(context, session)
    await use(context)
  },
})

export { expect } from '@playwright/test'

/** The verified reference device; see `frontend/test/domain/matter/payload.test.ts`. */
export const PAYLOAD = 'MT:Y.K9042C00KA0648G00'

/**
 * Records a device through the add form's four steps, the way a person does: each step's
 * fields, then Next, and Save on Review - and returns once the device list is showing.
 *
 * Step by step because only the active step's panel is visible, and Playwright fills only what
 * is visible - so filling ahead would wait out the test on a hidden control. Each control is a
 * Web Awesome component, so the fillable element is the `<input>` inside its shadow root
 * rather than the host, which is not an input and refuses `fill`; addressed through the
 * `data-field` attributes the views define, the same handle the browser tests use.
 */
export async function recordDevice(
  page: import('@playwright/test').Page,
  name: string,
  room: string,
): Promise<void> {
  await page.goto('/#/devices/new')
  const next = page.locator('form [data-next]')

  // Scan it
  await page.locator('[data-field="credential"] input').fill(PAYLOAD)
  await page.locator('[data-field="installed-at"] input').fill('2026-09-02')
  await next.click()
  // Place it. The combobox has two inputs - the one that is typed into and the one holding the
  // chosen value. The first is the visible one.
  await page.locator('[data-field="room"] input').first().fill(room)
  await next.click()
  // Name it
  await page.locator('[data-field="name"] input').fill(name)
  await next.click()
  // Review. Saving navigates to the list, and only a stored device does: waiting for it keeps
  // a caller's check off Review, which shows the same name, and a reload from landing mid-save.
  await page.locator('form [data-save]').click()
  await page.waitForURL(/#\/devices$/)
}
