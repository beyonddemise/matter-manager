import { describe, expect, it } from 'vitest'
import {
  type AuthMethods,
  authMethodsApi,
  isAuthMethods,
  probeAuthMethods,
} from '../../src/ui/auth-methods.js'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const answering = (response: Response | Error) =>
  (async () => {
    if (response instanceof Error) throw response
    return response
  }) as unknown as typeof fetch

const ALL: AuthMethods = { google: true, github: true, email: true, passkeys: true }

describe('whether a body is an auth-methods answer', () => {
  it('accepts the contract shape', () => {
    expect(isAuthMethods(ALL)).toBe(true)
    expect(isAuthMethods({ google: true, github: false, email: false })).toBe(true)
  })

  it.each([
    ['a proxy error page', '<html>'],
    ['null', null],
    ['a missing flag', { google: true, github: true }],
    ['a flag that is not a boolean', { ...ALL, github: 'yes' }],
    ['a passkeys flag that is not a boolean', { ...ALL, passkeys: 'yes' }],
  ])('refuses %s', (_name, body) => {
    expect(isAuthMethods(body)).toBe(false)
  })

  it('accepts and keeps a passkeys flag', () => {
    expect(isAuthMethods({ ...ALL, passkeys: true })).toBe(true)
  })
})

describe('authMethodsApi', () => {
  it('reads GET /auth/methods, without a token', async () => {
    let asked: string | undefined
    const api = authMethodsApi('/api', ((url: string) => {
      asked = url
      return Promise.resolve(json(200, ALL))
    }) as unknown as typeof fetch)
    expect(await api.read()).toEqual(ALL)
    expect(asked).toBe('/api/auth/methods')
  })

  it('accepts an answer without the passkeys flag, reading it as false', async () => {
    const api = authMethodsApi(
      '/api',
      answering(json(200, { google: true, github: true, email: true })),
    )
    expect(await api.read()).toEqual({ google: true, github: true, email: true, passkeys: false })
  })

  it.each([
    ['a 404 from an older API', json(404, { title: 'Not Found' })],
    ['a 500', json(500, {})],
    ['a 200 that is not the shape', json(200, { methods: ['google'] })],
    ['a network failure', new TypeError('fetch failed')],
  ])('answers undefined, without throwing, for %s', async (_name, response) => {
    await expect(authMethodsApi('/api', answering(response)).read()).resolves.toBeUndefined()
  })
})

describe('probeAuthMethods: is the API there, for startup (ADR 0024)', () => {
  it('asks without the cache, so an offline browser cannot answer from it', async () => {
    let init: RequestInit | undefined
    const probe = await probeAuthMethods('/api', (async (_url: string, given: RequestInit) => {
      init = given
      return json(200, ALL)
    }) as unknown as typeof fetch)

    expect(probe).toEqual({ kind: 'reachable', methods: ALL })
    expect(init?.cache).toBe('no-store')
  })

  it('reads an older answer without passkeys as passkeys off', async () => {
    const probe = await probeAuthMethods(
      '/api',
      answering(json(200, { google: true, github: false, email: true })),
    )
    expect(probe).toEqual({
      kind: 'reachable',
      methods: { google: true, github: false, email: true, passkeys: false },
    })
  })

  it.each([
    ['a network error', new TypeError('Failed to fetch')],
    ['a 5xx', json(503, {})],
    ['a captive portal page', new Response('<html>Log in to the Wi-Fi</html>', { status: 200 })],
    ['JSON that is not the API’s', json(200, { welcome: true })],
  ])('calls %s unreachable', async (_name, answer) => {
    expect(await probeAuthMethods('/api', answering(answer))).toEqual({ kind: 'unreachable' })
  })

  /** A 4xx the way the API sends it: `problem+json`, its `status` repeated in the body. */
  const problem = (status: number) =>
    new Response(JSON.stringify({ title: 'Problem', status }), {
      status,
      headers: { 'content-type': 'application/problem+json' },
    })

  it('calls the API’s 404 a deployment with no sign-in method', async () => {
    expect(await probeAuthMethods('/api', answering(problem(404)))).toEqual({
      kind: 'no-sign-in',
    })
  })

  it('calls the limiter’s 429 busy, in either of its shapes', async () => {
    const limiter = json(429, { error: 'too many requests' })
    expect(await probeAuthMethods('/api', answering(limiter))).toEqual({ kind: 'busy' })
    expect(await probeAuthMethods('/api', answering(problem(429)))).toEqual({ kind: 'busy' })
  })

  it.each([400, 401, 403])('calls the API’s %i unavailable, with its status', async (status) => {
    expect(await probeAuthMethods('/api', answering(problem(status)))).toEqual({
      kind: 'unavailable',
      status,
    })
  })

  it.each([
    [
      'a 404 without the marker (a proxy’s page)',
      new Response('<html>404</html>', { status: 404 }),
    ],
    ['a 429 without the marker', json(429, { slow: 'down' })],
    [
      'a problem whose status does not match',
      new Response(JSON.stringify({ status: 404 }), {
        status: 403,
        headers: { 'content-type': 'application/problem+json' },
      }),
    ],
    ['a 403 in plain JSON', json(403, { status: 403 })],
  ])('calls %s unreachable: it is not the API answering', async (_name, answer) => {
    expect(await probeAuthMethods('/api', answering(answer))).toEqual({ kind: 'unreachable' })
  })

  it('gives up after the timeout and calls it unreachable', async () => {
    const hanging = (() => new Promise<Response>(() => {})) as unknown as typeof fetch
    expect(await probeAuthMethods('/api', hanging, 10)).toEqual({ kind: 'unreachable' })
  })
})
