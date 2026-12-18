import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CachedProfile, LocalCache } from '../../src/data/index.js'
import {
  cachedAccount,
  cachedBilling,
  cachedLocale,
  cachedPlan,
  cachedProfileOf,
  cachedRequest,
  isProfile,
  type Locale,
  type Profile,
  profileApi,
  resolveProfileLocale,
} from '../../src/ui/profile.js'
import { forgetTokens, rememberAccessToken } from '../../src/ui/tokens.js'

const PROFILE: Profile = {
  sub: 'google|1234',
  email: 'ada@example.com',
  displayName: 'Ada',
  locale: 'de',
  plan: 'home',
  projectLimit: 5,
}

/**
 * The project half of `mm-local`, which nothing in this file touches.
 *
 * Throwing rather than returning something empty: these tests are about the profile, and a
 * silent `[]` here would let a future change start reading projects through this stub without
 * anybody noticing the test no longer covers what its name says.
 */
const noProjects = {
  readProjects: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  writeProjects: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  setLocalState: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  markAccessRemoved: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  readLocalProjects: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  addLocalProject: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  updateLocalProject: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  claimLocalProject: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  removeLocalProject: async (): Promise<never> => {
    throw new Error('the profile tests do not use the project cache')
  },
  readPlanMatrix: async (): Promise<never> => {
    throw new Error('the profile tests do not use the plan matrix')
  },
  writePlanMatrix: async (): Promise<never> => {
    throw new Error('the profile tests do not use the plan matrix')
  },
  readEscrowKey: async (): Promise<never> => {
    throw new Error('the profile tests do not use the escrow key')
  },
  writeEscrowKey: async (): Promise<never> => {
    throw new Error('the profile tests do not use the escrow key')
  },
  readBillingOffer: async (): Promise<never> => {
    throw new Error('the profile tests do not use the billing offer')
  },
  writeBillingOffer: async (): Promise<never> => {
    throw new Error('the profile tests do not use the billing offer')
  },
}

/** A cache backed by a variable, so a test can start it full, empty or broken. */
function fakeCache(initial?: CachedProfile, broken = false) {
  let stored = initial
  const writes: CachedProfile[] = []
  const cache: LocalCache = {
    ...noProjects,
    async readProfile() {
      if (broken) throw new Error('the cache is unreadable')
      return stored
    },
    async writeProfile(profile) {
      writes.push(profile)
      stored = profile
    },
    async clearProfile() {
      stored = undefined
    },
    async clear() {
      stored = undefined
    },
  }
  return { cache, writes, current: () => stored }
}

/** Lets a test wait for the background correction without knowing how long it takes. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('the cached locale', () => {
  it('is the one that was cached', () => {
    expect(cachedLocale({ sub: 'x', locale: 'de', fetchedAt: '2026-08-27T00:00:00.000Z' })).toBe(
      'de',
    )
  })

  it('is nothing when nothing is cached', () => {
    expect(cachedLocale(undefined)).toBeUndefined()
  })

  it('is nothing for a value this build cannot honour', () => {
    // A cache written by a build that had a language this one does not. Following the browser
    // is the honest fallback.
    expect(
      cachedLocale({ sub: 'x', locale: 'fr', fetchedAt: '2026-08-27T00:00:00.000Z' }),
    ).toBeUndefined()
  })
})

describe('the cached plan', () => {
  const at = '2026-08-27T00:00:00.000Z'

  it('is the one that was cached', () => {
    expect(cachedPlan({ sub: 'x', plan: 'pro', fetchedAt: at })).toBe('pro')
  })

  it('is free on a device that never signed in', () => {
    expect(cachedPlan(undefined)).toBe('free')
    expect(cachedPlan({ sub: 'x', fetchedAt: at })).toBe('free')
  })

  it('is free for a plan this build does not know', () => {
    expect(cachedPlan({ sub: 'x', plan: 'platinum', fetchedAt: at })).toBe('free')
  })
  it('reads a profile cached before the rename to home as Home, not Free (#384)', () => {
    expect(cachedPlan({ sub: 'x', plan: 'member', fetchedAt: at })).toBe('home')
  })
})

describe('resolving the locale to render with', () => {
  const api = (profile: Profile | undefined) => ({
    read: async () => profile,
    update: async () => PROFILE,
  })

  it('uses the cache immediately, without waiting for the server', async () => {
    // The whole reason the cache exists. A page that renders in English and switches to German
    // a second later is worse than one that waits, and far worse than one that was right.
    const { cache } = fakeCache({ sub: 'google|1234', locale: 'de', fetchedAt: 'x' })
    const slow = {
      read: () => new Promise<Profile>(() => {}),
      update: async () => PROFILE,
    }

    expect(await resolveProfileLocale(slow, cache, () => {})).toBe('de')
  })

  it('answers nothing on a first visit, which means follow the browser', async () => {
    const { cache } = fakeCache()

    expect(await resolveProfileLocale(api(undefined), cache, () => {})).toBeUndefined()
  })

  it('fills the cache from the server', async () => {
    const { cache, writes } = fakeCache()
    await resolveProfileLocale(api(PROFILE), cache, () => {})
    await settled()

    expect(writes[0]).toMatchObject({ sub: 'google|1234', locale: 'de', name: 'Ada' })
  })

  it('caches the plan and the limit the server reported', async () => {
    const { cache, writes } = fakeCache()
    await resolveProfileLocale(api({ ...PROFILE, plan: 'pro', projectLimit: -1 }), cache, () => {})
    await settled()

    expect(writes[0]).toMatchObject({ plan: 'pro', projectLimit: -1 })
  })

  it('says when the server’s profile is in the cache, so the email and plan can be re-read', async () => {
    const { cache, writes } = fakeCache()
    let writtenWhenTold = -1
    await resolveProfileLocale(
      api(PROFILE),
      cache,
      () => {},
      undefined,
      () => {
        writtenWhenTold = writes.length
      },
    )
    await settled()

    expect(writtenWhenTold).toBe(1)
  })

  it('says nothing when the server had no profile to give', async () => {
    const { cache } = fakeCache()
    let told = false
    await resolveProfileLocale(
      api(undefined),
      cache,
      () => {},
      undefined,
      () => {
        told = true
      },
    )
    await settled()

    expect(told).toBe(false)
  })

  it('reports a change the server knows about and the cache did not', async () => {
    // How a preference set on a phone reaches a laptop without a reload.
    const { cache } = fakeCache({ sub: 'google|1234', locale: 'en', fetchedAt: 'x' })
    const changes: Locale[] = []

    await resolveProfileLocale(api(PROFILE), cache, (locale) => changes.push(locale))
    await settled()

    expect(changes).toEqual(['de'])
  })

  it('says nothing when the server agrees with the cache', async () => {
    // A change event for a value that did not change would re-render the whole interface for
    // nothing, on every load.
    const { cache } = fakeCache({ sub: 'google|1234', locale: 'de', fetchedAt: 'x' })
    const changes: Locale[] = []

    await resolveProfileLocale(api(PROFILE), cache, (locale) => changes.push(locale))
    await settled()

    expect(changes).toEqual([])
  })

  it('does not store auto as a locale', async () => {
    // `auto` is the absence of a preference. Storing it would make "never chose" and "chose to
    // follow the browser" different states that behave identically.
    const { cache, writes } = fakeCache()
    await resolveProfileLocale(api({ ...PROFILE, locale: 'auto' }), cache, () => {})
    await settled()

    expect(writes[0]?.locale).toBeUndefined()
  })

  it('keeps the cached answer when the server cannot be reached', async () => {
    // The issue's second scenario. This is what "my locale is available offline" means.
    const { cache } = fakeCache({ sub: 'google|1234', locale: 'de', fetchedAt: 'x' })
    const offline = {
      read: async () => {
        throw new TypeError('Failed to fetch')
      },
      update: async () => PROFILE,
    }

    const locale = await resolveProfileLocale(offline, cache, () => {})
    await settled()

    expect(locale).toBe('de')
  })

  it('survives an unreadable cache', async () => {
    // Not a reason to be unusable: a first visit looks exactly like this anyway.
    const { cache } = fakeCache(undefined, true)

    expect(await resolveProfileLocale(api(PROFILE), cache, () => {})).toBeUndefined()
  })

  it('survives a cache that will not accept a write', async () => {
    const cache: LocalCache = {
      ...noProjects,
      readProfile: async () => undefined,
      writeProfile: async () => {
        throw new Error('quota')
      },
      clearProfile: async () => {},
      clear: async () => {},
    }
    const changes: Locale[] = []

    await resolveProfileLocale(api(PROFILE), cache, (locale) => changes.push(locale))
    await settled()

    // The session is still correct even though nothing was remembered for the next one.
    expect(changes).toEqual(['de'])
  })
})

describe('talking to the profile endpoint', () => {
  beforeEach(() => rememberAccessToken({ accessToken: 'tok', expiresIn: 3600 }))
  afterEach(() => forgetTokens())

  function recording(status: number, body: unknown) {
    const calls: Array<{
      url: string
      method: string
      credentials: string | undefined
      authorization: string | undefined
      body: string | undefined
    }> = []
    const impl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        credentials: init?.credentials,
        authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
        body: typeof init?.body === 'string' ? init.body : undefined,
      })
      return { ok: status < 400, status, json: async () => body } as Response
    }) as unknown as typeof fetch
    return { impl, calls }
  }

  it('sends the access token as a bearer, and no cookie', async () => {
    // The contract declares a bearer on `/profile`; the session cookie is no longer accepted
    // there, so sending it would be asking for a 401.
    rememberAccessToken({ accessToken: 'tok', expiresIn: 3600 })
    const { impl, calls } = recording(200, PROFILE)
    await profileApi('https://api.test', impl).read()
    await profileApi('https://api.test', impl).update({ locale: 'de' })

    expect(calls.map((call) => call.authorization)).toEqual(['Bearer tok', 'Bearer tok'])
    expect(calls.map((call) => call.credentials)).toEqual([undefined, undefined])
  })

  it('reads nothing, without a request, when no token is held', async () => {
    forgetTokens()
    const { impl, calls } = recording(200, PROFILE)

    expect(await profileApi('https://api.test', impl).read()).toBeUndefined()
    expect(calls).toEqual([])
  })

  it('reads a 401 as "not signed in" rather than as a failure', async () => {
    // An ordinary state. Most of this application works without an account.
    const { impl } = recording(401, {})

    expect(await profileApi('https://api.test', impl).read()).toBeUndefined()
  })

  it('reports anything else', async () => {
    const { impl } = recording(500, {})

    await expect(profileApi('https://api.test', impl).read()).rejects.toThrow(/500/)
  })

  it('sends the chosen locale', async () => {
    const { impl, calls } = recording(200, PROFILE)
    await profileApi('https://api.test', impl).update({ locale: 'de' })

    // PATCH, matching the route. A fire-and-forget save does not surface a 405, so a settings
    // page still sending PUT would look like it had saved and would have changed nothing.
    expect(calls[0]?.method).toBe('PATCH')
    expect(calls[0]?.body).toBe('{"locale":"de"}')
  })

  it('reports a refused save', async () => {
    const { impl } = recording(400, {})

    await expect(profileApi('https://api.test', impl).update({ locale: 'de' })).rejects.toThrow(
      /could not be saved/,
    )
  })

  it('tolerates a trailing slash on the base URL', async () => {
    const { impl, calls } = recording(200, PROFILE)
    await profileApi('https://api.test/', impl).read()

    expect(calls[0]?.url).toBe('https://api.test/profile')
  })
})

describe('the waitlist request in the cache', () => {
  const AT = '2026-10-09T08:00:00.000Z'
  const fetchedAt = '2026-10-09T09:00:00.000Z'

  it('caches the plan waited for and when, with everything else', () => {
    expect(
      cachedProfileOf({ ...PROFILE, planRequested: 'pro', requestedAt: AT }, fetchedAt),
    ).toEqual({
      sub: 'google|1234',
      locale: 'de',
      email: 'ada@example.com',
      name: 'Ada',
      plan: 'home',
      projectLimit: 5,
      planRequested: 'pro',
      requestedAt: AT,
      fetchedAt,
    })
  })

  it('caches no request for a profile that is not waiting, and no `auto` locale', () => {
    const cached = cachedProfileOf({ ...PROFILE, locale: 'auto' }, fetchedAt)

    expect(cached).not.toHaveProperty('planRequested')
    expect(cached).not.toHaveProperty('requestedAt')
    expect(cached).not.toHaveProperty('locale')
    expect(cached).not.toHaveProperty('planProjectLimit')
  })

  it('caches what the plan includes beside what the account may own', () => {
    const cached = cachedProfileOf({ ...PROFILE, projectLimit: 5, planProjectLimit: 3 }, AT)
    expect(cached).toMatchObject({ projectLimit: 5, planProjectLimit: 3 })
  })

  it('caches the member limit when the server sends it (#415), and nothing when it does not', () => {
    expect(cachedProfileOf({ ...PROFILE, memberLimit: 5 }, AT)).toMatchObject({ memberLimit: 5 })
    expect(cachedProfileOf(PROFILE, AT)).not.toHaveProperty('memberLimit')
  })

  it('caches what an older server calls `member` as the plan it is now, home (#384)', () => {
    const fromOlderServer: Profile = {
      ...PROFILE,
      plan: 'member',
      planRequested: 'member',
      requestedAt: AT,
    }
    expect(isProfile(fromOlderServer)).toBe(true)
    expect(cachedProfileOf(fromOlderServer, fetchedAt)).toMatchObject({
      plan: 'home',
      planRequested: 'home',
    })
  })

  it('reads a request cached before the rename as a request for home (#384)', () => {
    expect(
      cachedRequest({ sub: 'x', planRequested: 'member', requestedAt: AT, fetchedAt }),
    ).toEqual({ plan: 'home', at: AT })
  })

  it('reads the request back as a plan and a date', () => {
    expect(cachedRequest({ sub: 'x', planRequested: 'pro', requestedAt: AT, fetchedAt })).toEqual({
      plan: 'pro',
      at: AT,
    })
  })

  it.each([
    ['nothing cached', undefined],
    ['not waiting', { sub: 'x', fetchedAt }],
    [
      'a plan this build does not know',
      { sub: 'x', planRequested: 'gold', requestedAt: AT, fetchedAt },
    ],
    ['a request without a date', { sub: 'x', planRequested: 'pro', fetchedAt }],
    ['a date without a plan', { sub: 'x', requestedAt: AT, fetchedAt }],
    [
      'the free plan, which cannot be waited for',
      { sub: 'x', planRequested: 'free', requestedAt: AT, fetchedAt },
    ],
  ])('reads no request for %s', (_case, cached) => {
    expect(cachedRequest(cached)).toBeUndefined()
  })

  it('recognises a profile by its shape', () => {
    expect(isProfile(PROFILE)).toBe(true)
    expect(isProfile({ ...PROFILE, planRequested: 'pro', requestedAt: AT })).toBe(true)
    expect(isProfile({ ...PROFILE, plan: 'gold' })).toBe(false)
    expect(isProfile({ ...PROFILE, planRequested: 'gold', requestedAt: AT })).toBe(false)
    expect(isProfile({ ...PROFILE, planRequested: 'free', requestedAt: AT })).toBe(false)
    expect(isProfile({ ...PROFILE, planRequested: 'pro' })).toBe(false)
    expect(isProfile({ ...PROFILE, requestedAt: AT })).toBe(false)
    expect(isProfile({ ...PROFILE, planRequested: 'pro', requestedAt: 123 })).toBe(false)
    expect(isProfile({ ...PROFILE, sub: undefined })).toBe(false)
    // What the plan includes today (ADR 0020): optional, a number when present.
    expect(isProfile({ ...PROFILE, planProjectLimit: 3 })).toBe(true)
    expect(isProfile({ ...PROFILE, planProjectLimit: -1 })).toBe(true)
    expect(isProfile({ ...PROFILE, planProjectLimit: '3' })).toBe(false)
    // People besides the owner per project (#415): optional, a number when present.
    expect(isProfile({ ...PROFILE, memberLimit: -1 })).toBe(true)
    expect(isProfile({ ...PROFILE, memberLimit: '5' })).toBe(false)
    expect(isProfile('<html>')).toBe(false)
    expect(isProfile(null)).toBe(false)
  })

  it('caches the server’s request when the locale is resolved', async () => {
    const { cache, current } = fakeCache()
    const waiting = { ...PROFILE, planRequested: 'pro' as const, requestedAt: AT }

    await resolveProfileLocale(
      { read: async () => waiting, update: async () => waiting },
      cache,
      () => {},
    )
    await settled()

    expect(current()).toMatchObject({ planRequested: 'pro', requestedAt: AT })
  })
})

describe('the subscription in the profile and the cache (#263)', () => {
  const fetchedAt = '2026-11-24T09:00:00.000Z'
  const BILLING = {
    status: 'active',
    currentPeriodEnd: '2026-12-24T00:00:00Z',
    cancelAtPeriodEnd: false,
  } as const

  it('recognises a profile with or without a subscription, and refuses a malformed one', () => {
    expect(isProfile({ ...PROFILE, billing: BILLING })).toBe(true)
    expect(isProfile({ ...PROFILE, billing: { status: 'lapsed', cancelAtPeriodEnd: false } })).toBe(
      false,
    )
    expect(isProfile({ ...PROFILE, billing: 'active' })).toBe(false)
  })

  it('caches the subscription with the profile, and reads it back', () => {
    const cached = cachedProfileOf({ ...PROFILE, billing: BILLING }, fetchedAt)
    expect(cached.billing).toEqual(BILLING)
    expect(cachedBilling(cached)).toEqual(BILLING)
  })

  it('caches no subscription for an account without one', () => {
    expect(cachedProfileOf(PROFILE, fetchedAt)).not.toHaveProperty('billing')
  })

  it.each([
    ['nothing cached', undefined],
    ['no subscription', { sub: 'x', fetchedAt }],
    ['a shape another build wrote', { sub: 'x', billing: { status: 'gone' }, fetchedAt }],
  ])('reads no subscription for %s', (_case, cached) => {
    expect(cachedBilling(cached)).toBeUndefined()
  })
})

describe('the account state in the profile and the cache (#432)', () => {
  const fetchedAt = '2026-12-18T09:00:00.000Z'
  const ACCOUNT = {
    state: 'renewing',
    plan: 'home',
    nextPayment: { amount: 900, currency: 'eur', at: '2027-01-14T00:00:00Z' },
  } as const

  it('caches the account state with the profile, and reads it back', () => {
    const cached = cachedProfileOf({ ...PROFILE, account: ACCOUNT }, fetchedAt)
    expect(cached.account).toEqual(ACCOUNT)
    expect(cachedAccount(cached)).toEqual(ACCOUNT)
  })

  it('keeps the profile but not an account state it cannot read', () => {
    const odd = { ...PROFILE, account: { state: 'gifted', plan: 'pro' } }
    // Unlike a malformed subscription, an unreadable state costs nothing else: the page then
    // shows what it showed before the backend sent one.
    expect(isProfile(odd)).toBe(true)
    expect(cachedProfileOf(odd, fetchedAt)).not.toHaveProperty('account')
  })

  it('caches no account state from a backend that sends none', () => {
    expect(cachedProfileOf(PROFILE, fetchedAt)).not.toHaveProperty('account')
  })

  it.each([
    ['nothing cached', undefined],
    ['no account state', { sub: 'x', fetchedAt }],
    ['a shape another build wrote', { sub: 'x', account: { state: 'gone' }, fetchedAt }],
  ])('reads no account state for %s', (_case, cached) => {
    expect(cachedAccount(cached)).toBeUndefined()
  })
})
