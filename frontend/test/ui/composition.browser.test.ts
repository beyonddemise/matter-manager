import PouchDB from 'pouchdb-browser'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  API_BASE,
  beginSignIn,
  COUCH_BASE,
  catalog,
  drawingFetch,
  endSession,
  keyRecovery,
} from '../../src/ui/composition.js'
import { forgetTokens, pouchRefreshTokenStore, rememberAccessToken } from '../../src/ui/tokens.js'

/**
 * #120: seven modules were written, tested, and imported by nothing but their own tests. Every
 * one was correct; what was missing was the file that constructs them.
 *
 * These tests are about that file, so they exercise it rather than the modules underneath —
 * those have their own suites, and repeating them here would only mean two places to update.
 * What is checked is the wiring: the right paths. The token exchange itself is in
 * `request-tokens.browser.test.ts`.
 *
 * A browser test, because this module reaches `db/project-database.ts` and so PouchDB. That is
 * the right place for it: composition is where the impure things meet, which is exactly why
 * `session.ts` next door holds the policy and stays loadable in plain Node.
 */

beforeEach(() => {
  forgetTokens()
})

describe('where the back ends are', () => {
  it('addresses both by path, never by host', () => {
    // Production serves them from the application's own origin through Pages Functions;
    // development proxies the same two paths. A host here would be a value to get wrong, and
    // would put an origin into `connect-src` that is currently `'self'` and nothing else.
    expect(API_BASE).toBe('/api')
    expect(COUCH_BASE).toBe('/db')
  })
})

describe('starting the sign-in journey', () => {
  it('leaves the page, because the destination is not ours', async () => {
    // Google's consent screen, and a return trip that sets an httpOnly cookie. Neither can
    // happen inside a fetch.
    const go = vi.fn()
    beginSignIn(go)
    expect(go).toHaveBeenCalledWith('/api/auth/google')
  })
})

describe('signing out through the real path', () => {
  it('shows the server the refresh token and the bearer that sign-out discards locally', async () => {
    // `signOut` forgets both before it asks the server to revoke anything, so they have to be
    // captured first. Without that the request carries neither and revokes nothing. A real
    // PouchDB-backed store, on a database of its own so the sign-out's destruction of `mm-local`
    // does not interfere.
    const db = new PouchDB(`refresh-token-test-${crypto.randomUUID()}`)
    const store = pouchRefreshTokenStore(db)
    await store.write('r1')
    rememberAccessToken({ accessToken: 'access-1', expiresIn: 3600 })
    const requests: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      requests.push({ url, init })
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch

    expect(await endSession(false, fetchImpl, store)).toEqual([])

    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('/api/auth/signout')
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ refreshToken: 'r1' })
    expect(requests[0]?.init.headers).toMatchObject({ authorization: 'Bearer access-1' })
    expect(await store.read()).toBeUndefined()
    await db.destroy()
  })
})

/** #238: the add form and backfill both get their lookups from `catalog()`. */
describe('the catalogue lookup it hands out', () => {
  it('answers a test-vendor code without a request, needing no token', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const outcome = await catalog(fetchImpl).lookup('MT:Y.K9042C00KA0648G00')

    expect(outcome.kind).toBe('found')
    expect(outcome.kind === 'found' ? outcome.lookup.source : undefined).toBe('test-vendor')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

/** #304: the escrow recovery `main.ts` registers for projects that open locked. */
describe('the key recovery it hands out', () => {
  it('asks nothing while signed out, and nothing for a local-only project', async () => {
    const db = new PouchDB(`project_recovery_${crypto.randomUUID().slice(0, 8)}`)
    try {
      const fetchImpl = vi.fn<typeof fetch>()
      const recover = keyRecovery(fetchImpl)

      // No token held: not reachable, so not even the pull is attempted.
      expect(await recover('project_6ba7b810', db)).toBe(false)

      // Signed in, but a local-only database has no server copy and no escrow to ask.
      rememberAccessToken({ accessToken: 'access-1', expiresIn: 3600 })
      expect(await recover('project_local', db)).toBe(false)
      expect(await recover(`project_local_${crypto.randomUUID()}`, db)).toBe(false)

      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      await db.destroy()
    }
  })
})

/** #143: the on-demand drawing fetch a layout view hands the layout repository. */
describe('the drawing fetch it hands out', () => {
  it('asks nothing for a local-only project, which has no server copy', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchImpl)
    try {
      await drawingFetch('project_local')(['drawing:3b0c6f0e'])
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('gives up after its deadline when the server never answers', async () => {
    // A server that accepts the request and never responds would otherwise hold the layout view
    // on "Downloading the plan" for good.
    vi.stubGlobal('fetch', () => new Promise<Response>(() => {}))
    try {
      rememberAccessToken({ accessToken: 'access-1', expiresIn: 3600 })
      await expect(drawingFetch('project_6ba7b810', 50)(['drawing:3b0c6f0e'])).rejects.toThrow(
        'cancelled',
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('asks the project’s server copy, and rejects when it cannot be reached', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input))
      return new Response('{"error":"unreachable"}', { status: 503 })
    })
    try {
      rememberAccessToken({ accessToken: 'access-1', expiresIn: 3600 })
      // Which ids it asks for is `pullOnce`'s, pinned in `replication-selector.browser.test.ts`.
      // Unreachable: the layout view says the plan downloads the next time it is online.
      await expect(drawingFetch('project_6ba7b810')(['drawing:3b0c6f0e'])).rejects.toBeDefined()
      expect(urls.map((url) => new URL(url, window.location.href).pathname)).toContain(
        '/db/project_6ba7b810/',
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
