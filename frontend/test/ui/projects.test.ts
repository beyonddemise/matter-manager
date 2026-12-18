import { describe, expect, it } from 'vitest'
import {
  acceptTransfer,
  createProject,
  declineTransfer,
  listMembers,
  listTransfers,
  type NewProject,
  offerTransfer,
  type Project,
  ProjectCreationError,
  type ProjectPatch,
  ProjectUpdateError,
  projectsApi,
  setMember,
  updateProject,
} from '../../src/ui/projects.js'

const PROJECT: Project = {
  projectId: '8f14e45f-ceea-467a-9c0e-1b2c3d4e5f60',
  dbName: 'project_8f14e45f-ceea-467a-9c0e-1b2c3d4e5f60',
  name: 'Musterstraße 12',
  role: 'owner',
  owner: { ownerType: 'user', ownerId: 'google|1234' },
  // Required by the contract since #55, even though the stored field is optional: the API
  // answers the question for every project, so no client reads an absence as a `false`.
  archived: false,
}

/** An API that records what it was asked, and can be told to fail. */
function fakeApi(behaviour: { fails?: unknown } = {}) {
  const attempts: NewProject[] = []
  return {
    attempts,
    api: {
      list: async () => [PROJECT],
      update: async () => PROJECT,
      create: async (request: NewProject) => {
        attempts.push(request)
        if (behaviour.fails !== undefined) throw behaviour.fails
        return PROJECT
      },
    },
  }
}

describe('creating a project needs a connection', () => {
  it('creates one when there is a network', async () => {
    const { api } = fakeApi()

    expect(await createProject({ api, online: () => true }, { name: 'Musterstraße 12' })).toEqual(
      PROJECT,
    )
  })

  it('refuses immediately when the browser is certain there is none', async () => {
    const { api } = fakeApi()

    await expect(
      createProject({ api, online: () => false }, { name: 'Musterstraße 12' }),
    ).rejects.toThrow(ProjectCreationError)
  })

  it('says that being offline is what stopped it', async () => {
    // A reason, not a sentence. The interface writes the sentence, in the user's language —
    // which is issue #75, and what happens when a domain module writes English into a German
    // interface.
    const { api } = fakeApi()

    const error = await createProject({ api, online: () => false }, { name: 'x' }).catch(
      (thrown: unknown) => thrown,
    )
    expect((error as ProjectCreationError).reason).toBe('offline')
  })

  it('sends nothing at all when offline', async () => {
    // **Nothing is queued.** Not "queued and cancelled" — never attempted, so there is nothing
    // in flight to wonder about and nothing that could arrive later.
    const { api, attempts } = fakeApi()
    await createProject({ api, online: () => false }, { name: 'x' }).catch(() => undefined)

    expect(attempts).toEqual([])
  })

  it('does not try again when the attempt fails', async () => {
    // A retry is indistinguishable to the user from a success that has not appeared yet, and
    // this is the operation where believing it worked is expensive: they would name the
    // project, put devices in it, and find later that neither was ever real.
    const { api, attempts } = fakeApi({ fails: new TypeError('Failed to fetch') })
    await createProject({ api, online: () => true }, { name: 'x' }).catch(() => undefined)

    expect(attempts).toHaveLength(1)
  })

  it('distinguishes "you are offline" from "that did not arrive"', async () => {
    // The browser thought there was a network and there was not — a captive portal, DNS, a
    // dropped connection. A different sentence, because the user may be right about the wifi
    // and wrong about the internet.
    const { api } = fakeApi({ fails: new TypeError('Failed to fetch') })

    const error = await createProject({ api, online: () => true }, { name: 'x' }).catch(
      (thrown: unknown) => thrown,
    )
    expect((error as ProjectCreationError).reason).toBe('unreachable')
  })

  it('keeps the reason the API gave it', async () => {
    // A 403 is an entitlement refusal, and telling somebody their connection failed would send
    // them to look at their wifi about a problem no amount of network will fix.
    const { api } = fakeApi({ fails: new ProjectCreationError('not-entitled') })

    const error = await createProject({ api, online: () => true }, { name: 'x' }).catch(
      (thrown: unknown) => thrown,
    )
    expect((error as ProjectCreationError).reason).toBe('not-entitled')
  })
})

describe('changing a project needs a connection too', () => {
  /** An API whose `update` records what it was asked, and can be told to fail. */
  function updatingApi(behaviour: { fails?: unknown } = {}) {
    const patches: [string, ProjectPatch][] = []
    return {
      patches,
      api: {
        ...fakeApi().api,
        update: async (projectId: string, patch: ProjectPatch) => {
          patches.push([projectId, patch])
          if (behaviour.fails !== undefined) throw behaviour.fails
          return { ...PROJECT, ...(patch.name === undefined ? {} : { name: patch.name }) }
        },
      },
    }
  }

  const reasonOf = (error: unknown): unknown => (error as ProjectUpdateError).reason

  it('sends the patch and returns the project as it now stands', async () => {
    const { api, patches } = updatingApi()

    const project = await updateProject({ api, online: () => true }, 'p1', { name: 'Neu' })

    expect(project.name).toBe('Neu')
    expect(patches).toEqual([['p1', { name: 'Neu' }]])
  })

  it('refuses offline without sending anything', async () => {
    const { api, patches } = updatingApi()

    const error = await updateProject({ api, online: () => false }, 'p1', { name: 'x' }).catch(
      (thrown: unknown) => thrown,
    )

    expect(error).toBeInstanceOf(ProjectUpdateError)
    expect(reasonOf(error)).toBe('offline')
    expect(patches).toEqual([])
  })

  it('reads a request that never arrived as unreachable', async () => {
    const { api } = updatingApi({ fails: new TypeError('Failed to fetch') })

    const error = await updateProject({ api, online: () => true }, 'p1', { name: 'x' }).catch(
      (thrown: unknown) => thrown,
    )

    expect(reasonOf(error)).toBe('unreachable')
  })

  it('keeps the reason the API gave it', async () => {
    const { api } = updatingApi({ fails: new ProjectUpdateError('not-a-manager') })

    const error = await updateProject({ api, online: () => true }, 'p1', { name: 'x' }).catch(
      (thrown: unknown) => thrown,
    )

    expect(reasonOf(error)).toBe('not-a-manager')
  })

  it('refuses an empty patch before sending it', async () => {
    // The contract declares `minProperties: 1`, so the server would answer 400. Asking it
    // anyway would spend a round trip to learn what is already known.
    const { api, patches } = updatingApi()

    const error = await updateProject({ api, online: () => true }, 'p1', {}).catch(
      (thrown: unknown) => thrown,
    )

    expect(reasonOf(error)).toBe('refused')
    expect(patches).toEqual([])
  })
})

describe('talking to the API', () => {
  /** A `fetch` that records its call and answers with the given status and body. */
  function stubFetch(status: number, body: unknown = {}) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const impl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch
    return { calls, impl }
  }

  it('sends the access token as a bearer', async () => {
    // What the contract declares, and what `auth/bearer.ts` reads. No cookie authenticates
    // these routes: the only one the API sets after sign-in is the handoff, which authorises a
    // single `POST /auth/token` and nothing else.
    const { calls, impl } = stubFetch(201, PROJECT)
    await projectsApi('https://api.example', () => 'a.token', impl).create({ name: 'x' })

    const sent = calls[0]?.init?.headers as Record<string, string> | undefined
    expect(sent?.authorization).toBe('Bearer a.token')
  })

  it('sends no authorization header when there is no token', async () => {
    // Rather than `Bearer undefined`, which is a credential the server has to parse and refuse.
    const { calls, impl } = stubFetch(401)
    await projectsApi('https://api.example', () => undefined, impl)
      .create({ name: 'x' })
      .catch(() => undefined)

    const sent = calls[0]?.init?.headers as Record<string, string> | undefined
    expect(sent?.authorization).toBeUndefined()
  })

  it('posts the name and client', async () => {
    const { calls, impl } = stubFetch(201, PROJECT)
    await projectsApi('https://api.example', () => 't', impl).create({
      name: 'Musterstraße 12',
      client: 'Meier GmbH',
    })

    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      name: 'Musterstraße 12',
      client: 'Meier GmbH',
    })
  })

  it('posts the escrow wrap for the server to validate (#305)', async () => {
    const { calls, impl } = stubFetch(201, PROJECT)
    await projectsApi('https://api.example', () => 't', impl).create({
      name: 'Musterstraße 12',
      escrowWrap: { kid: 'escrow-kid', wrapped: 'd3JhcHBlZA==' },
    })

    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      name: 'Musterstraße 12',
      escrowWrap: { kid: 'escrow-kid', wrapped: 'd3JhcHBlZA==' },
    })
  })

  it('does not build a doubled slash from a base url that has one', async () => {
    const { calls, impl } = stubFetch(200, [])
    await projectsApi('https://api.example/', () => 't', impl).list()

    expect(calls[0]?.url).toBe('https://api.example/projects')
  })

  it.each([
    [401, 'not-signed-in'],
    [403, 'not-entitled'],
    [400, 'refused'],
    [500, 'failed'],
  ])('reads %i as %s', async (status, reason) => {
    const { impl } = stubFetch(status)

    const error = await projectsApi('https://api.example', () => 't', impl)
      .create({ name: 'x' })
      .catch((thrown: unknown) => thrown)

    expect((error as ProjectCreationError).reason).toBe(reason)
  })

  /** A problem body as the API answers a refusal: RFC 9457 with a pinned `reason`. */
  const refusal = (reason: string) => ({ title: 'Forbidden', status: 403, reason })

  it.each([['plan-no-sync'], ['project-limit-reached'], ['not-a-manager']])(
    'tells a 403 for %s apart from the others',
    async (reason) => {
      // The page branches on these: "upgrade", "make room" and "ask the owner" are three
      // different next steps, and all of them used to read as `not-entitled`.
      const api = projectsApi(
        'https://api.example',
        () => 't',
        stubFetch(403, refusal(reason)).impl,
      )

      const created = await api.create({ name: 'x' }).catch((thrown: unknown) => thrown)
      const updated = await api.update('p1', { archived: false }).catch((thrown: unknown) => thrown)

      expect((created as ProjectCreationError).reason).toBe(reason)
      expect((updated as ProjectUpdateError).reason).toBe(reason)
    },
  )

  it.each([
    ['an unknown reason', { reason: 'something-new' }],
    ['no reason', { title: 'Forbidden' }],
    ['a body that is not JSON', undefined],
  ])('keeps not-entitled for a 403 with %s', async (_label, body) => {
    const impl = (async () =>
      new Response(body === undefined ? 'nope' : JSON.stringify(body), {
        status: 403,
      })) as unknown as typeof fetch

    const error = await projectsApi('https://api.example', () => 't', impl)
      .create({ name: 'x' })
      .catch((thrown: unknown) => thrown)

    expect((error as ProjectCreationError).reason).toBe('not-entitled')
  })

  it('patches a project with the bearer token and a JSON body', async () => {
    const { calls, impl } = stubFetch(200, { ...PROJECT, client: 'Meier GmbH' })
    const updated = await projectsApi('https://api.example/', () => 'a.token', impl).update(
      PROJECT.projectId,
      { client: null, archived: true },
    )

    expect(calls[0]?.url).toBe(`https://api.example/projects/${PROJECT.projectId}`)
    expect(calls[0]?.init?.method).toBe('PATCH')
    const sent = calls[0]?.init?.headers as Record<string, string>
    expect(sent.authorization).toBe('Bearer a.token')
    expect(sent['content-type']).toBe('application/json')
    // `null` is how a client is cleared; absent would leave it alone.
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ client: null, archived: true })
    expect(updated.client).toBe('Meier GmbH')
  })

  it.each([
    [401, 'not-signed-in'],
    [404, 'not-found'],
    [400, 'refused'],
    [500, 'failed'],
  ])('reads %i from a patch as %s', async (status, reason) => {
    const error = await projectsApi('https://api.example', () => 't', stubFetch(status).impl)
      .update('p1', { name: 'y' })
      .catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(ProjectUpdateError)
    expect((error as ProjectUpdateError).reason).toBe(reason)
  })

  it('lists what the server returned', async () => {
    const { impl } = stubFetch(200, [PROJECT])

    // With the lifecycle answered for every project, as the contract requires (#211, #284).
    expect(await projectsApi('https://api.example', () => 't', impl).list()).toEqual([
      { ...PROJECT, readOnly: false, autoArchived: false },
    ])
  })
})

describe('reading the read-only grace lifecycle (#211, #284)', () => {
  /** `GET /projects` answering one project with the given fields added. */
  async function listed(fields: Record<string, unknown>): Promise<Project | undefined> {
    const impl = (async () =>
      new Response(JSON.stringify([{ ...PROJECT, ...fields }]), {
        status: 200,
      })) as unknown as typeof fetch
    const [first] = await projectsApi('https://api.example', () => 't', impl).list()
    return first
  }

  it('reads a read-only project and when its grace ends', async () => {
    const project = await listed({ readOnly: true, autoArchived: false, graceUntil: 1_793_000_000 })

    expect(project).toMatchObject({
      readOnly: true,
      autoArchived: false,
      graceUntil: 1_793_000_000,
    })
  })

  it('reads an auto-archived project and when it will be deleted', async () => {
    const project = await listed({
      archived: true,
      archivedAt: 1_790_000_000,
      readOnly: false,
      autoArchived: true,
      deleteAfter: 1_797_776_000,
    })

    expect(project).toMatchObject({
      archived: true,
      autoArchived: true,
      deleteAfter: 1_797_776_000,
    })
    expect(project?.readOnly).toBe(false)
  })

  it('reads a project from an older server, with no lifecycle fields, as writable', async () => {
    const project = await listed({})

    expect(project?.readOnly).toBe(false)
    expect(project?.autoArchived).toBe(false)
    expect(project !== undefined && 'graceUntil' in project).toBe(false)
    expect(project !== undefined && 'deleteAfter' in project).toBe(false)
  })

  it.each([
    ['a string', 'true'],
    ['a number', 1],
    ['null', null],
  ])('reads readOnly as %s as writable', async (_label, value) => {
    expect((await listed({ readOnly: value }))?.readOnly).toBe(false)
  })

  it.each([
    ['a string', '1793000000'],
    ['null', null],
    ['negative', -5],
    ['zero', 0],
    ['not a whole number of seconds', 1.5],
  ])('drops a deadline that is %s', async (_label, value) => {
    const project = await listed({ readOnly: true, graceUntil: value })

    expect(project?.readOnly).toBe(true)
    expect(project !== undefined && 'graceUntil' in project).toBe(false)
  })

  it('never reads an archived project as read-only, nor an active one as auto-archived', async () => {
    // The contract: `readOnly` is never true on an archived project, and `autoArchived` only
    // ever is on one. A body that says otherwise is read as the contract allows.
    const archived = await listed({ archived: true, readOnly: true, graceUntil: 1_793_000_000 })
    const active = await listed({ autoArchived: true, deleteAfter: 1_797_776_000 })

    expect(archived?.readOnly).toBe(false)
    expect(archived !== undefined && 'graceUntil' in archived).toBe(false)
    expect(active?.autoArchived).toBe(false)
    expect(active !== undefined && 'deleteAfter' in active).toBe(false)
  })

  it('reads the lifecycle from a PATCH answer too', async () => {
    const impl = (async () =>
      new Response(JSON.stringify({ ...PROJECT, readOnly: 'yes' }), {
        status: 200,
      })) as unknown as typeof fetch

    const updated = await projectsApi('https://api.example', () => 't', impl).update('p1', {
      readOnly: false,
    })

    expect(updated.readOnly).toBe(false)
  })

  it('refuses a list that is not a list, rather than reading it as one', async () => {
    const impl = (async () =>
      new Response(JSON.stringify({ not: 'a list' }), { status: 200 })) as unknown as typeof fetch

    const error = await projectsApi('https://api.example', () => 't', impl)
      .list()
      .catch((thrown: unknown) => thrown)

    expect((error as ProjectCreationError).reason).toBe('failed')
  })

  it('reads the owner’s choice to keep a project writable after a downgrade (#397)', async () => {
    expect(await listed({ keepOnDowngrade: true })).toMatchObject({ keepOnDowngrade: true })
    expect(await listed({ keepOnDowngrade: false })).toMatchObject({ keepOnDowngrade: false })
    // Anything but a boolean, or nothing (a backend older than PR #111), stays absent: the page
    // then knows the choice cannot be saved.
    for (const value of [undefined, 'yes', 1, null]) {
      const project = await listed({ keepOnDowngrade: value } as never)
      expect(project !== undefined && 'keepOnDowngrade' in project).toBe(false)
    }
  })

  it('sends keepOnDowngrade in a patch (#397)', async () => {
    let sent: unknown
    const impl = (async (_url: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body))
      return new Response(JSON.stringify(PROJECT), { status: 200 })
    }) as unknown as typeof fetch

    await projectsApi('https://api.example', () => 't', impl).update('p1', {
      keepOnDowngrade: false,
    })

    expect(sent).toEqual({ keepOnDowngrade: false })
  })

  it('sends readOnly in a patch', async () => {
    let sent: unknown
    const impl = (async (_url: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body))
      return new Response(JSON.stringify(PROJECT), { status: 200 })
    }) as unknown as typeof fetch

    await projectsApi('https://api.example', () => 't', impl).update('p1', { readOnly: true })

    expect(sent).toEqual({ readOnly: true })
  })

  it('tells a manager’s refused readOnly apart: only the owner chooses (403 not-the-owner)', async () => {
    const impl = (async () =>
      new Response(JSON.stringify({ title: 'Forbidden', status: 403, reason: 'not-the-owner' }), {
        status: 403,
      })) as unknown as typeof fetch

    const error = await projectsApi('https://api.example', () => 't', impl)
      .update('p1', { readOnly: false })
      .catch((thrown: unknown) => thrown)

    expect((error as ProjectUpdateError).reason).toBe('not-the-owner')
  })
})

describe('handing a project over (#399)', () => {
  /** A fetch answering `status` with `body`, recording what it was sent. */
  function answering(status: number, body?: unknown) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const impl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(body === undefined ? null : JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    return { calls, api: projectsApi('https://api.example', () => 't', impl) }
  }

  it('posts the offer to the project’s transfer route', async () => {
    const { calls, api } = answering(204)
    await offerTransfer({ api, online: () => true }, 'p1', {
      toEmail: 'owner@example.org',
      retainAccess: 'read',
    })

    expect(calls[0]?.url).toBe('https://api.example/projects/p1/transfer')
    expect(calls[0]?.init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      toEmail: 'owner@example.org',
      retainAccess: 'read',
    })
  })

  it('tells a plan without transfers apart (403 plan-no-transfer)', async () => {
    const { api } = answering(403, { status: 403, reason: 'plan-no-transfer' })
    const error = await offerTransfer({ api, online: () => true }, 'p1', {
      toEmail: 'a@b.c',
    }).catch((thrown: unknown) => thrown)
    expect((error as ProjectUpdateError).reason).toBe('plan-no-transfer')
  })

  it('sends nothing offline', async () => {
    const { calls, api } = answering(204)
    const error = await offerTransfer({ api, online: () => false }, 'p1', {
      toEmail: 'a@b.c',
    }).catch((thrown: unknown) => thrown)
    expect((error as ProjectUpdateError).reason).toBe('offline')
    expect(calls).toHaveLength(0)
  })

  it('reads a failed fetch as unreachable', async () => {
    const api = projectsApi('https://api.example', () => 't', (async () => {
      throw new TypeError('network')
    }) as unknown as typeof fetch)
    const error = await offerTransfer({ api, online: () => true }, 'p1', {
      toEmail: 'a@b.c',
    }).catch((thrown: unknown) => thrown)
    expect((error as ProjectUpdateError).reason).toBe('unreachable')
  })
})

describe('sharing a project (#415)', () => {
  /** A fetch answering `status` with `body`, recording what it was sent. */
  function answering(status: number, body?: unknown) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const impl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(body === undefined ? null : JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    return { calls, api: projectsApi('https://api.example', () => 't', impl) }
  }

  it('lists the members, dropping an entry of the wrong shape', async () => {
    const owner = { sub: 'u0', email: 'o@example.org', role: 'owner' }
    const { calls, api } = answering(200, [owner, { sub: 'u1', role: 'admin' }])
    expect(await listMembers({ api, online: () => true }, 'p 1')).toEqual([owner])
    expect(calls[0]?.url).toBe('https://api.example/projects/p%201/members')
    expect(calls[0]?.init?.method).toBeUndefined()
  })

  it('reads a body that is not a list as a failure', async () => {
    const { api } = answering(200, { members: [] })
    const error = await listMembers({ api, online: () => true }, 'p1').catch((e: unknown) => e)
    expect((error as ProjectUpdateError).reason).toBe('failed')
  })

  it('puts the invitation to the members route', async () => {
    const { calls, api } = answering(204)
    await setMember({ api, online: () => true }, 'p1', { email: 'a@b.c', role: 'read' })
    expect(calls[0]?.url).toBe('https://api.example/projects/p1/members')
    expect(calls[0]?.init?.method).toBe('PUT')
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ email: 'a@b.c', role: 'read' })
  })

  it('tells the member limit apart (403 member-limit-reached)', async () => {
    const { api } = answering(403, { status: 403, reason: 'member-limit-reached' })
    const error = await setMember({ api, online: () => true }, 'p1', {
      email: 'a@b.c',
      role: 'write',
    }).catch((e: unknown) => e)
    expect((error as ProjectUpdateError).reason).toBe('member-limit-reached')
  })

  it('sends nothing offline, and says when the API cannot share', async () => {
    const { calls, api } = answering(204)
    const offline = await listMembers({ api, online: () => false }, 'p1').catch((e: unknown) => e)
    expect((offline as ProjectUpdateError).reason).toBe('offline')
    expect(calls).toHaveLength(0)
    const bare = { list: api.list, create: api.create, update: api.update }
    const missing = await listMembers({ api: bare, online: () => true }, 'p1').catch(
      (e: unknown) => e,
    )
    expect((missing as ProjectUpdateError).reason).toBe('failed')
  })
})

describe('answering an offer of a project (#419)', () => {
  function answering(status: number, body?: unknown) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const impl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(body === undefined ? null : JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    return { calls, api: projectsApi('https://api.example', () => 't', impl) }
  }
  const offer = {
    projectId: 'p1',
    projectName: 'Villa',
    retainAccess: 'read',
    expiresAt: '2027-01-15T10:00:00Z',
  }

  it('lists the offers, dropping an entry of the wrong shape', async () => {
    const { calls, api } = answering(200, [offer, { ...offer, retainAccess: 'manage' }])
    expect(await listTransfers({ api, online: () => true })).toEqual([offer])
    expect(calls[0]?.url).toBe('https://api.example/transfers')
  })

  it('accepts with a POST and declines with a DELETE', async () => {
    const { calls, api } = answering(204)
    await acceptTransfer({ api, online: () => true }, 'p 1')
    await declineTransfer({ api, online: () => true }, 'p1')
    expect(calls.map((call) => [call.init?.method, call.url])).toEqual([
      ['POST', 'https://api.example/transfers/p%201'],
      ['DELETE', 'https://api.example/transfers/p1'],
    ])
  })

  it('tells the recipient’s plan refusals apart', async () => {
    for (const reason of ['plan-no-sync', 'project-limit-reached'] as const) {
      const { api } = answering(403, { status: 403, reason })
      const error = await acceptTransfer({ api, online: () => true }, 'p1').catch((e: unknown) => e)
      expect((error as ProjectUpdateError).reason).toBe(reason)
    }
  })

  it('tells a conflict the server gave up on apart (409)', async () => {
    const { api } = answering(409, { status: 409 })
    const error = await acceptTransfer({ api, online: () => true }, 'p1').catch((e: unknown) => e)
    expect((error as ProjectUpdateError).reason).toBe('conflict')
  })

  it('reads a body that is not a list as a failure', async () => {
    const { api } = answering(200, {})
    const error = await listTransfers({ api, online: () => true }).catch((e: unknown) => e)
    expect((error as ProjectUpdateError).reason).toBe('failed')
  })
})
