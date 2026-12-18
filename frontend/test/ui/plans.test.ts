import { describe, expect, it } from 'vitest'
import type { CachedPlanMatrix, LocalCache } from '../../src/data/index.js'
import {
  isPlanMatrix,
  isPublishedPlans,
  matrixOf,
  type PlanMatrix,
  type PlansApi,
  type PublishedPlans,
  plansApi,
  projectLimitsOf,
  resolvePlanMatrix,
} from '../../src/ui/plans.js'

/** The backend's own test fixture, pivoted: see `PlansResourceTest` in matter-manager-backend. */
const MATRIX: PlanMatrix = {
  free: { Projects: 1, Price: 'Free forever' },
  home: { Projects: 3, Price: 'Announced at launch' },
  pro: { Projects: 'Unlimited*', Price: 'Announced at launch' },
}

/** A `fetch` that answers every call with `response`, recording what it was asked. */
function answering(response: Response | Error) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    if (response instanceof Error) throw response
    return response
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/**
 * The slice of {@link LocalCache} the matrix uses, over a variable. Everything else throws, so
 * a resolver that starts reading projects or the profile fails by name.
 */
function fakeCache(initial?: CachedPlanMatrix, broken?: 'read' | 'write') {
  let stored = initial
  const writes: CachedPlanMatrix[] = []
  const unused = (): never => {
    throw new Error('the plan matrix tests use no other part of the cache')
  }
  const cache: LocalCache = {
    readProfile: unused,
    writeProfile: unused,
    clearProfile: unused,
    readProjects: unused,
    writeProjects: unused,
    setLocalState: unused,
    markAccessRemoved: unused,
    readLocalProjects: unused,
    addLocalProject: unused,
    updateLocalProject: unused,
    claimLocalProject: unused,
    removeLocalProject: unused,
    clear: unused,
    readEscrowKey: unused,
    writeEscrowKey: unused,
    readBillingOffer: unused,
    writeBillingOffer: unused,
    async readPlanMatrix() {
      if (broken === 'read') throw new Error('the cache is unreadable')
      return stored
    },
    async writePlanMatrix(cached) {
      if (broken === 'write') throw new Error('the cache refuses the write')
      writes.push(cached)
      stored = cached
    },
  }
  return { cache, writes }
}

describe('whether a body is a plan matrix', () => {
  it('accepts the published shape, numbers and display strings alike', () => {
    expect(isPlanMatrix(MATRIX)).toBe(true)
  })

  it.each([
    ['a proxy error page', '<html>'],
    ['null', null],
    ['an array', [MATRIX]],
    ['an empty matrix, which gives the dialog nothing to show', {}],
    ['a plan whose rows are not an object', { free: 'cheap' }],
    ['a plan holding an array', { free: ['Projects'] }],
    ['a value that is neither text nor a number', { free: { Projects: { max: 1 } } }],
    ['a number no cell can display', { free: { Projects: Number.NaN } }],
  ])('refuses %s', (_name, body) => {
    expect(isPlanMatrix(body)).toBe(false)
  })
})

/** The body since backend #101: the same columns, with the enforced limits beside them. */
const WITH_LIMITS: PublishedPlans = {
  ...MATRIX,
  limits: {
    free: { projects: 1, members: 0 },
    home: { projects: 3, members: 5 },
    pro: { projects: null, members: null },
  },
}

describe('the limits beside the plans (backend #101)', () => {
  it('accepts a body carrying them, which the column check alone would refuse', () => {
    // `limits.free` is an object, not a display value: read as a column, it fails the shape.
    expect(isPlanMatrix(WITH_LIMITS)).toBe(false)
    expect(isPublishedPlans(WITH_LIMITS)).toBe(true)
  })

  it('keeps them out of the comparison, so no "limits" column is drawn', () => {
    expect(matrixOf(WITH_LIMITS)).toEqual(MATRIX)
  })

  it("reads each plan's project limit from them, null as unlimited", () => {
    expect(projectLimitsOf(WITH_LIMITS)).toEqual({ free: 1, home: 3, pro: -1 })
  })

  it('reads none from a server that does not serve them yet', () => {
    expect(isPublishedPlans(MATRIX)).toBe(true)
    expect(projectLimitsOf(MATRIX)).toEqual({})
  })

  it('still refuses a body whose columns are wrong, whatever its limits say', () => {
    expect(isPublishedPlans({ free: 'cheap', limits: WITH_LIMITS.limits })).toBe(false)
    expect(isPublishedPlans({ limits: WITH_LIMITS.limits })).toBe(false)
  })

  it('keeps the comparison when the limits are malformed: they only cost the locked slots', () => {
    const body = { ...MATRIX, limits: 'soon' }

    expect(isPublishedPlans(body)).toBe(true)
    expect(projectLimitsOf(body)).toEqual({})
  })
})

describe('plansApi', () => {
  it('passes the limits on with the columns', async () => {
    const { fetchImpl } = answering(json(200, WITH_LIMITS))

    expect(await plansApi('/api', fetchImpl).read()).toEqual(WITH_LIMITS)
  })

  it('reads the matrix from GET /plans, without a token', async () => {
    const { calls, fetchImpl } = answering(json(200, MATRIX))

    expect(await plansApi('/api/', fetchImpl).read()).toEqual(MATRIX)
    expect(calls[0]?.url).toBe('/api/plans')
    // Public marketing copy, shown before anyone signs in: no authorization header.
    expect((calls[0]?.init?.headers ?? {}) as Record<string, string>).not.toHaveProperty(
      'authorization',
    )
  })

  it.each([
    ['a 404 while nothing is published', json(404, { title: 'No plan matrix' })],
    ['a 500', json(500, {})],
    ['a 200 that is not a matrix', json(200, { free: 'cheap' })],
    [
      'a 200 that is not JSON at all',
      new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    ],
    ['a network failure', new TypeError('fetch failed')],
  ])('answers undefined, without throwing, for %s', async (_name, response) => {
    const { fetchImpl } = answering(response)

    await expect(plansApi('/api', fetchImpl).read()).resolves.toBeUndefined()
  })
})

describe('resolving the matrix, cache first', () => {
  const api = (answer: PublishedPlans | undefined): PlansApi => ({ read: async () => answer })

  it('hands on the limits with the columns, from the cache and from the server', async () => {
    const { cache, writes } = fakeCache({ matrix: WITH_LIMITS, fetchedAt: 'then' })
    const corrected = { ...WITH_LIMITS, limits: { home: { projects: 5, members: 5 } } }
    const shown: Array<[PlanMatrix, unknown]> = []

    await resolvePlanMatrix(api(corrected), cache, (matrix, limits) => shown.push([matrix, limits]))

    expect(shown).toEqual([
      [MATRIX, { free: 1, home: 3, pro: -1 }],
      [MATRIX, { home: 5 }],
    ])
    // Cached as served, limits included, so an offline start has them too.
    expect(writes.map((write) => write.matrix)).toEqual([corrected])
  })

  it('shows the cached matrix first, then the correction, and its promise spans both', async () => {
    const { cache, writes } = fakeCache({ matrix: MATRIX, fetchedAt: '2026-10-11T00:00:00.000Z' })
    const changed = { ...MATRIX, pro: { Projects: 'Unlimited' } }
    const shown: PlanMatrix[] = []

    // Awaiting the one promise covers the fetch and the cache write too: the caller can hold it
    // to keep overlapping loads single-flight.
    await resolvePlanMatrix(api(changed), cache, (matrix) => shown.push(matrix))

    expect(shown).toEqual([MATRIX, changed])
    expect(writes.map((write) => write.matrix)).toEqual([changed])
  })

  it('does not call back again for an answer the cache already held', async () => {
    const { cache } = fakeCache({ matrix: MATRIX, fetchedAt: '2026-10-11T00:00:00.000Z' })
    const shown: PlanMatrix[] = []

    await resolvePlanMatrix(api(MATRIX), cache, (matrix) => shown.push(matrix))

    expect(shown).toEqual([MATRIX])
  })

  it('shows nothing on a device that never cached one until the fetch answers', async () => {
    const { cache, writes } = fakeCache()
    const shown: PlanMatrix[] = []

    await resolvePlanMatrix(
      api(MATRIX),
      cache,
      (matrix) => shown.push(matrix),
      () => '2026-10-12T09:00:00.000Z',
    )

    expect(shown).toEqual([MATRIX])
    expect(writes).toEqual([{ matrix: MATRIX, fetchedAt: '2026-10-12T09:00:00.000Z' }])
  })

  it('keeps the cached answer when the server has nothing', async () => {
    const { cache, writes } = fakeCache({ matrix: MATRIX, fetchedAt: '2026-10-11T00:00:00.000Z' })
    const shown: PlanMatrix[] = []

    await resolvePlanMatrix(api(undefined), cache, (matrix) => shown.push(matrix))

    expect(shown).toEqual([MATRIX])
    expect(writes).toEqual([])
  })

  it('treats a cached document another build wrote as nothing', async () => {
    // Guarded again on the way out: the document is whatever build wrote it last.
    const { cache } = fakeCache({ matrix: { free: 'cheap' }, fetchedAt: 'x' })
    const shown: PlanMatrix[] = []

    await resolvePlanMatrix(api(undefined), cache, (matrix) => shown.push(matrix))

    expect(shown).toEqual([])
  })

  it('survives an unreadable cache and still asks the server', async () => {
    const { cache } = fakeCache(undefined, 'read')
    const shown: PlanMatrix[] = []

    await resolvePlanMatrix(api(MATRIX), cache, (matrix) => shown.push(matrix))

    expect(shown).toEqual([MATRIX])
  })

  it('still calls back when the cache refuses the write', async () => {
    const { cache } = fakeCache(undefined, 'write')
    const shown: PlanMatrix[] = []

    await resolvePlanMatrix(api(MATRIX), cache, (matrix) => shown.push(matrix))

    expect(shown).toEqual([MATRIX])
  })
})
