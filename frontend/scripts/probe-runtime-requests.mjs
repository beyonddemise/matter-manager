#!/usr/bin/env node

/**
 * Serves the built site under its own Content-Security-Policy and fails on any request that
 * leaves the origin.
 *
 * `check-offline-assets.mjs` reads the built files; this one runs them. The two catch different
 * things, and #106 needed both:
 *
 * - A URL can be in the bundle and never fetched — Web Awesome ships Font Awesome's CDN template
 *   whether or not the icon library is overridden — so the static check has to allow those, and
 *   an allowlist entry is a promise rather than a proof. This is the proof.
 * - A request can be made by a URL that is not in the bundle as a literal, because it was built
 *   at run time or arrived through a stylesheet's `@import`. Nothing static sees that.
 *
 * It also applies the `_headers` policy, so the policy is tested rather than asserted. #47
 * measured it that way in the first place, and a policy that has drifted from what the
 * application needs is invisible until it reaches a user: locally everything is `file:` or
 * `localhost` and nothing enforces it.
 *
 * `--browser=webkit` runs it in WebKit, the engine of iOS Safari, where the application is used
 * in the field (#458). Chromium is the default.
 *
 * Usage:  node scripts/probe-runtime-requests.mjs [--browser=chromium|webkit] [--scan <dist directory>]
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from 'playwright'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const scanIndex = process.argv.indexOf('--scan')
const dist = scanIndex === -1 ? join(root, 'dist') : process.argv[scanIndex + 1]

const ENGINES = { chromium, webkit }
const engineName = (() => {
  const option = process.argv.find((a) => a.startsWith('--browser='))
  return option === undefined ? 'chromium' : option.slice('--browser='.length)
})()
if (!Object.hasOwn(ENGINES, engineName)) {
  console.error(
    `Unknown --browser=${engineName}: expected one of ${Object.keys(ENGINES).join(', ')}`,
  )
  process.exit(2)
}

if (!existsSync(join(dist, 'index.html'))) {
  console.error(`No built site in ${dist}. Run: npm --workspace @matter-manager/web run build`)
  process.exit(1)
}

/** The policy the deployment serves, read from the same file the deployment reads. */
const policy = (() => {
  const headers = readFileSync(join(root, 'public/_headers'), 'utf8')
  const line = headers.split('\n').find((l) => l.trim().startsWith('Content-Security-Policy:'))
  if (line === undefined) throw new Error('No Content-Security-Policy in public/_headers')
  return line.slice(line.indexOf(':') + 1).trim()
})()

const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}

/** The base64url of a JSON value, for a token's segments. */
const segment = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * The API, answered by this same server so the application gets past "Sign in once while
 * online" and opens a project, with no backend and no request leaving the origin. The answers
 * are the e2e suite's (`e2e/tests/fixtures.ts`): a free account signed in through the token
 * handoff, no server projects, and the API's 404 for everything else. The client reads a
 * token's expiry and identity, never its signature.
 */
function answerApi(path, response) {
  const account = { sub: 'google|probe', email: 'probe@example.org' }
  const json = (body, status = 200, type = 'application/json') => {
    response.writeHead(status, { 'content-type': type })
    response.end(JSON.stringify(body))
  }
  if (path === '/api/auth/methods')
    return json({ google: true, github: false, email: true, passkeys: false })
  if (path === '/api/auth/token') {
    const exp = Math.floor(Date.now() / 1000) + 86_400
    const token = `${segment({ alg: 'RS256', typ: 'JWT' })}.${segment({ ...account, exp })}.probe`
    return json({ accessToken: 'probe-access', refreshToken: token, expiresIn: 3600 })
  }
  if (path === '/api/profile')
    return json({ ...account, displayName: 'Probe', locale: 'en', plan: 'free', projectLimit: 1 })
  if (path === '/api/projects') return json([])
  if (path.startsWith('/db/')) return json({ error: 'not_found', reason: 'missing' }, 404)
  return json({ title: 'Not Found', status: 404 }, 404, 'application/problem+json')
}

const server = createServer((request, response) => {
  let path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
  if (path.startsWith('/api/') || path.startsWith('/db/')) return answerApi(path, response)
  if (path === '/') path = '/index.html'
  const file = join(dist, normalize(path))
  const send = (body, type) => {
    response.writeHead(200, { 'content-type': type, 'content-security-policy': policy })
    response.end(body)
  }
  try {
    send(readFileSync(file), TYPES[extname(file)] ?? 'application/octet-stream')
  } catch {
    // Single-page application: an unknown path is a route, not a missing file.
    send(readFileSync(join(dist, 'index.html')), 'text/html')
  }
})

await new Promise((resolve) => server.listen(0, resolve))
const origin = `http://localhost:${server.address().port}`

/**
 * A persistent context, not `browser.newPage()`. Playwright's plain page is an ephemeral
 * session, the kind a private window uses, and in WebKit an ephemeral session cannot store a
 * Blob in IndexedDB ("Error preparing Blob/File data to be stored in object store"). PouchDB
 * stores one when it opens a database, to detect Blob support, and the failed write leaves
 * WebKit's transaction neither completing nor aborting, so `mm-local` never opens and startup
 * waits on it for ever (#458). A Safari tab outside Private Browsing has a persistent store, so
 * this is the session the probe has to model. Both engines get one, so they run the same way.
 */
const profile = mkdtempSync(join(tmpdir(), 'probe-runtime-'))
const context = await ENGINES[engineName].launchPersistentContext(profile)
const page = context.pages()[0] ?? (await context.newPage())

const external = new Set()
const violations = []

page.on('request', (request) => {
  const url = request.url()
  // `data:` and `blob:` never leave the page; the policy allows both deliberately.
  if (url.startsWith('data:') || url.startsWith('blob:')) return

  // Parsed, not prefix-matched. `http://localhost:1234@example.test/icon.svg` begins with the
  // origin string and is a request to example.test - the `localhost:1234` is userinfo. A check
  // whose whole job is to notice a request going somewhere else should not be fooled by the
  // oldest trick for making a URL look like it goes somewhere it does not.
  let requested
  try {
    requested = new URL(url).origin
  } catch {
    // Not parseable, so not same-origin either. Reported rather than ignored.
    external.add(url)
    return
  }
  if (requested !== origin) external.add(url)
})
// A blocked request reports itself here and nowhere the application can see, which is exactly
// why a too-tight policy is worth catching before a user finds it.
page.on('console', (message) => {
  const text = message.text()
  if (text.includes('Content Security Policy')) violations.push(text)
})

for (const path of ['/', '/add', '/settings']) {
  await page.goto(origin + path, { waitUntil: 'networkidle' }).catch(() => {})
  await page.waitForTimeout(500)
}

/**
 * A fixture layout (#143, spec *CSP and probes*): imported through the Rooms page's dialog, as
 * a person would, then opened again from storage after a reload. The plan names another origin
 * in every way a drawing can (an image, a stylesheet import, a `url()` fill, a `<use>`), so the
 * layout view must render it having made **zero** cross-origin requests: the sanitiser removes
 * them, and the policy would block what it missed.
 */
const FIXTURE_PLAN = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 800 500">
  <style>
    @import url(https://probe.invalid/plan.css);
    .kitchen { fill: #fdf1d6 }
    .living { fill: #e3f0fb }
    .wall { fill: none; stroke: #2b2b2b; stroke-width: 8 }
    .label { font: 22px sans-serif; fill: #444 }
    .hostile { fill: url(https://probe.invalid/fill.svg#p) }
  </style>
  <g transform="translate(20 20)">
    <rect class="kitchen" width="300" height="460"/>
    <rect class="living" x="300" width="460" height="460"/>
    <path id="probe-wall" class="wall" d="M0 0 H760 V460 H0 Z M300 0 V180 M300 260 V460"/>
    <text class="label" x="30" y="40">Kitchen</text>
    <text class="label" x="330" y="40">Living room</text>
    <rect class="hostile" x="700" y="400" width="10" height="10"/>
    <image href="https://probe.invalid/photo.png" width="10" height="10"/>
    <use xlink:href="https://probe.invalid/sprite.svg#door"/>
  </g>
  <script>fetch('https://probe.invalid/script')</script>
</svg>`

/** Fails the probe with a reason, closing what it opened. */
const fail = async (reason) => {
  await context.close()
  rmSync(profile, { recursive: true, force: true })
  server.close()
  console.error(`The layout step failed: ${reason}`)
  process.exit(1)
}

/** Waits for the layout view to show the plan, and that the plan really drew. */
const planShown = async () => {
  await page.waitForSelector('[data-plan-state="shown"]', { timeout: 15_000 })
  const drawn = await page.evaluate(() => {
    const canvas = document.querySelector('layout-view mm-plan-canvas')
    const wall = canvas?.shadowRoot?.querySelector('#probe-wall')
    return wall instanceof SVGGraphicsElement && wall.getBBox().width > 0
  })
  if (!drawn) await fail('the layout view did not draw the fixture plan')
}

try {
  await page.goto(`${origin}/#/rooms`, { waitUntil: 'networkidle' })
  await page.locator('[data-add-plan-page]').click()
  await page.locator('[data-plan-file]').setInputFiles({
    name: 'probe-plan.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(FIXTURE_PLAN),
  })
  await page.waitForSelector('[data-plan-preview] mm-plan-canvas')
  await page.locator('[data-import-room] input').fill('Probe Floor')
  await page.locator('[data-save-plan]').click()
  await page.waitForURL(/#\/layouts\/[\w-]+$/, { timeout: 15_000 })
  await planShown()
  // Again from storage: a reload renders `plan.svg` as stored, sanitised once more.
  await page.reload({ waitUntil: 'networkidle' })
  await planShown()
  await page.waitForTimeout(500)
} catch (error) {
  await fail(error instanceof Error ? error.message : String(error))
}

await context.close()
rmSync(profile, { recursive: true, force: true })
server.close()

if (external.size > 0) {
  console.error(`The running application made ${external.size} request(s) to another origin:\n`)
  for (const url of [...external].sort()) console.error(`  ${url}`)
  console.error(
    '\nThis application is offline-first (ADR 0002): anything fetched at run time is ' +
      'missing exactly when it is needed most. Bundle it - see src/ui/fonts and ' +
      'src/ui/icons, and scripts/fetch-offline-assets.mjs.',
  )
  process.exit(1)
}

if (violations.length > 0) {
  console.error('The Content-Security-Policy in public/_headers blocked the application:\n')
  for (const violation of violations) console.error(`  ${violation}`)
  console.error(
    '\nThe policy is a floor, so it can be relaxed - but only for something observed to be needed.',
  )
  process.exit(1)
}

console.log(
  `runtime requests (${engineName}): ok (nothing left the origin, and the policy blocked nothing, a fixture layout included)`,
)
