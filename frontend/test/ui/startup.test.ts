import { describe, expect, it } from 'vitest'
import {
  afterProbe,
  afterRefresh,
  CLOCK_SKEW_SECONDS,
  decodeRefreshClaims,
  initialStartup,
  knownUserOf,
  presentableTokenStore,
  type StartupFacts,
  tokenStateOf,
} from '../../src/ui/startup.js'

/** A JWT with the given payload. The signature is never checked on the client, so any will do. */
function jwt(payload: object): string {
  const encode = (value: object) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

const NOW = 1_800_000_000

describe('reading the refresh token', () => {
  it('reads the identity and expiry, names with non-ASCII letters included', () => {
    const token = jwt({ exp: NOW + 60, sub: 'google|1', email: 'jö@example.com', name: 'Jörg' })

    expect(decodeRefreshClaims(token)).toEqual({
      exp: NOW + 60,
      sub: 'google|1',
      email: 'jö@example.com',
      name: 'Jörg',
    })
  })

  it('gives nothing for a value that is not a JWT', () => {
    expect(decodeRefreshClaims('opaque')).toBeUndefined()
    expect(decodeRefreshClaims('a.%%%.c')).toBeUndefined()
    expect(decodeRefreshClaims(`a.${btoa('[1,2]')}.c`)).toBeUndefined()
  })

  it('ignores claims of the wrong type rather than trusting them', () => {
    expect(decodeRefreshClaims(jwt({ exp: 'soon', sub: 7, email: 'a@b.c' }))).toEqual({
      email: 'a@b.c',
    })
  })
})

describe('the token state', () => {
  it('is none without a token', () => {
    expect(tokenStateOf(undefined, NOW)).toBe('none')
  })

  it('is valid before exp, and within the skew margin after it', () => {
    // The margin leans towards valid: a clock running fast must not skip a refresh that would
    // have worked; a clock running slow only costs one refused call.
    expect(tokenStateOf(jwt({ exp: NOW + 1 }), NOW)).toBe('valid')
    expect(tokenStateOf(jwt({ exp: NOW - CLOCK_SKEW_SECONDS }), NOW)).toBe('valid')
  })

  it('is expired past exp and the margin', () => {
    expect(tokenStateOf(jwt({ exp: NOW - CLOCK_SKEW_SECONDS - 1 }), NOW)).toBe('expired')
  })

  it('counts a token that will not decode, or has no exp, as expired: someone signed in here', () => {
    expect(tokenStateOf('garbage', NOW)).toBe('expired')
    expect(tokenStateOf(jwt({ sub: 'google|1' }), NOW)).toBe('expired')
  })
})

describe('the known user', () => {
  it('comes from the token first', () => {
    expect(
      knownUserOf({
        token: jwt({ sub: 'google|1', email: 'token@example.com', name: 'T' }),
        profile: { sub: 'google|2', email: 'profile@example.com' },
        indexAccounts: ['google|3'],
      }),
    ).toEqual({ sub: 'google|1', email: 'token@example.com', name: 'T' })
  })

  it('falls back to the cached profile, then to an index entry', () => {
    expect(
      knownUserOf({ profile: { sub: 'google|2', email: 'p@example.com' }, indexAccounts: [] }),
    ).toEqual({ sub: 'google|2', email: 'p@example.com' })
    expect(knownUserOf({ indexAccounts: ['google|3'] })).toEqual({ sub: 'google|3' })
  })

  it('is known but anonymous when a token is stored and no identity is anywhere', () => {
    expect(knownUserOf({ token: 'garbage', indexAccounts: [] })).toEqual({})
  })

  it('is nobody without a token, a profile or an index account', () => {
    expect(knownUserOf({ indexAccounts: [] })).toBeUndefined()
  })
})

/** Facts for the decisions below. */
function facts(overrides: Partial<StartupFacts>): StartupFacts {
  return { token: 'none', user: undefined, legacyData: false, ...overrides }
}

const KNOWN = { sub: 'google|1' }

describe('the first decision, before any answer', () => {
  it('opens at once for a known user, whatever the token says', () => {
    for (const token of ['none', 'expired', 'valid'] as const) {
      expect(initialStartup(facts({ token, user: KNOWN }))).toEqual({
        kind: 'open',
        pending: false,
        prompt: false,
      })
    }
  })

  it('opens at once for legacy local data with nobody known', () => {
    expect(initialStartup(facts({ legacyData: true })).kind).toBe('open')
  })

  it('waits for the answer when nobody is known', () => {
    expect(initialStartup(facts({}))).toEqual({ kind: 'deciding' })
  })
})

describe('the decision from the methods probe (token none or expired)', () => {
  const methods = {
    kind: 'reachable',
    methods: { google: true, github: false, email: true, passkeys: false },
  } as const

  it('asks an unknown browser to sign in, or to sign in once while online', () => {
    expect(afterProbe(facts({}), methods)).toEqual({ kind: 'sign-in', busy: false })
    expect(afterProbe(facts({}), { kind: 'unreachable' })).toEqual({ kind: 'sign-in-once' })
  })

  it('sends a known user with an expired token to sign in online, and opens offline as pending', () => {
    const known = facts({ token: 'expired', user: KNOWN })
    expect(afterProbe(known, methods)).toEqual({ kind: 'sign-in', busy: false })
    expect(afterProbe(known, { kind: 'unreachable' })).toEqual({
      kind: 'open',
      pending: true,
      prompt: false,
    })
  })

  it('opens legacy data with a prompt online, and as pending offline', () => {
    const legacy = facts({ legacyData: true })
    expect(afterProbe(legacy, methods)).toEqual({ kind: 'open', pending: false, prompt: true })
    expect(afterProbe(legacy, { kind: 'unreachable' })).toEqual({
      kind: 'open',
      pending: true,
      prompt: false,
    })
  })

  it('opens ungated on a deployment with no sign-in method (404)', () => {
    for (const known of [facts({}), facts({ user: KNOWN }), facts({ legacyData: true })]) {
      expect(afterProbe(known, { kind: 'no-sign-in' })).toEqual({
        kind: 'open',
        pending: false,
        prompt: false,
      })
    }
  })

  it('treats a busy service as reachable: a prompt for the known, a retry for the unknown', () => {
    expect(afterProbe(facts({ user: KNOWN }), { kind: 'busy' })).toEqual({
      kind: 'open',
      pending: false,
      prompt: true,
    })
    expect(afterProbe(facts({}), { kind: 'busy' })).toEqual({ kind: 'sign-in', busy: true })
  })
})

describe('a sign-in service that refuses for good (a marked 4xx other than 404 and 429)', () => {
  it('opens a known browser with a notice, and gives an unknown one the reason without a retry', () => {
    const refused = { kind: 'unavailable', status: 403 } as const
    expect(afterProbe(facts({ user: KNOWN }), refused)).toEqual({
      kind: 'open',
      pending: false,
      prompt: false,
      unavailable: 403,
    })
    expect(afterProbe(facts({}), refused)).toEqual({
      kind: 'sign-in',
      busy: false,
      unavailable: 403,
    })
  })
})

describe('the decision from the refresh answer (token valid)', () => {
  it('opens signed in, opens offline without a pending notice, and asks to sign in when ended', () => {
    expect(afterRefresh({ kind: 'refreshed', expiresIn: 300 })).toEqual({
      kind: 'open',
      pending: false,
      prompt: false,
    })
    expect(afterRefresh({ kind: 'unreachable', tokenStored: true })).toEqual({
      kind: 'open',
      pending: false,
      prompt: false,
    })
    expect(afterRefresh({ kind: 'ended' })).toEqual({ kind: 'sign-in', busy: false })
    // The token went between reading it and presenting it (another tab signed out): the probe
    // decides, as for no token at all.
    expect(afterRefresh({ kind: 'signed-out' })).toBeUndefined()
  })
})

describe('the token the refresher may present', () => {
  const store = (token: string | undefined) => {
    const calls: string[] = []
    return {
      calls,
      store: {
        read: async () => token,
        write: async (value: string) => void calls.push(`write ${value}`),
        clear: async () => void calls.push('clear'),
      },
    }
  }

  it('presents a valid token', async () => {
    const valid = jwt({ exp: NOW + 600 })
    expect(await presentableTokenStore(store(valid).store, () => NOW).read()).toBe(valid)
  })

  it('withholds an expired one, so no doomed refresh is made and the identity is kept', async () => {
    const held = store(jwt({ exp: NOW - 3600 }))
    const presentable = presentableTokenStore(held.store, () => NOW)

    expect(await presentable.read()).toBeUndefined()
    await presentable.write('next')
    await presentable.clear()
    expect(held.calls).toEqual(['write next', 'clear'])
  })
})
