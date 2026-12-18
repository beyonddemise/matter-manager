import { describe, expect, it } from 'vitest'
import type { LocalProjectEntry } from '../../src/data/index.js'
import { PLAN_FEATURES, type Plan } from '../../src/domain/plan.js'
import type { Project } from '../../src/ui/projects.js'
import {
  detachableOrphans,
  keptCopySteps,
  type Permission,
  type ProjectsInput,
  projectsModel,
  type Row,
  type RowActions,
  type Session,
  synchronizedProjects,
} from '../../src/ui/projects-model.js'
import type { SyncState } from '../../src/ui/sync/replication.js'

/**
 * Phase C: what the projects page shows and allows, for every plan, session and connection.
 *
 * The oracle below is the spec's "Actions" and "Cross-cutting states" tables restated, with the
 * plans named as literals on purpose: the source may not branch on a tier (ADR 0009), so a test
 * that names them is an independent reading rather than a copy of the implementation's lookups.
 */

const CREATED = '2026-10-01T00:00:00.000Z'

const local = (over: Partial<LocalProjectEntry> & Pick<LocalProjectEntry, 'dbName'>) =>
  ({ name: over.dbName, createdAt: CREATED, ...over }) satisfies LocalProjectEntry

const server = (projectId: string, over: Partial<Project> = {}): Project => ({
  projectId,
  dbName: `project_${projectId}`,
  name: projectId,
  role: 'owner',
  owner: { ownerType: 'user', ownerId: 'me' },
  archived: false,
  ...over,
})

/** One project of every kind the join can produce. */
const LOCAL: readonly LocalProjectEntry[] = [
  local({ dbName: 'project_local_alpha', name: 'Alpha', client: 'Acme' }),
  local({ dbName: 'project_bravo', name: 'Bravo', projectId: 'bravo' }),
  local({ dbName: 'project_delta', name: 'Delta', projectId: 'delta' }),
  // Downloaded from a share: the index remembers the role for when no server list is to hand.
  local({ dbName: 'project_foxtrot', name: 'Foxtrot', projectId: 'foxtrot', role: 'read' }),
]

const SERVER: readonly Project[] = [
  server('bravo', { name: 'Bravo' }),
  server('charlie', { name: 'Charlie' }),
  server('delta', { name: 'Delta', archived: true, archivedAt: 1_790_000_000 }),
  server('echo', { name: 'Echo', role: 'write', owner: { ownerType: 'user', ownerId: 'them' } }),
  server('foxtrot', {
    name: 'Foxtrot',
    role: 'read',
    owner: { ownerType: 'user', ownerId: 'them' },
  }),
  // Archived, with no local copy: dropped from the page entirely.
  server('golf', { name: 'Golf', archived: true }),
]

const input = (over: Partial<ProjectsInput> = {}): ProjectsInput => ({
  local: LOCAL,
  server: SERVER,
  plan: 'home',
  session: 'signed-in',
  online: true,
  syncStates: () => undefined,
  ...over,
})

const rows = (model: { owned: readonly Row[]; shared: readonly Row[] }) => [
  ...model.owned,
  ...model.shared,
]

const byKey = (model: { owned: readonly Row[]; shared: readonly Row[] }, dbName: string) => {
  const row = rows(model).find((candidate) => candidate.dbName === dbName)
  if (row === undefined) throw new Error(`no row for ${dbName}`)
  return row
}

const ok: Permission = { allowed: true }
const no = <R extends string>(reason: R): Permission<R> => ({ allowed: false, reason })
const na = no('not-applicable')

const PLANS: readonly Plan[] = ['free', 'home', 'pro']
const SESSIONS: readonly Session[] = ['signed-in', 'signed-out', 'expired']
const CONNECTIONS = [true, false] as const
/** This session's answer, the last one cached, or none ever heard. */
const LISTS = ['fresh', 'stale', 'unheard'] as const

/** Limits a profile might report for each plan; the numbers are the server's, never the page's. */
const REPORTED_LIMITS: Readonly<Record<Plan, number>> = { free: 1, home: 5, pro: -1 }

describe('the page for every plan × session × connection × server list × location', () => {
  for (const plan of PLANS) {
    for (const session of SESSIONS) {
      for (const online of CONNECTIONS) {
        for (const list of LISTS) {
          const signedIn = session === 'signed-in'
          const heard = list !== 'unheard'
          const model = projectsModel(
            input({
              plan,
              // The account's limit as its cached profile reports it (ADR 0020): the page has no
              // table of its own to fall back on.
              reportedLimit: REPORTED_LIMITS[plan],
              session,
              online,
              server: heard ? SERVER : undefined,
              serverStale: list === 'stale',
            }),
          )
          const syncs = plan !== 'free'
          const limit = { free: 1, home: 5, pro: Number.POSITIVE_INFINITY }[plan]
          // The refusal any server action gets before plan or role is asked.
          const server = (): Permission | undefined =>
            !signedIn
              ? no('signed-out')
              : !online
                ? no('offline')
                : list !== 'fresh'
                  ? no('stale')
                  : undefined
          const label = `${plan}, ${session}, ${online ? 'online' : 'offline'}, ${list} list`

          it(`${label}: a local-only project is always editable and can always be deleted`, () => {
            const row = byKey(model, 'project_local_alpha')
            expect(row).toMatchObject({ location: 'local', editable: true, archived: false })
            expect(row.role).toBeUndefined()
            expect(row.actions).toEqual<RowActions>({
              open: ok,
              rename: ok,
              // Three owned projects are within every plan that syncs.
              promote: server() ?? (syncs ? ok : no('plan')),
              download: na,
              removeLocal: na,
              deleteLocal: ok,
              removeServer: na,
              restore: na,
              export: ok,
              keepActive: na,
              makeReadOnly: na,
              keep: na,
              chooseWritable: na,
              unchooseWritable: na,
              transfer: na,
              share: na,
            })
          })

          it(`${label}: an owned synchronized project`, () => {
            const row = byKey(model, 'project_bravo')
            expect(row).toMatchObject({
              location: 'synced',
              projectId: 'bravo',
              role: 'owner',
              editable: syncs,
            })
            expect(row.actions).toEqual<RowActions>({
              open: ok,
              rename: server() ?? ok,
              promote: na,
              download: na,
              removeLocal: server() ?? ok,
              deleteLocal: na,
              removeServer: server() ?? ok,
              restore: na,
              export: ok,
              keepActive: na,
              makeReadOnly: na,
              // Free only (#398): the copy becomes the Free project, on this device. Alpha is
              // already one, so keeping this one goes over the limit, which is allowed and said.
              keep: syncs ? na : (server() ?? { allowed: true, warn: 'over-limit' }),
              chooseWritable: na,
              unchooseWritable: na,
              // Shown on every plan, locked below the one that includes it (#399).
              transfer: server() ?? (PLAN_FEATURES[plan].transfer ? ok : no('plan')),
              share: server() ?? ok,
            })
          })

          it(`${label}: a project shared for reading is shared and never editable`, () => {
            const row = byKey(model, 'project_foxtrot')
            expect(model.shared).toContain(row)
            expect(row).toMatchObject({ location: 'synced', role: 'read', editable: false })
            expect(row.actions.removeLocal).toEqual(server() ?? ok)
            expect(row.actions.removeServer).toEqual(server() ?? no('role'))
          })

          it(`${label}: counts owned projects once wherever they live, never shared or archived`, () => {
            // A plan that does not sync counts what is on this device only (#398): its server
            // projects are read-only, so they are no slot the limit could hand out.
            expect(model.ownedCount).toBe(syncs ? 3 : 1)
            expect(model.shared.map((row) => row.name)).toEqual(
              heard ? ['Echo', 'Foxtrot'] : ['Foxtrot'],
            )
          })

          it(`${label}: creation, its target and its refusal`, () => {
            const target = signedIn && online && syncs ? 'synced' : 'local'
            expect(model.createTarget).toBe(target)
            expect(model.canCreate).toEqual(
              !signedIn
                ? no('signed-out')
                : (syncs ? 3 : 1) >= limit
                  ? no('limit')
                  : target === 'synced' && list !== 'fresh'
                    ? no('offline-server')
                    : ok,
            )
          })

          it(`${label}: Free and Home share the slot layout, Pro keeps its table (#388)`, () => {
            expect(model.layout).toBe(plan === 'pro' ? 'table' : 'slots')
          })

          if (heard) {
            it(`${label}: an owned server-only project`, () => {
              const row = byKey(model, 'project_charlie')
              expect(row).toMatchObject({ location: 'server', role: 'owner', editable: syncs })
              expect(row.actions).toEqual<RowActions>({
                // "Not available offline": there is nothing on this device to open.
                open: server() ?? ok,
                rename: server() ?? ok,
                promote: na,
                // On Free too (#398): a read-only copy, so the codes are reachable.
                download: server() ?? ok,
                removeLocal: na,
                deleteLocal: na,
                removeServer: server() ?? ok,
                restore: na,
                // Downloads first, so it needs the server.
                export: server() ?? ok,
                keepActive: na,
                makeReadOnly: na,
                keep: syncs ? na : (server() ?? { allowed: true, warn: 'over-limit' }),
                chooseWritable: na,
                unchooseWritable: na,
                // Shown on every plan, locked below the one that includes it (#399).
                transfer: server() ?? (PLAN_FEATURES[plan].transfer ? ok : no('plan')),
                share: server() ?? ok,
              })
            })

            it(`${label}: the owner's copy of an archived project is local, editable, delete or put back`, () => {
              const row = byKey(model, 'project_delta')
              expect(row).toMatchObject({ location: 'local', archived: true, editable: true })
              expect(row.actions).toEqual<RowActions>({
                open: ok,
                // The name lives on the server: renaming waits for putting it back.
                rename: na,
                promote: na,
                download: na,
                removeLocal: na,
                // Archiving pushed only as best it could: what did not get through goes now.
                deleteLocal: { allowed: true, warn: 'unpushed-may-be-lost' },
                removeServer: na,
                // Three owned projects leave room under every limit of a plan that syncs.
                restore: server() ?? (syncs ? ok : no('plan')),
                export: ok,
                keepActive: na,
                makeReadOnly: na,
                keep: na,
                chooseWritable: na,
                unchooseWritable: na,
                transfer: na,
                share: na,
              })
            })

            it(`${label}: a project shared for writing downloads on any plan`, () => {
              const row = byKey(model, 'project_echo')
              expect(model.shared).toContain(row)
              expect(row).toMatchObject({ location: 'server', role: 'write', editable: true })
              expect(row.actions).toEqual<RowActions>({
                open: server() ?? ok,
                rename: server() ?? no('role'),
                promote: na,
                download: server() ?? ok,
                removeLocal: na,
                deleteLocal: na,
                removeServer: server() ?? no('role'),
                restore: na,
                export: server() ?? ok,
                keepActive: na,
                makeReadOnly: na,
                keep: na,
                chooseWritable: na,
                unchooseWritable: na,
                transfer: na,
                share: na,
              })
            })

            it(`${label}: owned lists every owned project, the archived copy included`, () => {
              expect(model.owned.map((row) => row.name)).toEqual([
                'Alpha',
                'Bravo',
                'Charlie',
                'Delta',
              ])
            })
          } else {
            it(`${label}: copies read as synchronized, server-only rows are absent`, () => {
              expect(model.owned.map((row) => [row.name, row.location])).toEqual([
                ['Alpha', 'local'],
                ['Bravo', 'synced'],
                ['Delta', 'synced'],
              ])
              expect(rows(model).some((row) => row.dbName === 'project_charlie')).toBe(false)
            })
          }
        }
      }
    }
  }
})

describe('the limit', () => {
  const only = (entries: readonly LocalProjectEntry[], over: Partial<ProjectsInput> = {}) =>
    projectsModel(input({ local: entries, server: [], ...over }))
  const one = [local({ dbName: 'project_local_one', name: 'One' })]

  it('is one project until the server reports one, whatever the plan (ADR 0020)', () => {
    expect(only([]).limit).toBe(1)
    expect(only([], { plan: 'pro' }).limit).toBe(1)
    expect(only([], { reportedLimit: 2 }).limit).toBe(2)
  })

  it('names the plan limit only when the account keeps a higher one', () => {
    expect(only([], { reportedLimit: 5, reportedPlanLimit: 3 }).legacyPlanLimit).toBe(3)
    expect(only([], { reportedLimit: -1, reportedPlanLimit: 25 }).legacyPlanLimit).toBe(25)
    expect(only([], { reportedLimit: 3, reportedPlanLimit: 3 }).legacyPlanLimit).toBeUndefined()
    expect(only([], { reportedLimit: 3, reportedPlanLimit: 5 }).legacyPlanLimit).toBeUndefined()
    expect(only([], { reportedLimit: 5 }).legacyPlanLimit).toBeUndefined()
  })

  it('a legacy limit is the one enforced, not the plan limit', () => {
    const four = Array.from({ length: 4 }, (_, i) => local({ dbName: `project_local_${i}` }))
    expect(only(four, { reportedLimit: 5, reportedPlanLimit: 3 }).canCreate).toEqual(ok)
    expect(only(four, { reportedLimit: 5, reportedPlanLimit: 3 }).overLimit).toBe(false)
  })

  it('creates nothing while the account is pending: the plan, and so the kind, is not known', () => {
    // Signed in, the profile not yet heard: the plan reads as Free, the default, and a Home
    // account's project would be made local-only by mistake.
    const pending = only([], { plan: 'free', accountPending: true })

    expect(pending.canCreate).toEqual(no('account-pending'))
  })

  it('free may create its one project, then no more', () => {
    expect(only([], { plan: 'free' }).canCreate).toEqual(ok)
    expect(only(one, { plan: 'free' }).canCreate).toEqual(no('limit'))
  })

  it('pro is never at its limit', () => {
    const many = Array.from({ length: 40 }, (_, i) => local({ dbName: `project_local_${i}` }))
    expect(only(many, { plan: 'pro', reportedLimit: -1 }).canCreate).toEqual(ok)
    expect(only(many, { plan: 'pro', reportedLimit: -1 }).overLimit).toBe(false)
  })

  it('on Free only this device’s projects count: server projects are read-only there (#398)', () => {
    // One local project, one synchronized, one server-only: Free counts the local one.
    const model = projectsModel(input({ plan: 'free' }))
    expect(model.ownedCount).toBe(1)
    expect(model.overLimit).toBe(false)
    expect(model.canCreate).toEqual(no('limit'))
    expect(model.owned.map((row) => row.actions.open.allowed)).toEqual([true, true, true, true])
  })

  it('on Free with no local project, the one project the plan includes can be created', () => {
    const model = projectsModel(input({ plan: 'free', local: [], server: SERVER }))
    expect(model.ownedCount).toBe(0)
    expect(model.canCreate).toEqual(ok)
  })

  it('over the limit after keeping a second project: everything listed and usable, creation refused', () => {
    const two = [
      local({ dbName: 'project_local_one', name: 'One' }),
      local({ dbName: 'project_local_two', name: 'Two' }),
    ]
    const model = projectsModel(input({ plan: 'free', local: two }))
    expect(model.ownedCount).toBe(2)
    expect(model.overLimit).toBe(true)
    expect(model.canCreate).toEqual(no('limit'))
    expect(model.owned.every((row) => row.actions.open.allowed)).toBe(true)
  })

  it('over the limit, promoting is refused: the server counts only its own active projects', () => {
    // A pro account downgraded to home, keeping six server projects and one local-only one.
    const six = Array.from({ length: 6 }, (_, i) => server(`p${i}`))
    const model = projectsModel(
      input({ local: [local({ dbName: 'project_local_x', name: 'X' })], server: six }),
    )
    expect(model.overLimit).toBe(true)
    expect(byKey(model, 'project_local_x').actions.promote).toEqual(no('limit'))
  })

  it('offline with the last known list: five server projects leave no room for a sixth', () => {
    const five = Array.from({ length: 5 }, (_, i) => server(`p${i}`))
    const model = projectsModel(
      input({ local: [], server: five, serverStale: true, online: false }),
    )
    expect(model.ownedCount).toBe(5)
    expect(model.createTarget).toBe('local')
    expect(model.canCreate).toEqual(no('limit'))
  })

  it('online with only the last known list: a synchronized create waits for a fresh one', () => {
    const model = only([], { serverStale: true })
    expect(model.canCreate).toEqual(no('offline-server'))
  })

  it('at the limit is not over it', () => {
    const model = only(one, { plan: 'free' })
    expect(model.overLimit).toBe(false)
  })

  it('shared projects never count against it', () => {
    const shared = [server('s1', { role: 'write' }), server('s2', { role: 'manage' })]
    const model = projectsModel(input({ plan: 'free', local: [], server: shared }))
    expect(model.ownedCount).toBe(0)
    expect(model.canCreate).toEqual(ok)
  })

  it('offline, a Home account still creates — locally, counted against the same total', () => {
    expect(only([], { online: false }).canCreate).toEqual(ok)
    expect(only([], { online: false }).createTarget).toBe('local')
  })

  it('online but the server list was not heard: a synchronized create is refused', () => {
    const model = only([], { server: undefined })
    expect(model.createTarget).toBe('synced')
    expect(model.canCreate).toEqual(no('offline-server'))
  })

  it('a free account does not need the server list to create locally', () => {
    expect(only([], { plan: 'free', server: undefined }).canCreate).toEqual(ok)
  })

  it('an expired session creates nothing', () => {
    expect(only([], { session: 'expired' }).canCreate).toEqual(no('signed-out'))
  })
})

describe('the lapsed owner', () => {
  const model = projectsModel(input({ plan: 'free' }))

  it('opens server and synchronized projects read-only', () => {
    expect(byKey(model, 'project_bravo').editable).toBe(false)
    expect(byKey(model, 'project_charlie').editable).toBe(false)
  })

  it('keeps local-only projects editable', () => {
    expect(byKey(model, 'project_local_alpha').editable).toBe(true)
  })

  it('still writes to projects others share, since their owner pays', () => {
    expect(byKey(model, 'project_echo').editable).toBe(true)
  })

  it('may download their own server project read-only, and archive it (#398)', () => {
    expect(byKey(model, 'project_charlie').actions.download).toEqual(ok)
    expect(byKey(model, 'project_charlie').actions.removeServer).toEqual(ok)
  })
})

describe('joining the local index with the server list', () => {
  it('drops archived server projects with no local copy', () => {
    const model = projectsModel(input())
    expect(rows(model).some((row) => row.dbName === 'project_golf')).toBe(false)
  })

  it('takes the name and client from the server when it has spoken', () => {
    const model = projectsModel(
      input({
        local: [local({ dbName: 'project_bravo', projectId: 'bravo', name: 'Old', client: 'Old' })],
        server: [server('bravo', { name: 'New', client: 'Client' })],
      }),
    )
    expect(byKey(model, 'project_bravo')).toMatchObject({ name: 'New', client: 'Client' })
  })

  it('a copy a fresh list no longer names is local, read-only, delete-only, with a warning', () => {
    const model = projectsModel(input({ server: [] }))
    const row = byKey(model, 'project_bravo')
    expect(row).toMatchObject({ location: 'local', archived: false, editable: false })
    expect(row.actions.deleteLocal).toEqual({ allowed: true, warn: 'unpushed-may-be-lost' })
    expect(row.actions.rename).toEqual(no('read-only'))
    expect(row.actions.removeLocal).toEqual(na)
    // Gone from the server's count, so gone from the page's.
    expect(model.ownedCount).toBe(1)
  })

  it('a stale list is never proof that a copy is gone', () => {
    const model = projectsModel(input({ server: [], serverStale: true, online: false }))
    const row = byKey(model, 'project_bravo')
    expect(row).toMatchObject({ location: 'synced', editable: true })
    expect(row.actions.deleteLocal).toEqual(na)
    expect(row.actions.removeLocal).toEqual(no('offline'))
  })

  it('the owner’s copy of an archived project in the last known list is local and editable', () => {
    const model = projectsModel(input({ serverStale: true, online: false }))
    const row = byKey(model, 'project_delta')
    expect(row).toMatchObject({ location: 'local', archived: true, editable: true })
    expect(row.actions.deleteLocal).toEqual({ allowed: true, warn: 'unpushed-may-be-lost' })
    // Facts from the last list, never acts: putting it back waits for a fresh one.
    expect(row.actions.restore).toEqual(no('offline'))
  })

  it('with no server list, a copy takes the role its index entry recorded', () => {
    const model = projectsModel(
      input({
        server: undefined,
        online: false,
        local: [
          local({ dbName: 'project_w', projectId: 'w', role: 'write' }),
          local({ dbName: 'project_m', projectId: 'm', role: 'manage' }),
        ],
      }),
    )
    expect(model.ownedCount).toBe(0)
    expect(model.shared.map((row) => [row.dbName, row.role, row.editable])).toEqual([
      ['project_m', 'manage', true],
      ['project_w', 'write', true],
    ])
  })

  it('a copy that recorded no role is the owner’s: the reading that never over-creates', () => {
    const model = projectsModel(
      input({ server: undefined, local: [local({ dbName: 'project_o', projectId: 'o' })] }),
    )
    expect(model.owned.map((row) => row.role)).toEqual(['owner'])
    expect(model.ownedCount).toBe(1)
  })

  it('the server list’s role wins over the one the index recorded', () => {
    const model = projectsModel(
      input({
        local: [local({ dbName: 'project_x', projectId: 'x', role: 'read' })],
        server: [server('x', { role: 'manage' })],
      }),
    )
    expect(byKey(model, 'project_x').role).toBe('manage')
  })

  it('a manager renames a shared project; a writer does not', () => {
    const model = projectsModel(
      input({
        local: [],
        server: [server('m', { role: 'manage' }), server('w', { role: 'write' })],
      }),
    )
    expect(byKey(model, 'project_m').actions.rename).toEqual(ok)
    expect(byKey(model, 'project_w').actions.rename).toEqual(no('role'))
    expect(byKey(model, 'project_m').actions.removeServer).toEqual(no('role'))
  })

  it('carries each project’s live sync state, and none for local-only ones', () => {
    const states: Record<string, SyncState> = { bravo: 'denied', charlie: 'offline' }
    const asked: string[] = []
    const model = projectsModel(
      input({
        syncStates: (projectId) => {
          asked.push(projectId)
          return states[projectId]
        },
      }),
    )
    expect(byKey(model, 'project_bravo').syncState).toBe('denied')
    expect(byKey(model, 'project_charlie').syncState).toBe('offline')
    expect(byKey(model, 'project_local_alpha').syncState).toBeUndefined()
    // Asked once for every project with a server side, and never for the local-only one.
    expect(asked.sort()).toEqual(['bravo', 'charlie', 'delta', 'echo', 'foxtrot'])
  })

  it('keys every row by its database name', () => {
    expect(rows(projectsModel(input())).map((row) => row.key)).toEqual(
      rows(projectsModel(input())).map((row) => row.dbName),
    )
  })
})

describe('detaching the copies a fresh list proved orphans (#290)', () => {
  // The server hard-deleted the project: the owner's copy is the last place its data exists, so
  // the shell detaches it into a plain local project. The model names the candidates; only a
  // copy on a server-named database that a fresh list no longer names, whose index entry
  // *recorded* the owner role, qualifies.
  const RECORDED: readonly LocalProjectEntry[] = [
    local({ dbName: 'project_local_alpha', name: 'Alpha' }),
    local({ dbName: 'project_bravo', name: 'Bravo', projectId: 'bravo', role: 'owner' }),
    local({ dbName: 'project_delta', name: 'Delta', projectId: 'delta', role: 'owner' }),
    local({ dbName: 'project_foxtrot', name: 'Foxtrot', projectId: 'foxtrot', role: 'read' }),
  ]

  it('names the owner’s orphans, and nothing else, on a fresh list', () => {
    const model = projectsModel(input({ local: RECORDED, server: [] }))
    expect(detachableOrphans(model).map((row) => row.dbName)).toEqual([
      'project_bravo',
      'project_delta',
    ])
  })

  it('names nothing on a stale list, which may simply predate the project', () => {
    const model = projectsModel(input({ local: RECORDED, server: [], serverStale: true }))
    expect(detachableOrphans(model)).toEqual([])
    expect(byKey(model, 'project_bravo').location).toBe('synced')
  })

  it('names nothing when no list was ever heard', () => {
    const model = projectsModel(input({ local: RECORDED, server: undefined }))
    expect(detachableOrphans(model)).toEqual([])
  })

  it('never names a copy whose entry recorded no role: owner-by-default is for counting', () => {
    // `join` reads a role-less copy as the owner's so the plan count never over-creates. That
    // safe default must not hand out editability: detaching needs the recorded role (#290).
    const model = projectsModel(
      input({ local: [local({ dbName: 'project_kilo', projectId: 'kilo' })], server: [] }),
    )
    expect(model.owned.map((row) => row.dbName)).toEqual(['project_kilo'])
    expect(detachableOrphans(model)).toEqual([])
  })

  it('never names a collaborator’s copy: ownership is the index entry’s recorded role', () => {
    const model = projectsModel(
      input({
        local: [local({ dbName: 'project_india', projectId: 'india', role: 'write' })],
        server: [],
      }),
    )
    expect(detachableOrphans(model)).toEqual([])
  })

  it('never names a remnant: its server project still exists, archived', () => {
    const model = projectsModel(
      input({
        local: [local({ dbName: 'project_delta', projectId: 'delta', role: 'owner' })],
        server: [server('delta', { archived: true })],
      }),
    )
    expect(detachableOrphans(model)).toEqual([])
  })

  it('never names a half-done promotion, whose data has never been anywhere else', () => {
    const model = projectsModel(
      input({
        local: [local({ dbName: 'project_local_hotel', projectId: 'hotel', role: 'owner' })],
        server: [],
      }),
    )
    expect(detachableOrphans(model)).toEqual([])
  })

  it('a collaborator’s orphan stays read-only, with only delete from this device', () => {
    const model = projectsModel(input({ server: [] }))
    const row = byKey(model, 'project_foxtrot')
    expect(model.shared).toContain(row)
    expect(row).toMatchObject({ location: 'local', editable: false })
    expect(row.actions.rename).toEqual(no('read-only'))
    expect(row.actions.promote).toEqual(na)
    expect(row.actions.restore).toEqual(na)
    expect(row.actions.removeLocal).toEqual(na)
    expect(row.actions.deleteLocal).toEqual({ allowed: true, warn: 'unpushed-may-be-lost' })
  })
})

describe('a promotion that stopped half way', () => {
  // `POST /projects` answered and the index entry recorded the id, but the data has not moved
  // yet: the database is still the local-only one, and it is the only place the data is.
  const halfway = local({ dbName: 'project_local_hotel', name: 'Hotel', projectId: 'hotel' })
  const list = [server('hotel', { name: 'Hotel' })]

  it('stays local and editable, and offers promote again to finish it', () => {
    const model = projectsModel(input({ local: [halfway], server: list }))
    const row = byKey(model, 'project_local_hotel')
    expect(row).toMatchObject({ location: 'local', projectId: 'hotel', editable: true })
    expect(row.actions).toEqual<RowActions>({
      open: ok,
      // The name now lives on the server too; changing one side only would split it.
      rename: na,
      promote: ok,
      download: na,
      removeLocal: na,
      deleteLocal: ok,
      removeServer: na,
      restore: na,
      export: ok,
      keepActive: na,
      makeReadOnly: na,
      keep: na,
      chooseWritable: na,
      unchooseWritable: na,
      transfer: na,
      share: na,
    })
  })

  it('counts once, with its server project, and lists no second row for it', () => {
    const model = projectsModel(input({ local: [halfway], server: list }))
    expect(rows(model)).toHaveLength(1)
    expect(model.ownedCount).toBe(1)
  })

  it('finishes even over the limit: the server project already exists', () => {
    const model = projectsModel(input({ local: [halfway], server: list, reportedLimit: 0 }))
    expect(byKey(model, 'project_local_hotel').actions.promote).toEqual(ok)
  })

  it('needs the server to finish, and a plan that syncs', () => {
    expect(
      byKey(
        projectsModel(input({ local: [halfway], server: list, online: false })),
        'project_local_hotel',
      ).actions.promote,
    ).toEqual(no('offline'))
    expect(
      byKey(
        projectsModel(input({ local: [halfway], server: list, plan: 'free' })),
        'project_local_hotel',
      ).actions.promote,
    ).toEqual(no('plan'))
  })

  it('is not listed beside the copy it finished into when only the source destroy failed', () => {
    // The survivor is indexed, the source's destroy failed: both entries carry the id. The data
    // is on the server and in the survivor, so the page shows the survivor once and counts once.
    const survivor = local({ dbName: 'project_hotel', name: 'Hotel', projectId: 'hotel' })
    for (const server of [list, undefined]) {
      for (const order of [
        [halfway, survivor],
        [survivor, halfway],
      ]) {
        const model = projectsModel(input({ local: order, server }))
        expect(rows(model).map((row) => row.dbName)).toEqual(['project_hotel'])
        expect(model.ownedCount).toBe(1)
      }
    }
  })

  it('is never an orphan, even when a fresh list does not name it', () => {
    const row = byKey(projectsModel(input({ local: [halfway], server: [] })), 'project_local_hotel')
    expect(row).toMatchObject({ location: 'local', editable: true })
    expect(row.actions.deleteLocal).toEqual(ok)
  })
})

describe('putting a removed project back on the server', () => {
  // Delta is archived, with a copy here: a remnant. Alone, so nothing else fills the limit.
  const delta = local({ dbName: 'project_delta', name: 'Delta', projectId: 'delta' })
  const archived = server('delta', { name: 'Delta', archived: true })
  const restore = (over: Partial<ProjectsInput> = {}) =>
    byKey(
      projectsModel(input({ local: [delta], server: [archived], reportedLimit: 5, ...over })),
      'project_delta',
    ).actions.restore

  it('is offered to the owner, signed in and online, on a plan that syncs, with room', () => {
    expect(restore()).toEqual(ok)
  })

  it('needs this session’s list and a connection', () => {
    expect(restore({ online: false })).toEqual(no('offline'))
    expect(restore({ serverStale: true })).toEqual(no('stale'))
    expect(restore({ session: 'signed-out', serverStale: true })).toEqual(no('signed-out'))
  })

  it('needs a plan that syncs', () => {
    expect(restore({ plan: 'free', reportedLimit: 1 })).toEqual(no('plan'))
  })

  it('needs room under the limit, since the project counts again once it is back', () => {
    const others = [server('p1'), server('p2')]
    expect(restore({ server: [archived, ...others], reportedLimit: 2 })).toEqual(no('limit'))
    expect(restore({ server: [archived, ...others], reportedLimit: 3 })).toEqual(ok)
    expect(restore({ server: [archived, ...others], reportedLimit: -1 })).toEqual(ok)
  })

  it('leaves the owner’s copy editable meanwhile: its edits go up once it is back', () => {
    const row = byKey(
      projectsModel(input({ local: [delta], server: [archived], reportedLimit: 5 })),
      'project_delta',
    )
    expect(row.editable).toBe(true)
  })

  it('leaves a share’s copy read-only: the collaborator’s access went with the archive', () => {
    const shared = server('delta', { archived: true, role: 'write' })
    const row = byKey(
      projectsModel(input({ local: [delta], server: [shared], reportedLimit: 5 })),
      'project_delta',
    )
    expect(row.editable).toBe(false)
    expect(row.actions.rename).toEqual(no('read-only'))
  })

  it('is not offered for a share’s copy: the owner’s plan pays for it', () => {
    const shared = server('delta', { archived: true, role: 'manage' })
    expect(restore({ server: [shared] })).toEqual(na)
  })

  it('is not offered once the server no longer lists it: deleted, or no longer the caller’s', () => {
    expect(restore({ server: [] })).toEqual(na)
  })

  it('is not offered for any other kind of project', () => {
    const model = projectsModel(input({ reportedLimit: 5 }))
    for (const dbName of ['project_local_alpha', 'project_bravo', 'project_charlie']) {
      expect(byKey(model, dbName).actions.restore).toEqual(na)
    }
  })
})

describe('a session not yet known', () => {
  // Until the token exchange answers, the shell does not know whether anybody is signed in.
  // Saying "sign in" to somebody who is would be wrong for that moment; saying "waiting" is not.
  const checking = projectsModel(input({ session: 'checking', serverStale: true }))

  it('allows nothing that needs the server, and says it is waiting', () => {
    const row = byKey(checking, 'project_local_alpha')
    expect(row.actions.promote).toEqual(no('stale'))
    expect(checking.canCreate).toEqual(no('offline-server'))
  })

  it('still opens what is on this device', () => {
    expect(byKey(checking, 'project_local_alpha').actions.open).toEqual(ok)
  })
})

/**
 * Export reads only this device's copy: allowed wherever there is one, for any role, offline and
 * signed out too; never for a row that is only on the server.
 */
describe('exporting a project', () => {
  const halfway = local({ dbName: 'project_local_hotel', name: 'Hotel', projectId: 'hotel' })

  it.each([
    ['a local-only project', 'project_local_alpha', input()],
    ['a synchronized copy', 'project_bravo', input()],
    ['a copy shared for reading', 'project_foxtrot', input()],
    ['the owner’s copy of an archived project', 'project_delta', input()],
    ['a copy the server no longer lists', 'project_bravo', input({ server: [] })],
    [
      'a promotion that stopped half way',
      'project_local_hotel',
      input({ local: [halfway], server: [server('hotel', { name: 'Hotel' })] }),
    ],
    [
      'a copy, offline and signed out',
      'project_bravo',
      input({ online: false, session: 'signed-out', serverStale: true }),
    ],
  ])('is allowed for %s', (_label, dbName, given) => {
    expect(byKey(projectsModel(given), dbName).actions.export).toEqual(ok)
  })

  it.each([
    ['owned', 'project_charlie'],
    ['shared', 'project_echo'],
  ])('downloads a project only on the server first, so needs the server (%s)', (_label, dbName) => {
    expect(byKey(projectsModel(input()), dbName).actions.export).toEqual(ok)
    expect(byKey(projectsModel(input({ online: false })), dbName).actions.export).toEqual(
      no('offline'),
    )
  })
})

describe('the read-only grace after a downgrade (#211, #284)', () => {
  const GRACE = 1_793_000_000
  const DELETE = 1_797_776_000
  /** A Home account of limit 1 over it: Bravo kept writable, Charlie and India read-only. */
  const over = (over: Partial<ProjectsInput> = {}) =>
    projectsModel(
      input({
        local: [
          local({ dbName: 'project_bravo', name: 'Bravo', projectId: 'bravo' }),
          local({ dbName: 'project_charlie', name: 'Charlie', projectId: 'charlie' }),
          local({ dbName: 'project_kilo', name: 'Kilo', projectId: 'kilo', role: 'manage' }),
        ],
        server: [
          server('bravo', { name: 'Bravo' }),
          server('charlie', { name: 'Charlie', readOnly: true, graceUntil: GRACE + 86_400 }),
          server('india', { name: 'India', readOnly: true, graceUntil: GRACE }),
          // Shared with the caller as a manager: its owner downgraded.
          server('kilo', {
            name: 'Kilo',
            role: 'manage',
            owner: { ownerType: 'user', ownerId: 'them' },
            readOnly: true,
            graceUntil: GRACE - 86_400,
          }),
        ],
        reportedLimit: 1,
        ...over,
      }),
    )

  it('says a read-only project is read-only, and until when', () => {
    expect(byKey(over(), 'project_charlie').lifecycle).toEqual({
      state: 'read-only',
      until: GRACE + 86_400,
    })
    expect(byKey(over(), 'project_bravo').lifecycle).toBeUndefined()
  })

  it('opens a read-only project non-editable, for the owner and for everyone it is shared with', () => {
    // The validator refuses every write to it; the page must not invite one.
    expect(byKey(over(), 'project_charlie').editable).toBe(false)
    expect(byKey(over(), 'project_india').editable).toBe(false)
    expect(byKey(over(), 'project_kilo').editable).toBe(false)
    expect(byKey(over(), 'project_bravo').editable).toBe(true)
  })

  it('names the earliest grace end among the owner’s own read-only projects, and how many', () => {
    // Kilo's earlier deadline is its owner's, not the caller's.
    const model = over()
    expect(model.readOnlyCount).toBe(2)
    expect(model.graceUntil).toBe(GRACE)
  })

  it('offers the owner "keep this one active" on a read-only project, whatever the count says', () => {
    // The server decides whether a writable slot is free: it counts only its own projects, and
    // its refusal is explained on the page, so the page does not guess.
    expect(byKey(over(), 'project_charlie').actions.keepActive).toEqual(ok)
    expect(byKey(over(), 'project_bravo').actions.keepActive).toEqual(na)
  })

  it('offers "make read-only" on a writable project only while the owner is over the limit', () => {
    expect(byKey(over(), 'project_bravo').actions.makeReadOnly).toEqual(ok)
    expect(byKey(over(), 'project_charlie').actions.makeReadOnly).toEqual(na)
    // Within the limit nothing is read-only, and the server would answer 409.
    const within = projectsModel(
      input({
        local: [local({ dbName: 'project_bravo', name: 'Bravo', projectId: 'bravo' })],
        server: [server('bravo', { name: 'Bravo' })],
        reportedLimit: 3,
      }),
    )
    expect(byKey(within, 'project_bravo').actions.makeReadOnly).toEqual(na)
  })

  it('offers neither to a manager: which projects stay writable is the owner’s choice', () => {
    const kilo = byKey(over(), 'project_kilo')
    expect(kilo.actions.keepActive).toEqual(na)
    expect(kilo.actions.makeReadOnly).toEqual(na)
    expect(kilo.lifecycle).toEqual({ state: 'read-only', until: GRACE - 86_400 })
  })

  it('needs this session’s list and a connection, like every server action', () => {
    const offline = over({ online: false, serverStale: true })
    expect(byKey(offline, 'project_charlie').actions.keepActive).toEqual(no('offline'))
    expect(byKey(offline, 'project_bravo').actions.makeReadOnly).toEqual(no('offline'))
    const stale = over({ serverStale: true })
    expect(byKey(stale, 'project_charlie').actions.keepActive).toEqual(no('stale'))
  })

  it('refuses "keep this one active" on a plan with no synchronized projects', () => {
    expect(byKey(over({ plan: 'free' }), 'project_charlie').actions.keepActive).toEqual(no('plan'))
  })

  it('reads the facts from a stale list too: a cached read-only project still opens read-only', () => {
    const stale = over({ serverStale: true, online: false })
    expect(byKey(stale, 'project_charlie').editable).toBe(false)
    expect(byKey(stale, 'project_charlie').lifecycle).toEqual({
      state: 'read-only',
      until: GRACE + 86_400,
    })
  })

  it('still counts read-only projects: they are active, and the server counts them', () => {
    expect(over().ownedCount).toBe(3)
    expect(over().overLimit).toBe(true)
  })

  it('says a project the grace archived was archived by the plan, and when it is deleted', () => {
    const model = projectsModel(
      input({
        local: [local({ dbName: 'project_delta', name: 'Delta', projectId: 'delta' })],
        server: [
          server('delta', {
            name: 'Delta',
            archived: true,
            autoArchived: true,
            archivedAt: 1_790_000_000,
            deleteAfter: DELETE,
          }),
        ],
      }),
    )
    expect(byKey(model, 'project_delta').lifecycle).toEqual({
      state: 'auto-archived',
      deleteAfter: DELETE,
    })
  })

  it('lists an auto-archived project with no copy here, so it does not vanish unexplained', () => {
    const model = projectsModel(
      input({
        local: [],
        server: [
          server('golf', { name: 'Golf', archived: true, autoArchived: true, deleteAfter: DELETE }),
          // The owner's own archive with no copy stays off the page, as before.
          server('hotel', { name: 'Hotel', archived: true }),
        ],
      }),
    )
    expect(model.owned.map((row) => row.name)).toEqual(['Golf'])
    const golf = byKey(model, 'project_golf')
    expect(golf).toMatchObject({ location: 'server', archived: true, editable: false })
    expect(golf.lifecycle).toEqual({ state: 'auto-archived', deleteAfter: DELETE })
    // Nothing to open, rename or remove: an upgrade brings it back. Until the server deletes it,
    // it can still be read: downloaded or exported (#421).
    const offered = Object.entries(golf.actions)
      .filter(([, action]) => action.allowed)
      .map(([name]) => name)
    expect(offered).toEqual(['download', 'export'])
    expect(
      Object.entries(golf.actions)
        .filter(([name]) => !offered.includes(name))
        .every(([, action]) => action.reason === 'not-applicable'),
    ).toBe(true)
    // Not counted, and never handed to replication.
    expect(model.ownedCount).toBe(0)
    expect(synchronizedProjects(model)).toEqual([])
  })

  it('reads a project the grace archived only with the server, like any server-only row (#421)', () => {
    const golf = (over: Partial<ProjectsInput>) =>
      byKey(
        projectsModel(
          input({
            local: [],
            server: [server('golf', { archived: true, autoArchived: true })],
            ...over,
          }),
        ),
        'project_golf',
      )
    expect(golf({ online: false }).actions.download).toEqual(no('offline'))
    expect(golf({ online: false }).actions.export).toEqual(no('offline'))
    expect(golf({ serverStale: true }).actions.download).toEqual(no('stale'))
  })

  it('leaves the owner’s own archive as it was: no lifecycle', () => {
    expect(byKey(projectsModel(input()), 'project_delta').lifecycle).toBeUndefined()
  })
})

describe('keep on this device (#398)', () => {
  const free = (over: Partial<ProjectsInput> = {}) =>
    projectsModel(input({ plan: 'free', reportedLimit: 1, ...over }))

  it('is offered for an owned server project on Free, without a warning while nothing is local', () => {
    const model = free({ local: [] })
    expect(byKey(model, 'project_charlie').actions.keep).toEqual(ok)
  })

  it('warns when a project on this device already fills the limit', () => {
    expect(byKey(free(), 'project_charlie').actions.keep).toEqual({
      allowed: true,
      warn: 'over-limit',
    })
  })

  it('is offered for a project the grace has made read-only: that is every one on Free', () => {
    const model = free({ local: [], server: [server('charlie', { readOnly: true })] })
    expect(byKey(model, 'project_charlie').actions.keep).toEqual(ok)
  })

  it('is not offered on a plan that syncs', () => {
    expect(byKey(projectsModel(input()), 'project_charlie').actions.keep).toEqual(na)
  })

  it('is not offered for a share or an archived copy', () => {
    const model = free()
    expect(byKey(model, 'project_echo').actions.keep).toEqual(na)
    expect(byKey(model, 'project_delta').actions.keep).toEqual(na)
  })

  it('is offered for a project the grace archived: the last way to its codes (#421)', () => {
    const hotel = server('hotel', { archived: true, autoArchived: true })
    expect(byKey(free({ local: [], server: [hotel] }), 'project_hotel').actions.keep).toEqual(ok)
    // Only on a plan that does not sync: on Home an upgrade's room brings it back instead.
    const home = projectsModel(input({ local: [], server: [hotel] }))
    expect(byKey(home, 'project_hotel').actions.keep).toEqual(na)
  })

  it('needs this session’s list and a connection, like every server action', () => {
    expect(byKey(free({ online: false }), 'project_charlie').actions.keep).toEqual(no('offline'))
    expect(byKey(free({ serverStale: true }), 'project_charlie').actions.keep).toEqual(no('stale'))
  })

  it('a downloaded copy on Free opens read-only: the server refuses its writes', () => {
    expect(byKey(free(), 'project_bravo').editable).toBe(false)
  })
})

describe('a plan change ahead (#397)', () => {
  const AT = 1_800_000_000
  /** A Home account of four owned server projects, one shared, one archived copy. */
  const home = (over: Partial<ProjectsInput> = {}) =>
    projectsModel(
      input({
        server: [
          server('p1', { name: 'One', keepOnDowngrade: true }),
          server('p2', { name: 'Two', keepOnDowngrade: false }),
          server('p3', { name: 'Three', keepOnDowngrade: true }),
          server('p4', { name: 'Four', keepOnDowngrade: false }),
          server('echo', { role: 'write', owner: { ownerType: 'user', ownerId: 'them' } }),
          server('delta', { archived: true }),
        ],
        // The owner's copy of the archived one is listed; the archive itself is not.
        local: [local({ dbName: 'project_delta', projectId: 'delta', name: 'Delta' })],
        reportedLimit: 5,
        ...over,
      }),
    )

  it('is nothing while no change is scheduled', () => {
    expect(home().pendingChange).toBeUndefined()
  })

  it('counts the owner’s active server projects, and those chosen to stay writable', () => {
    const model = home({ pendingChange: { plan: 'home', at: AT }, planLimits: { home: 3 } })
    expect(model.pendingChange).toEqual({
      plan: 'home',
      at: AT,
      syncs: true,
      limit: 3,
      owned: 4,
      chosen: 2,
      readOnlyAfter: 1,
    })
    expect(byKey(model, 'project_p1').keepOnDowngrade).toBe(true)
    expect(byKey(model, 'project_p2').keepOnDowngrade).toBe(false)
  })

  it('counts a project an unfinished promotion matched once, and no orphan or remnant', () => {
    // p5's promotion created the server project but has not moved this device's copy yet: its
    // row is the local one, and the server project has no row of its own. "gone" is an orphan,
    // "delta" a remnant: neither is an active project on the server.
    const model = home({
      pendingChange: { plan: 'home', at: AT },
      planLimits: { home: 3 },
      server: [
        server('p1', { name: 'One', keepOnDowngrade: true }),
        server('p2', { name: 'Two', keepOnDowngrade: false }),
        server('p3', { name: 'Three', keepOnDowngrade: true }),
        server('p4', { name: 'Four', keepOnDowngrade: false }),
        server('p5', { name: 'Five', keepOnDowngrade: true }),
        server('delta', { archived: true }),
      ],
      local: [
        local({ dbName: 'project_local_five', projectId: 'p5', name: 'Five' }),
        local({ dbName: 'project_gone', projectId: 'gone', name: 'Gone' }),
        local({ dbName: 'project_delta', projectId: 'delta', name: 'Delta' }),
      ],
    })
    expect(byKey(model, 'project_local_five').location).toBe('local')
    expect(model.pendingChange).toMatchObject({ owned: 5, chosen: 3, readOnlyAfter: 2 })
  })

  it('lets the owner change the choice on a project an unfinished promotion matched', () => {
    // Counted among the chosen, so it must be withdrawable: otherwise a full choice could only
    // be changed after the promotion finished. The orphan, not on the server, offers neither.
    const model = home({
      pendingChange: { plan: 'home', at: AT },
      planLimits: { home: 3 },
      server: [
        server('p1', { name: 'One', keepOnDowngrade: true }),
        server('p5', { name: 'Five', keepOnDowngrade: true }),
        server('p6', { name: 'Six', keepOnDowngrade: false }),
      ],
      local: [
        local({ dbName: 'project_local_five', projectId: 'p5', name: 'Five' }),
        local({ dbName: 'project_local_six', projectId: 'p6', name: 'Six' }),
        local({ dbName: 'project_gone', projectId: 'gone', name: 'Gone' }),
      ],
    })
    expect(byKey(model, 'project_local_five').actions.unchooseWritable.allowed).toBe(true)
    expect(byKey(model, 'project_local_six').actions.chooseWritable.allowed).toBe(true)
    expect(byKey(model, 'project_gone').actions.chooseWritable).toEqual(na)
    expect(byKey(model, 'project_gone').actions.unchooseWritable).toEqual(na)
  })

  it('cannot say how many become read-only when /plans named no limit for the new plan', () => {
    const change = home({ pendingChange: { plan: 'home', at: AT } }).pendingChange
    expect(change?.limit).toBeUndefined()
    expect(change?.readOnlyAfter).toBeUndefined()
  })

  it('makes none read-only when the new plan has room, or no limit', () => {
    expect(
      home({ pendingChange: { plan: 'home', at: AT }, planLimits: { home: 10 } }).pendingChange,
    ).toMatchObject({ readOnlyAfter: 0 })
    expect(
      home({ pendingChange: { plan: 'pro', at: AT }, planLimits: { pro: -1 } }).pendingChange,
    ).toMatchObject({ readOnlyAfter: 0 })
  })

  it('makes every server project read-only on a plan that does not sync', () => {
    const model = home({ pendingChange: { plan: 'free', at: AT }, planLimits: { free: 1 } })
    expect(model.pendingChange).toMatchObject({ syncs: false, owned: 4, readOnlyAfter: 4 })
  })

  it('lets the owner choose which active server projects stay writable', () => {
    const model = home({ pendingChange: { plan: 'home', at: AT }, planLimits: { home: 3 } })
    // p2 is not chosen yet: it can be; p1 is: it can be withdrawn.
    expect(byKey(model, 'project_p2').actions.chooseWritable.allowed).toBe(true)
    expect(byKey(model, 'project_p2').actions.unchooseWritable).toEqual(na)
    expect(byKey(model, 'project_p1').actions.chooseWritable).toEqual(na)
    expect(byKey(model, 'project_p1').actions.unchooseWritable.allowed).toBe(true)
    // Not somebody else's project, nor an archived one.
    expect(byKey(model, 'project_echo').actions.chooseWritable).toEqual(na)
    expect(byKey(model, 'project_delta').actions.chooseWritable).toEqual(na)
  })

  it('refuses choosing more projects than the new plan includes', () => {
    const model = home({ pendingChange: { plan: 'home', at: AT }, planLimits: { home: 2 } })
    expect(byKey(model, 'project_p2').actions.chooseWritable).toEqual({
      allowed: false,
      reason: 'limit',
    })
    // Withdrawing a choice is always possible: it frees a place.
    expect(byKey(model, 'project_p1').actions.unchooseWritable.allowed).toBe(true)
  })

  it('offers no choice without a change ahead, or before a change to a plan that does not sync', () => {
    expect(byKey(home(), 'project_p2').actions.chooseWritable).toEqual(na)
    expect(
      byKey(home({ pendingChange: { plan: 'free', at: AT } }), 'project_p2').actions.chooseWritable,
    ).toEqual(na)
  })

  it('offers no choice while the backend does not report it (older than backend PR #111)', () => {
    const old = projectsModel(
      input({
        server: [server('p1', { name: 'One' })],
        reportedLimit: 5,
        pendingChange: { plan: 'home', at: AT },
        planLimits: { home: 3 },
      }),
    )
    expect(byKey(old, 'project_p1').actions.chooseWritable).toEqual(na)
    expect(byKey(old, 'project_p1').actions.unchooseWritable).toEqual(na)
    expect(byKey(old, 'project_p1').keepOnDowngrade).toBe(false)
    // The notice still counts what it can.
    expect(old.pendingChange).toMatchObject({ owned: 1, chosen: 0, readOnlyAfter: 0 })
  })

  it('needs the server to choose', () => {
    const model = home({
      pendingChange: { plan: 'home', at: AT },
      planLimits: { home: 3 },
      online: false,
    })
    expect(byKey(model, 'project_p2').actions.chooseWritable).toEqual({
      allowed: false,
      reason: 'offline',
    })
  })

  it('offers Keep on this device before a change to a plan that does not sync', () => {
    const toFree = home({ pendingChange: { plan: 'free', at: AT } })
    expect(byKey(toFree, 'project_p2').actions.keep.allowed).toBe(true)
    expect(byKey(toFree, 'project_echo').actions.keep).toEqual(na)
    // Not before a change to another plan that syncs.
    expect(
      byKey(home({ pendingChange: { plan: 'home', at: AT } }), 'project_p2').actions.keep,
    ).toEqual(na)
  })
})

describe('handing a project over (#399)', () => {
  const owned = (plan: Plan, over: Partial<ProjectsInput> = {}) =>
    projectsModel(
      input({
        plan,
        reportedLimit: -1,
        local: [],
        server: [
          server('p1', { name: 'One' }),
          server('echo', { role: 'write', owner: { ownerType: 'user', ownerId: 'them' } }),
        ],
        ...over,
      }),
    )

  it('is the owner’s on Pro, for a project on the server', () => {
    expect(byKey(owned('pro'), 'project_p1').actions.transfer).toEqual(ok)
    expect(byKey(owned('pro'), 'project_echo').actions.transfer).toEqual(na)
  })

  it('is shown locked below Pro, the plan its reason', () => {
    expect(byKey(owned('home'), 'project_p1').actions.transfer).toEqual(no('plan'))
    expect(byKey(owned('free'), 'project_p1').actions.transfer).toEqual(no('plan'))
  })

  it('needs the server', () => {
    expect(byKey(owned('pro', { online: false }), 'project_p1').actions.transfer).toEqual(
      no('offline'),
    )
  })

  it('means nothing for a project only on this device', () => {
    const model = owned('pro', { local: [local({ dbName: 'project_local_a' })], server: [] })
    expect(byKey(model, 'project_local_a').actions.transfer).toEqual(na)
  })
})

describe('the slots a plan shows, and the ones an upgrade would unlock (#388)', () => {
  /** A free account with `owned` local projects and the published limits, if any. */
  const free = (owned: number, over: Partial<ProjectsInput> = {}) =>
    projectsModel(
      input({
        plan: 'free',
        reportedLimit: 1,
        server: [],
        local: Array.from({ length: owned }, (_, i) =>
          local({ dbName: `project_local_${i}`, name: `P${i}` }),
        ),
        ...over,
      }),
    )

  it('free with Home at 3: one project and two locked slots', () => {
    const model = free(1, { planLimits: { free: 1, home: 3, pro: -1 } })
    expect(model.owned).toHaveLength(1)
    expect(model.emptySlots).toBe(0)
    expect(model.lockedSlots).toBe(2)
  })

  it('free with Home at 5: four locked slots, never the literal 3 (ADR 0020)', () => {
    expect(free(1, { planLimits: { home: 5 } }).lockedSlots).toBe(4)
  })

  it('free with no project yet: the create slot, then the locked ones', () => {
    const model = free(0, { planLimits: { home: 3 } })
    expect(model.emptySlots).toBe(1)
    expect(model.lockedSlots).toBe(2)
  })

  it('shows no locked slot when the matrix is unknown: nothing is guessed', () => {
    expect(free(1).lockedSlots).toBe(0)
    expect(free(1, { planLimits: { free: 1 } }).lockedSlots).toBe(0)
  })

  it('shows one locked slot for an unlimited next plan, never an unbounded list', () => {
    expect(free(1, { planLimits: { home: -1 } }).lockedSlots).toBe(1)
  })

  it('shows none when the next plan gives no more than the account has', () => {
    expect(free(1, { reportedLimit: 3, planLimits: { home: 3 } }).lockedSlots).toBe(0)
    // Over the limit after a downgrade: every owned project is shown, and only the rest lock.
    expect(free(4, { planLimits: { home: 5 } })).toMatchObject({ emptySlots: 0, lockedSlots: 1 })
  })

  it('gives Home its empty slots up to its own limit and locks nothing (Pro keeps its table)', () => {
    const home = projectsModel(
      input({ plan: 'home', reportedLimit: 3, server: [], local: [], planLimits: { pro: -1 } }),
    )
    expect(home).toMatchObject({ emptySlots: 3, lockedSlots: 0 })
    const unlimited = projectsModel(
      input({ plan: 'home', reportedLimit: -1, server: [], local: [] }),
    )
    expect(unlimited.emptySlots).toBe(1)
  })
})

describe('sharing a project (#415)', () => {
  const model = (over: Partial<ProjectsInput> = {}) =>
    projectsModel(
      input({
        plan: 'home',
        reportedLimit: 5,
        local: [],
        server: [
          server('p1', { name: 'One' }),
          server('mgr', { role: 'manage', owner: { ownerType: 'user', ownerId: 'them' } }),
          server('rd', { role: 'read', owner: { ownerType: 'user', ownerId: 'them' } }),
        ],
        ...over,
      }),
    )

  it('is the owner’s and a manager’s, and not offered to a reader', () => {
    expect(byKey(model(), 'project_p1').actions.share).toEqual(ok)
    expect(byKey(model(), 'project_mgr').actions.share).toEqual(ok)
    expect(byKey(model(), 'project_rd').actions.share).toEqual(na)
  })

  it('needs the server', () => {
    expect(byKey(model({ online: false }), 'project_p1').actions.share).toEqual(no('offline'))
  })
})

describe('kept copies following their server projects (#429)', () => {
  const kept = (dbName: string, from: string, account = 'me') =>
    local({ dbName, account, keptFrom: { projectId: from, dbName: `project_${from}` } })

  it('pulls while the server project takes edits, and pulls a last time once it does not', () => {
    const entries = [
      kept('project_local_a', 'a'),
      kept('project_local_b', 'b'),
      kept('project_local_c', 'c'),
      kept('project_local_d', 'd'),
    ]
    const fresh = [
      server('a'),
      server('b', { readOnly: true, graceUntil: 1_800_000_000 }),
      server('c', { archived: true }),
      // Transferred away since: no longer the owner's to follow.
      server('d', { role: 'manage' }),
    ]

    expect(keptCopySteps(entries, fresh, 'me')).toEqual([
      { dbName: 'project_local_a', step: 'pull' },
      { dbName: 'project_local_b', step: 'final' },
      { dbName: 'project_local_c', step: 'final' },
      { dbName: 'project_local_d', step: 'final' },
    ])
  })

  it('unlinks a copy whose server project the fresh list no longer names', () => {
    expect(keptCopySteps([kept('project_local_a', 'gone')], [server('a')], 'me')).toEqual([
      { dbName: 'project_local_a', step: 'unlink' },
    ])
  })

  it('leaves alone an unlinked project and another account’s copy', () => {
    const entries = [
      local({ dbName: 'project_local_plain', account: 'me' }),
      kept('project_local_theirs', 'a', 'someone-else'),
    ]

    expect(keptCopySteps(entries, [server('a')], 'me')).toEqual([])
  })

  it('marks the linked local row as following, and nothing else', () => {
    const model = projectsModel(
      input({
        local: [...LOCAL, kept('project_local_kept', 'charlie')],
        plan: 'free',
      }),
    )

    expect(byKey(model, 'project_local_kept').follows).toBe(true)
    // Not matched to the server project it follows: that stays a row of its own.
    expect(byKey(model, 'project_charlie').location).toBe('server')
    expect(
      rows(model)
        .filter((row) => row.follows)
        .map((row) => row.dbName),
    ).toEqual(['project_local_kept'])
  })

  it('does not promise following for a copy no account stamped, which is never followed', () => {
    const { account: _none, ...unstamped } = kept('project_local_kept', 'charlie')
    const model = projectsModel(input({ local: [...LOCAL, unstamped], plan: 'free' }))

    expect(byKey(model, 'project_local_kept').follows).toBe(false)
  })
})
