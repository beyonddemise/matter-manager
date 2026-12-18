import { beforeEach, describe, expect, it } from 'vitest'
import { type LocalCache, localCache, type ServerProject } from '../../src/data/index.js'
import { fetchProjectList, readProjectFacts } from '../../src/ui/project-inputs.js'
import type { Project } from '../../src/ui/projects.js'
import { memoryDatabase } from '../data/support/memory-database.js'

/**
 * What the shell hands the projects page: the index, the server list (fresh, or the last one
 * heard), and the cached plan. Ruling C-R5: a list that cannot be fetched is replaced by the
 * last one heard, flagged stale, so an offline page still knows counts, roles and archives.
 */

const FETCHED = '2026-10-03T08:00:00.000Z'

const project = (over: Partial<Project> = {}): Project => ({
  projectId: 'p1',
  dbName: 'project_p1',
  name: 'Musterstraße 12',
  client: 'Acme',
  role: 'owner',
  owner: { ownerType: 'user', ownerId: 'u1' },
  archived: false,
  ...over,
})

const entry = {
  dbName: 'project_local_a',
  name: 'Alpha',
  createdAt: '2026-10-01T00:00:00.000Z',
}

let cache: LocalCache

beforeEach(() => {
  cache = localCache(memoryDatabase())
})

describe('a local index that cannot be read', () => {
  it('reads as empty for the page, and says it was unreadable', async () => {
    const broken: LocalCache = {
      ...cache,
      readLocalProjects: async () => {
        throw new Error('storage refused the read')
      },
    }

    const facts = await readProjectFacts(broken, [], true)

    expect(facts.local).toEqual([])
    expect(facts.localUnreadable).toBe(true)
  })

  it('says nothing of the kind when it was read', async () => {
    expect((await readProjectFacts(cache, [], true)).localUnreadable).toBeUndefined()
  })
})

describe('whose local projects are listed', () => {
  const stamped = (dbName: string, name: string, account?: string) => ({
    dbName,
    name,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...(account === undefined ? {} : { account }),
  })

  beforeEach(async () => {
    await cache.addLocalProject(stamped('project_local_a', 'Mine', 'google|1'))
    await cache.addLocalProject(stamped('project_local_b', 'Theirs', 'github|2'))
    await cache.addLocalProject(stamped('project_local_c', 'Device'))
  })

  it('hides another account’s entries from the signed-in account', async () => {
    await cache.writeProfile({ sub: 'google|1', plan: 'free', fetchedAt: FETCHED })

    const facts = await readProjectFacts(cache, undefined, true)

    expect(facts.local.map((entry) => entry.name)).toEqual(['Mine', 'Device'])
    expect(facts.accountPending).toBe(false)
  })

  it('shows only the device’s entries while signed in and the account is not yet known', async () => {
    // A fresh sign-in forgets the profile, so the next person cannot be shown as the last one;
    // until theirs arrives, every account's entries are somebody else's.
    const facts = await readProjectFacts(cache, undefined, true)

    expect(facts.local.map((entry) => entry.name)).toEqual(['Device'])
    expect(facts.accountPending).toBe(true)
  })

  it('says when the catalogue is hidden, so nothing falls back to it by name (#391)', async () => {
    await cache.addLocalProject(stamped('project_local', 'Their catalogue', 'github|2'))
    await cache.writeProfile({ sub: 'google|1', plan: 'free', fetchedAt: FETCHED })

    const facts = await readProjectFacts(cache, undefined, true)

    expect(facts.local.map((entry) => entry.dbName)).not.toContain('project_local')
    expect(facts.catalogueHidden).toBe(true)
  })

  it('does not call the catalogue hidden when it is this account’s (#391)', async () => {
    await cache.addLocalProject(stamped('project_local', 'My catalogue', 'google|1'))
    await cache.writeProfile({ sub: 'google|1', plan: 'free', fetchedAt: FETCHED })

    expect((await readProjectFacts(cache, undefined, true)).catalogueHidden).toBeUndefined()
  })

  it('calls a stamped catalogue hidden signed out, so it is not the fallback (#391)', async () => {
    await cache.addLocalProject(stamped('project_local', 'Their catalogue', 'github|2'))

    const facts = await readProjectFacts(cache, undefined, false)

    expect(facts.local.map((entry) => entry.dbName)).not.toContain('project_local')
    expect(facts.catalogueHidden).toBe(true)
  })

  it('does not call an unstamped catalogue hidden signed out (#391)', async () => {
    await cache.addLocalProject(stamped('project_local', 'Device catalogue'))

    expect((await readProjectFacts(cache, undefined, false)).catalogueHidden).toBeUndefined()
  })

  it('treats an unknown session as pending, not signed out (#391)', async () => {
    // The token could not be read. Pending keeps the stored choice: a passing failure must not
    // cost the open project for good.
    await cache.writeProfile({ sub: 'google|1', plan: 'free', fetchedAt: FETCHED })

    const facts = await readProjectFacts(cache, undefined, undefined)

    expect(facts.local.map((entry) => entry.name)).toEqual(['Device'])
    expect(facts.accountPending).toBe(true)
  })

  it('shows only the device’s entries signed out: a stamped one waits for its account (#391)', async () => {
    const facts = await readProjectFacts(cache, undefined, false)

    expect(facts.local.map((entry) => entry.name)).toEqual(['Device'])
  })

  it('hides stamped entries signed out even with a profile still cached (#391)', async () => {
    // A profile a half-failed sign-out left behind names nobody who is still here.
    await cache.writeProfile({ sub: 'google|1', plan: 'free', fetchedAt: FETCHED })

    const facts = await readProjectFacts(cache, undefined, false)

    expect(facts.local.map((entry) => entry.name)).toEqual(['Device'])
  })
})

describe('the server list', () => {
  it('is returned and remembered when it can be fetched', async () => {
    const listed = [project(), project({ projectId: 'p2', dbName: 'project_p2', archived: true })]

    const fresh = await fetchProjectList(
      async () => listed,
      cache,
      () => FETCHED,
    )

    expect(fresh).toEqual(listed)
    // Remembered with what an offline page needs: the archive and the client.
    const facts = await readProjectFacts(cache, undefined, false)
    expect(facts.server).toEqual([
      {
        projectId: 'p1',
        dbName: 'project_p1',
        name: 'Musterstraße 12',
        client: 'Acme',
        role: 'owner',
        archived: false,
        readOnly: false,
        autoArchived: false,
      },
      {
        projectId: 'p2',
        dbName: 'project_p2',
        name: 'Musterstraße 12',
        client: 'Acme',
        role: 'owner',
        archived: true,
        readOnly: false,
        autoArchived: false,
      },
    ])
  })

  it('is undefined when the request fails, and the remembered one survives', async () => {
    await fetchProjectList(
      async () => [project()],
      cache,
      () => FETCHED,
    )

    const fresh = await fetchProjectList(
      async () => {
        throw new TypeError('Failed to fetch')
      },
      cache,
      () => FETCHED,
    )

    expect(fresh).toBeUndefined()
    expect((await readProjectFacts(cache, undefined, false)).server).toHaveLength(1)
  })

  it('forgets a client the server has cleared', async () => {
    await fetchProjectList(
      async () => [project()],
      cache,
      () => FETCHED,
    )
    const { client: _cleared, ...withoutClient } = project()
    await fetchProjectList(
      async () => [withoutClient],
      cache,
      () => FETCHED,
    )

    const [remembered] = (await readProjectFacts(cache, undefined, false)).server ?? []
    expect(remembered !== undefined && 'client' in remembered).toBe(false)
  })
})

describe('the read-only grace lifecycle in the remembered list (#211, #284)', () => {
  it('is remembered, so an offline page still says read-only, until when, and when deleted', async () => {
    await fetchProjectList(
      async () => [
        project({ readOnly: true, autoArchived: false, graceUntil: 1_793_000_000 }),
        project({
          projectId: 'p2',
          dbName: 'project_p2',
          archived: true,
          readOnly: false,
          autoArchived: true,
          deleteAfter: 1_797_776_000,
        }),
      ],
      cache,
      () => FETCHED,
    )

    const [locked, archived] = (await readProjectFacts(cache, undefined, false)).server ?? []
    expect(locked).toMatchObject({ readOnly: true, autoArchived: false, graceUntil: 1_793_000_000 })
    expect(archived).toMatchObject({
      readOnly: false,
      autoArchived: true,
      deleteAfter: 1_797_776_000,
    })
  })

  it('remembers the owner’s choice to keep a project writable after a downgrade (#397)', async () => {
    await fetchProjectList(
      async () => [
        project({ keepOnDowngrade: true }),
        project({ projectId: 'p2', dbName: 'project_p2' }),
      ],
      cache,
      () => FETCHED,
    )

    const [kept, other] = (await readProjectFacts(cache, undefined, false)).server ?? []
    expect(kept?.keepOnDowngrade).toBe(true)
    expect(other !== undefined && 'keepOnDowngrade' in other).toBe(false)
  })

  it('reads a list cached by an older build, without the fields, as writable', async () => {
    // What an older build wrote: no lifecycle at all.
    await cache.writeProjects(
      [{ projectId: 'p1', dbName: 'project_p1', name: 'Alt', role: 'owner', archived: false }],
      FETCHED,
    )

    const [remembered] = (await readProjectFacts(cache, undefined, false)).server ?? []
    expect(remembered?.readOnly).toBe(false)
    expect(remembered?.autoArchived).toBe(false)
    expect(remembered !== undefined && 'graceUntil' in remembered).toBe(false)
  })

  it('reads garbage another build cached as the contract allows', async () => {
    await cache.writeProjects(
      [
        {
          projectId: 'p1',
          dbName: 'project_p1',
          name: 'Alt',
          role: 'owner',
          archived: false,
          readOnly: 'yes',
          graceUntil: 'soon',
        } as unknown as ServerProject,
      ],
      FETCHED,
    )

    const [remembered] = (await readProjectFacts(cache, undefined, false)).server ?? []
    expect(remembered?.readOnly).toBe(false)
    expect(remembered !== undefined && 'graceUntil' in remembered).toBe(false)
  })
})

describe('the facts the page is computed from', () => {
  it('uses a fresh list as it is', async () => {
    const fresh = [project()]
    const facts = await readProjectFacts(cache, fresh, true)
    expect(facts.server).toBe(fresh)
    expect(facts.serverStale).toBe(false)
  })

  it('falls back to the last list heard, flagged stale', async () => {
    await fetchProjectList(
      async () => [project()],
      cache,
      () => FETCHED,
    )
    const facts = await readProjectFacts(cache, undefined, false)
    expect(facts.server?.map((p) => p.projectId)).toEqual(['p1'])
    expect(facts.serverStale).toBe(true)
  })

  it('has no list at all when none was ever heard', async () => {
    const facts = await readProjectFacts(cache, undefined, false)
    expect(facts.server).toBeUndefined()
    expect(facts.serverStale).toBe(true)
  })

  it('reads the local index', async () => {
    await cache.addLocalProject(entry)
    expect((await readProjectFacts(cache, undefined, false)).local).toEqual([entry])
  })

  it('takes the plan, the limit and the email from the cached profile', async () => {
    await cache.writeProfile({
      sub: 'google|1',
      email: 'ada@example.org',
      plan: 'home',
      projectLimit: 7,
      fetchedAt: FETCHED,
    })
    const facts = await readProjectFacts(cache, undefined, false)
    expect(facts).toMatchObject({ plan: 'home', reportedLimit: 7, email: 'ada@example.org' })
    expect(facts.reportedPlanLimit).toBeUndefined()
  })

  it('takes what the plan includes today, when the profile says (ADR 0020)', async () => {
    await cache.writeProfile({
      sub: 'google|1',
      plan: 'home',
      projectLimit: 5,
      planProjectLimit: 3,
      fetchedAt: FETCHED,
    })
    const facts = await readProjectFacts(cache, undefined, false)
    expect(facts).toMatchObject({ reportedLimit: 5, reportedPlanLimit: 3 })
  })

  it('reads a device that never signed in as free, with no limit heard and no email', async () => {
    const facts = await readProjectFacts(cache, undefined, false)
    expect(facts.plan).toBe('free')
    expect(facts.reportedLimit).toBeUndefined()
    expect(facts.email).toBeUndefined()
  })

  it('still answers when the cache cannot be read', async () => {
    // An unreadable `mm-local` must not take the page with it: the defaults are a signed-out
    // device with nothing indexed, which the page can render.
    const broken = new Proxy(cache, {
      get: () => async () => {
        throw new Error('unreadable')
      },
    })
    const facts = await readProjectFacts(broken, undefined, false)
    expect(facts).toEqual({
      local: [],
      // Shown empty, but known to be unread: nothing is made on the strength of it (#389).
      localUnreadable: true,
      server: undefined,
      serverStale: true,
      plan: 'free',
      accountPending: false,
    })
  })
})

describe('the waitlist request in the facts', () => {
  it('is read from the cached profile', async () => {
    await cache.writeProfile({
      sub: 'google|1',
      plan: 'free',
      planRequested: 'home',
      requestedAt: '2026-10-09T08:00:00.000Z',
      fetchedAt: FETCHED,
    })

    expect((await readProjectFacts(cache, undefined, false)).request).toEqual({
      plan: 'home',
      at: '2026-10-09T08:00:00.000Z',
    })
  })

  it('is absent when the account is not waiting', async () => {
    await cache.writeProfile({ sub: 'google|1', plan: 'free', fetchedAt: FETCHED })

    expect(await readProjectFacts(cache, undefined, false)).not.toHaveProperty('request')
  })
})

describe('the subscription in the facts (#263)', () => {
  it('is read from the cached profile', async () => {
    const billing = {
      status: 'active',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: '2026-12-24T00:00:00Z',
    }
    await cache.writeProfile({ sub: 'google|1', plan: 'pro', billing, fetchedAt: FETCHED })

    expect((await readProjectFacts(cache, undefined, false)).billing).toEqual(billing)
  })

  it('is absent when the account has none', async () => {
    await cache.writeProfile({ sub: 'google|1', plan: 'free', fetchedAt: FETCHED })

    expect(await readProjectFacts(cache, undefined, false)).not.toHaveProperty('billing')
  })
})
