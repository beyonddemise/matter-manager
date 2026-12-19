import PouchDB from 'pouchdb-browser'
import { afterEach, describe, expect, it } from 'vitest'
import { projectRepositories } from '../../src/data/index.js'
import { encodeBase64 } from '../../src/domain/crypto/base64.js'
import { decryptField, deriveKid, encryptField } from '../../src/domain/crypto/envelope.js'
import {
  ESCROW_KEY_DOCUMENT_ID,
  projectKeyDocumentId,
  projectKeyRange,
} from '../../src/domain/documents/keys.js'
import { PROJECT_DOCUMENT_ID } from '../../src/domain/documents/project.js'
import { followedByKeptCopy } from '../../src/ui/composition.js'
import { withDestroyLock } from '../../src/ui/db/db-lock.js'
import { ensureDeviceKey } from '../../src/ui/db/device-key.js'
import { createProjectKeys, fieldCipher, unlockProject } from '../../src/ui/db/keyring.js'
import {
  localDatabase,
  localProfileCache,
  PROJECT_DATABASE_NAME,
  projectDatabase,
  rawDatabase,
  removeLocalDatabases,
} from '../../src/ui/db/project-database.js'
import type { EscrowKeyInfo } from '../../src/ui/escrow-client.js'
import {
  type AccountSources,
  adoptLegacyCatalogue,
  claimUnstampedProjects,
  createLocalProject,
  destroyLocalProject,
  detachServerCopy,
  indexServerProject,
  type KeptCopyPull,
  localProjectDefaults,
  pullKeptChanges,
  renameLocalProject,
  resolveAccount,
  setLocalClient,
  unlinkKeptCopy,
} from '../../src/ui/local-projects.js'
import type { Profile } from '../../src/ui/profile.js'
import { projectActionRunning } from '../../src/ui/project-busy.js'
import { ProjectCreationError } from '../../src/ui/projects.js'
import { pullOnce } from '../../src/ui/sync/replication.js'
import { pouchRefreshTokenStore } from '../../src/ui/tokens.js'

/** Whether a database holds any document, opened fresh so no memoised handle can answer. */
async function documentCount(name: string): Promise<number> {
  const database = new PouchDB(name)
  try {
    return (await database.info()).doc_count
  } finally {
    await database.close()
  }
}

const device = (id: string) => ({
  _id: id,
  type: 'device' as const,
  name: 'Kitchen lamp',
  room: 'Kitchen',
  manualCode: '34970112332',
  installedAt: '2026-08-26',
  addedAt: '2026-08-26T09:00:00.000Z',
  disabled: false,
  remarks: [],
})

afterEach(async () => {
  await removeLocalDatabases({ includeLocalCatalogue: true }).catch(() => undefined)
})

describe('local projects', () => {
  it('creates a database with a project document and an index entry', async () => {
    const entry = await createLocalProject({ name: 'Musterstraße 12', client: 'Acme' })

    expect(entry.dbName).toMatch(/^project_local_[0-9a-f-]{36}$/)
    expect(await rawDatabase(entry.dbName).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      type: 'project',
      name: 'Musterstraße 12',
      client: 'Acme',
    })
    expect(await localProfileCache().readLocalProjects()).toEqual([entry])
  })

  it('renames and sets the client in both places', async () => {
    const { dbName } = await createLocalProject({ name: 'Old' })

    await renameLocalProject(dbName, 'New')
    await setLocalClient(dbName, 'Acme')
    expect(await rawDatabase(dbName).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      name: 'New',
      client: 'Acme',
    })
    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName, name: 'New', client: 'Acme' },
    ])

    await setLocalClient(dbName, undefined)
    const document = await rawDatabase(dbName).get(PROJECT_DOCUMENT_ID)
    expect('client' in document).toBe(false)
    expect((await localProfileCache().readLocalProjects())[0]).not.toHaveProperty('client')
  })

  it('re-reads and writes again when another writer moved the project document first', async () => {
    // A revision race: between this write's read and its put, another writer (a second tab,
    // replication) changes the document, so the put is refused with a 409 and must be retried
    // from a fresh read rather than reported as a failure.
    const { dbName } = await createLocalProject({ name: 'Old' })
    const database = rawDatabase(dbName)
    let raced = false
    const racing = Object.create(database) as PouchDB.Database
    racing.put = (async (doc: PouchDB.Core.PutDocument<object>) => {
      if (!raced) {
        raced = true
        const current = await database.get(PROJECT_DOCUMENT_ID)
        await database.put({ ...current, name: 'Elsewhere' })
      }
      return database.put(doc)
    }) as never

    await renameLocalProject(dbName, 'New', { ...localProjectDefaults, database: () => racing })

    expect(raced).toBe(true)
    expect(await database.get(PROJECT_DOCUMENT_ID)).toMatchObject({ name: 'New' })
  })

  it('destroys the database, the handle and the entry', async () => {
    const { dbName } = await createLocalProject({ name: 'Doomed' })

    await destroyLocalProject(dbName)

    expect(await localProfileCache().readLocalProjects()).toEqual([])
    expect(await documentCount(dbName)).toBe(0)
    // A fresh handle, not a destroyed one.
    await expect(rawDatabase(dbName).info()).resolves.toMatchObject({ doc_count: 0 })
  })
})

describe('creating a local project holds the busy registry (#389)', () => {
  it('from the first step to the index entry, so nothing reads the gap as an empty index', async () => {
    // The account's default project is made only while no project action runs: a creation in
    // flight, its entry not yet indexed, must not look like a device with no project.
    const creating = createLocalProject({ name: 'Mine' })
    expect(projectActionRunning()).toBe(true)

    await creating

    expect(projectActionRunning()).toBe(false)
  })

  it('lets go when the creation fails', async () => {
    const failing = createLocalProject(
      { name: 'Mine' },
      {
        ...localProjectDefaults,
        account: async () => {
          throw new ProjectCreationError('unreachable')
        },
      },
    )
    expect(projectActionRunning()).toBe(true)
    await expect(failing).rejects.toThrow()
    expect(projectActionRunning()).toBe(false)
  })
})

describe('indexing a copy of a server project', () => {
  const server = {
    projectId: 'p7',
    dbName: 'project_p7',
    name: 'Musterstraße 12',
    client: 'Acme',
    role: 'owner' as const,
  }

  it('lists it under its server database name, with its id and role', async () => {
    await indexServerProject(server)

    expect(await localProfileCache().readLocalProjects()).toEqual([
      expect.objectContaining({
        dbName: 'project_p7',
        name: 'Musterstraße 12',
        client: 'Acme',
        projectId: 'p7',
        role: 'owner',
      }),
    ])
  })

  it('writes nothing into the database, whose project document the service owns', async () => {
    await indexServerProject(server)

    expect(await documentCount('project_p7')).toBe(0)
  })

  it('keeps when it was first known, and drops a client the server no longer has', async () => {
    await indexServerProject(server)
    const [first] = await localProfileCache().readLocalProjects()
    const { client: _cleared, ...renamed } = { ...server, name: 'Neu' }

    await indexServerProject(renamed)

    const [entry] = await localProfileCache().readLocalProjects()
    expect(entry).toEqual({ ...first, name: 'Neu', client: undefined })
    expect(entry !== undefined && 'client' in entry).toBe(false)
  })
})

describe('detaching an orphaned copy (#290)', () => {
  /** A copy of a server project the server has since hard-deleted, with data worth keeping. */
  const orphan = async () => {
    await indexServerProject({
      projectId: 'p1',
      dbName: 'project_p1',
      name: 'Beta',
      client: 'Acme',
      role: 'owner',
    })
    const source = rawDatabase('project_p1')
    // As replication left it: the service's project document points at its server database.
    await source.put({
      _id: PROJECT_DOCUMENT_ID,
      type: 'project',
      name: 'Beta',
      client: 'Acme',
      serverDb: 'project_p1',
    })
    await source.put(device('device:one'))
    return source
  }

  it('moves the data into a new local-only database and lists it as a local project', async () => {
    await orphan()

    const entry = await detachServerCopy('project_p1')

    if (entry === undefined) throw new Error('the detach yielded, with no other tab around')
    expect(entry).toMatchObject({ name: 'Beta', client: 'Acme' })
    expect(entry.dbName).toMatch(/^project_local_[0-9a-f-]{36}$/)
    expect(entry.projectId).toBeUndefined()
    expect(entry.role).toBeUndefined()
    expect(await localProfileCache().readLocalProjects()).toEqual([entry])
    // The data travelled; the pointer at the server database did not.
    const copy = rawDatabase(entry.dbName)
    await expect(copy.get('device:one')).resolves.toMatchObject({ name: 'Kitchen lamp' })
    const document = await copy.get(PROJECT_DOCUMENT_ID)
    expect(document).toMatchObject({ type: 'project', name: 'Beta', client: 'Acme' })
    expect('serverDb' in document).toBe(false)
    // Only once everything was provably in the copy was the source destroyed.
    expect(await documentCount('project_p1')).toBe(0)
  })

  it('keys a copy that had no keys, sealing its codes, so the kept project takes secret writes', async () => {
    await orphan()

    const entry = await detachServerCopy('project_p1')

    if (entry === undefined) throw new Error('the detach yielded, with no other tab around')
    const copy = rawDatabase(entry.dbName)
    const dek = await unlockProject(copy)
    if (dek === null) throw new Error('the kept copy has no key for this device')
    const raw = (await copy.get('device:one')) as unknown as { manualCode?: string }
    expect(raw.manualCode).not.toBe('34970112332')
    expect(await decryptField(dek, 'device:one', 'manualCode', raw.manualCode ?? '')).toBe(
      '34970112332',
    )
  })

  it('keeps the keys a copy already has, minting none beside them', async () => {
    const source = await orphan()
    await createProjectKeys(source, null)
    const keyIds = async (database: PouchDB.Database) =>
      (await database.allDocs(projectKeyRange())).rows.map((row) => row.id)
    const before = await keyIds(source)

    const entry = await detachServerCopy('project_p1')

    if (entry === undefined) throw new Error('the detach yielded, with no other tab around')
    expect(await keyIds(rawDatabase(entry.dbName))).toEqual(before)
  })

  it('copies again what lands while the copy runs, so nothing is destroyed unsent', async () => {
    const source = await orphan()
    const racing = Object.create(source) as PouchDB.Database
    let raced = false
    // An own property: on the PouchDB prototype `replicate` is a getter, so plain assignment
    // through the prototype chain is refused.
    Object.defineProperty(racing, 'replicate', {
      value: {
        to: async (target: never, options: never) => {
          const result = await source.replicate.to(target, options)
          if (!raced) {
            raced = true
            await source.put(device('device:late'))
          }
          return result
        },
      },
    })

    const entry = await detachServerCopy('project_p1', {
      ...localProjectDefaults,
      database: (dbName) => (dbName === 'project_p1' ? racing : rawDatabase(dbName)),
    })

    expect(raced).toBe(true)
    if (entry === undefined) throw new Error('the detach yielded, with no other tab around')
    await expect(rawDatabase(entry.dbName).get('device:late')).resolves.toMatchObject({
      type: 'device',
    })
    expect(await documentCount('project_p1')).toBe(0)
  })

  it('yields, leaving no trace, when another tab detached first', async () => {
    const source = await orphan()
    const racing = Object.create(source) as PouchDB.Database
    Object.defineProperty(racing, 'replicate', {
      value: {
        to: async (target: never, options: never) => {
          // Another tab finished its detach while this one was copying: the entry is gone.
          await localProfileCache().removeLocalProject('project_p1')
          return source.replicate.to(target, options)
        },
      },
    })

    const entry = await detachServerCopy('project_p1', {
      ...localProjectDefaults,
      database: (dbName) => (dbName === 'project_p1' ? racing : rawDatabase(dbName)),
      uuid: () => 'fixed',
    })

    expect(entry).toBeUndefined()
    // Its half copy is gone, and the source — the other tab's to destroy — was not touched.
    expect(await localProfileCache().readLocalProjects()).toEqual([])
    expect(await documentCount('project_local_fixed')).toBe(0)
    expect(await documentCount('project_p1')).toBe(2)
  })
})

describe('whose copy an entry is', () => {
  const profile = { sub: 'google|1', plan: 'free' as const, fetchedAt: '2026-10-16T08:00:00.000Z' }

  /** Signed in as `resolveAccount` sees it: a stored refresh token and the cached profile. */
  async function signIn(): Promise<void> {
    await pouchRefreshTokenStore(localDatabase()).write('refresh-token')
    await localProfileCache().writeProfile(profile)
  }

  it('stamps a created project with the signed-in account', async () => {
    await signIn()

    const entry = await createLocalProject({ name: 'Mine' })

    expect(entry.account).toBe('google|1')
    expect(await localProfileCache().readLocalProjects()).toMatchObject([{ account: 'google|1' }])
  })

  it('leaves a project created signed out unstamped', async () => {
    const entry = await createLocalProject({ name: 'Device' })

    expect(entry.account).toBeUndefined()
  })

  it('stamps an indexed server copy', async () => {
    await signIn()

    await indexServerProject({ projectId: 'p7', dbName: 'project_p7', name: 'Beta', role: 'owner' })

    expect(await localProfileCache().readLocalProjects()).toMatchObject([{ account: 'google|1' }])
  })

  it('never adopts on a rename: an unstamped entry stays unstamped', async () => {
    const { dbName } = await createLocalProject({ name: 'Old' })
    await signIn()

    await renameLocalProject(dbName, 'New')
    await setLocalClient(dbName, 'Acme')

    const [entry] = await localProfileCache().readLocalProjects()
    expect(entry?.name).toBe('New')
    expect(entry?.account).toBeUndefined()
  })
})

describe('claiming what nobody’s account put here (#391)', () => {
  const profile = { sub: 'google|1', plan: 'free' as const, fetchedAt: '2026-12-18T08:00:00.000Z' }
  const at = '2026-12-18T08:00:00.000Z'

  /** An unstamped local-only project, another account's, an unstamped copy and the catalogue. */
  async function seed(): Promise<void> {
    const cache = localProfileCache()
    await cache.addLocalProject({ dbName: 'project_local_a', name: 'Device', createdAt: at })
    await cache.addLocalProject({ dbName: PROJECT_DATABASE_NAME, name: 'Catalogue', createdAt: at })
    await cache.addLocalProject({
      dbName: 'project_local_b',
      name: 'Theirs',
      account: 'github|2',
      createdAt: at,
    })
    await cache.addLocalProject({
      dbName: 'project_p1',
      name: 'Copy',
      projectId: 'p1',
      createdAt: at,
    })
  }

  /** A refresh token as the server mints it: a JWT whose `sub` is the account's (unsigned here). */
  const tokenFor = (sub: string) =>
    `e30.${btoa(JSON.stringify({ sub })).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}.sig`

  const accounts = async () =>
    Object.fromEntries(
      (await localProfileCache().readLocalProjects()).map((entry) => [entry.dbName, entry.account]),
    )

  it('stamps every unstamped local-only project for the signed-in account', async () => {
    await seed()
    await pouchRefreshTokenStore(localDatabase()).write(tokenFor('google|1'))
    await localProfileCache().writeProfile(profile)

    await claimUnstampedProjects()

    expect(await accounts()).toEqual({
      project_local: 'google|1',
      project_local_a: 'google|1',
      // Somebody else's stays theirs.
      project_local_b: 'github|2',
      // A downloaded copy is not this account's to claim: whose it is, the server says.
      project_p1: undefined,
    })
  })

  it('claims nothing while the account is not known yet: the profile may be the last one’s', async () => {
    await seed()
    await pouchRefreshTokenStore(localDatabase()).write(tokenFor('google|1'))

    await claimUnstampedProjects()

    expect((await accounts()).project_local_a).toBeUndefined()
  })

  it('claims nothing when the cached profile is not the stored token’s account', async () => {
    // Another tab signed in as somebody else, and the last account's profile survived (its
    // forgetting failed, or a stale tab cached it again): the stamp would be the wrong one.
    await seed()
    await pouchRefreshTokenStore(localDatabase()).write(tokenFor('github|2'))
    await localProfileCache().writeProfile(profile)

    await claimUnstampedProjects()

    expect((await accounts()).project_local_a).toBeUndefined()
  })

  it('claims nothing signed out, even with a profile still cached', async () => {
    await seed()
    await localProfileCache().writeProfile(profile)

    await claimUnstampedProjects()

    expect((await accounts()).project_local_a).toBeUndefined()
  })
})

describe('a new credential forgets whose profile was cached', () => {
  // Every way in - email, passkey, and the Google and GitHub redirects, whose first token
  // exchange stores the cookie's token - ends by storing a refresh token. A different one may
  // be somebody else's (an expired session keeps local data), so the cached profile goes with
  // the old token, before the new one is stored.
  const previous = { sub: 'google|previous', fetchedAt: '2026-10-16T08:00:00.000Z' }

  it('forgets the cached profile when a different token is stored', async () => {
    const store = pouchRefreshTokenStore(localDatabase())
    await store.write('token-a')
    await localProfileCache().writeProfile(previous)

    await store.write('token-b')

    expect(await localProfileCache().readProfile()).toBeUndefined()
    expect(await store.read()).toBe('token-b')
  })

  it('keeps it when the same token is stored again, as every refresh does', async () => {
    const store = pouchRefreshTokenStore(localDatabase())
    await store.write('token-a')
    await localProfileCache().writeProfile(previous)

    await store.write('token-a')

    expect(await localProfileCache().readProfile()).toMatchObject({ sub: 'google|previous' })
  })

  it('forgets a profile left from before any token was stored', async () => {
    await localProfileCache().writeProfile(previous)

    await pouchRefreshTokenStore(localDatabase()).write('token-a')

    expect(await localProfileCache().readProfile()).toBeUndefined()
  })
})

describe('resolving the account to stamp', () => {
  const fetched: Profile = {
    sub: 'google|2',
    email: 'a@example.com',
    displayName: 'A',
    locale: 'auto',
    plan: 'free',
    projectLimit: 1,
  }

  /** Sources for `resolveAccount`, each overridable; by default signed in with nothing cached. */
  function sources(overrides: Partial<AccountSources> = {}) {
    const remembered: Profile[] = []
    const all: AccountSources = {
      cachedSub: async () => undefined,
      signedIn: async () => true,
      fetchProfile: async () => fetched,
      remember: async (profile) => {
        remembered.push(profile)
      },
      ...overrides,
    }
    return { all, remembered }
  }

  it('uses the cached profile without asking the server', async () => {
    const { all } = sources({
      cachedSub: async () => 'google|1',
      fetchProfile: () => Promise.reject(new Error('must not be asked')),
    })

    expect(await resolveAccount(all)).toBe('google|1')
  })

  it('ignores a profile left cached after signing out', async () => {
    const { all } = sources({ cachedSub: async () => 'google|1', signedIn: async () => false })

    expect(await resolveAccount(all)).toBeUndefined()
  })

  it('answers undefined when signed out, without asking the server', async () => {
    const { all } = sources({
      signedIn: async () => false,
      fetchProfile: () => Promise.reject(new Error('must not be asked')),
    })

    expect(await resolveAccount(all)).toBeUndefined()
  })

  it('fetches and caches the profile when signed in before it was cached', async () => {
    const { all, remembered } = sources()

    expect(await resolveAccount(all)).toBe('google|2')
    expect(remembered).toEqual([fetched])
  })

  it('treats an unreadable cache like an empty one', async () => {
    const { all } = sources({ cachedSub: () => Promise.reject(new Error('unreadable')) })

    expect(await resolveAccount(all)).toBe('google|2')
  })

  it('still stamps when the fetched profile cannot be cached', async () => {
    const { all } = sources({ remember: () => Promise.reject(new Error('full')) })

    expect(await resolveAccount(all)).toBe('google|2')
  })

  it('refuses, rather than leave the entry unstamped, when signed in and the server fails', async () => {
    const { all } = sources({ fetchProfile: () => Promise.reject(new TypeError('offline')) })

    await expect(resolveAccount(all)).rejects.toThrow(ProjectCreationError)
  })

  it('refuses when signed in but no access token is held yet', async () => {
    const { all } = sources({ fetchProfile: async () => undefined })

    await expect(resolveAccount(all)).rejects.toMatchObject({ reason: 'unreachable' })
  })

  it('creates nothing when the account cannot be resolved', async () => {
    const before = await localProfileCache().readLocalProjects()

    await expect(
      createLocalProject(
        { name: 'Orphan' },
        {
          ...localProjectDefaults,
          account: () => Promise.reject(new ProjectCreationError('unreachable')),
        },
      ),
    ).rejects.toThrow(ProjectCreationError)
    expect(await localProfileCache().readLocalProjects()).toEqual(before)
  })

  it('still indexes a server copy the server already holds when the account is unknown', async () => {
    await indexServerProject(
      { projectId: 'p8', dbName: 'project_p8', name: 'Gamma', role: 'owner' },
      {
        ...localProjectDefaults,
        account: () => Promise.reject(new ProjectCreationError('unreachable')),
      },
    )

    expect(await localProfileCache().readLocalProjects()).toMatchObject([{ dbName: 'project_p8' }])
  })
})

describe('adopting the legacy catalogue', () => {
  it('names it and indexes it, keeping its devices', async () => {
    await projectDatabase().devices.save(device('device:lamp'))

    await adoptLegacyCatalogue('My home')

    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName: PROJECT_DATABASE_NAME, name: 'My home' },
    ])
    expect(await projectDatabase().devices.list()).toMatchObject([
      { _id: 'device:lamp', name: 'Kitchen lamp', manualCode: '34970112332' },
    ])
    expect(await rawDatabase(PROJECT_DATABASE_NAME).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      name: 'My home',
    })
  })

  it('is idempotent and never renames', async () => {
    await projectDatabase().devices.save(device('device:lamp'))
    await adoptLegacyCatalogue('First')
    await adoptLegacyCatalogue('Second')

    expect(await localProfileCache().readLocalProjects()).toMatchObject([{ name: 'First' }])
    expect(await rawDatabase(PROJECT_DATABASE_NAME).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      name: 'First',
    })
  })
})

describe('adopting the legacy catalogue under the default name (#389)', () => {
  it('names a catalogue an earlier build adopted without a name, now that nothing asks', async () => {
    await adoptLegacyCatalogue('')
    expect(await localProfileCache().readLocalProjects()).toMatchObject([{ name: '' }])

    await adoptLegacyCatalogue('My SmartHome')

    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName: PROJECT_DATABASE_NAME, name: 'My SmartHome' },
    ])
    expect(await rawDatabase(PROJECT_DATABASE_NAME).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      name: 'My SmartHome',
    })
  })

  it('names one an earlier build wrote nameless but never indexed: it crashed in between', async () => {
    // The project document, then the index entry: a run that died between the two left the
    // document's blank name behind, and the retry must not carry it into the index.
    await adoptLegacyCatalogue('')
    await localProfileCache().removeLocalProject(PROJECT_DATABASE_NAME)

    await adoptLegacyCatalogue('My SmartHome')

    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName: PROJECT_DATABASE_NAME, name: 'My SmartHome' },
    ])
    expect(await rawDatabase(PROJECT_DATABASE_NAME).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      name: 'My SmartHome',
    })
  })

  it('leaves an empty catalogue alone when told to, for the signed-in default to replace', async () => {
    await adoptLegacyCatalogue('My SmartHome', localProjectDefaults, { adoptEmpty: false })

    expect(await localProfileCache().readLocalProjects()).toEqual([])
  })

  it('still adopts one holding devices when told to leave an empty one: data is never left out', async () => {
    await projectDatabase().devices.save(device('device:lamp'))

    await adoptLegacyCatalogue('My SmartHome', localProjectDefaults, { adoptEmpty: false })

    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName: PROJECT_DATABASE_NAME, name: 'My SmartHome' },
    ])
  })
})

describe('adopting the legacy catalogue keys and encrypts it (#331)', () => {
  const PAYLOAD = 'MT:Y.K9042C00KA0648G00'

  /** A catalogue device as a pre-encryption build stored it: both codes in plaintext. */
  const legacy = (id: string) => ({
    ...device(id),
    payload: PAYLOAD,
    updatedAt: '2026-08-26T09:00:00.000Z',
  })

  /** The stored (raw, undecrypted) form of a catalogue document. */
  const stored = async (id: string) =>
    (await rawDatabase(PROJECT_DATABASE_NAME).get(id)) as unknown as {
      _rev: string
      payload?: string
      manualCode?: string
      updatedAt?: string
    }

  /** Every `key:*` document in the catalogue. */
  const keyDocuments = async () =>
    (await rawDatabase(PROJECT_DATABASE_NAME).allDocs({ ...projectKeyRange(), include_docs: true }))
      .rows

  /** This device's DEK for the catalogue, failing loudly when there is none. */
  const catalogueDek = async () => {
    const dek = await unlockProject(rawDatabase(PROJECT_DATABASE_NAME))
    if (dek === null) throw new Error('the catalogue has no key for this device')
    return dek
  }

  /** Caches an escrow public key in `mm-local`, as escrow startup would. */
  async function cacheEscrowKey(): Promise<EscrowKeyInfo> {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSA-OAEP',
        modulusLength: 2048,
        publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
        hash: 'SHA-256',
      },
      false,
      ['wrapKey', 'unwrapKey'],
    )
    const publicKey = encodeBase64(
      new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)),
    )
    const info = { kid: await deriveKid(publicKey), alg: 'RSA-OAEP-256', publicKey }
    await localProfileCache().writeEscrowKey({ ...info, fetchedAt: '2026-10-28T08:00:00.000Z' })
    return info
  }

  it('mints key:<own kid> and, with the escrow key cached, key:escrow', async () => {
    const escrow = await cacheEscrowKey()
    await rawDatabase(PROJECT_DATABASE_NAME).put(legacy('device:lamp'))

    await adoptLegacyCatalogue('Home')

    const ids = (await keyDocuments()).map((row) => row.id).sort()
    expect(ids).toEqual(
      [ESCROW_KEY_DOCUMENT_ID, projectKeyDocumentId((await ensureDeviceKey()).kid)].sort(),
    )
    expect(await rawDatabase(PROJECT_DATABASE_NAME).get(ESCROW_KEY_DOCUMENT_ID)).toMatchObject({
      kid: escrow.kid,
    })
  })

  it('mints only key:<own kid> when no escrow key is cached', async () => {
    await rawDatabase(PROJECT_DATABASE_NAME).put(legacy('device:lamp'))

    await adoptLegacyCatalogue('Home')

    expect((await keyDocuments()).map((row) => row.id)).toEqual([
      projectKeyDocumentId((await ensureDeviceKey()).kid),
    ])
  })

  it('keys an empty first-run catalogue too, so the first device saved is encrypted', async () => {
    await adoptLegacyCatalogue('')

    expect(await keyDocuments()).toHaveLength(1)
    await projectDatabase().devices.save(device('device:new'))
    expect((await stored('device:new')).manualCode).toMatch(/^enc:v1:/)
  })

  it('stores every adopted device enc:v1:, keeping its updatedAt, and reads it back plaintext', async () => {
    await rawDatabase(PROJECT_DATABASE_NAME).bulkDocs([legacy('device:a'), legacy('device:b')])
    // A view read the catalogue before adoption, memoising its keyless, plaintext state.
    expect(await projectDatabase().devices.list()).toHaveLength(2)

    await adoptLegacyCatalogue('Home')

    const dek = await catalogueDek()
    for (const id of ['device:a', 'device:b']) {
      const raw = await stored(id)
      expect(raw.payload).toMatch(/^enc:v1:/)
      expect(raw.manualCode).toMatch(/^enc:v1:/)
      expect(await decryptField(dek, id, 'payload', raw.payload ?? '')).toBe(PAYLOAD)
      // Re-encrypting changes no user-entered field, so it must not outrank a real edit.
      expect(raw.updatedAt).toBe('2026-08-26T09:00:00.000Z')
    }
    // The memo was dropped: the same repositories now decrypt rather than pass ciphertext on.
    expect(await projectDatabase().devices.list()).toMatchObject([
      { _id: 'device:a', payload: PAYLOAD, manualCode: '34970112332' },
      { _id: 'device:b', payload: PAYLOAD, manualCode: '34970112332' },
    ])
  })

  it('finishes an adoption interrupted after the key write with the same DEK, minting no other', async () => {
    const database = rawDatabase(PROJECT_DATABASE_NAME)
    await database.bulkDocs([legacy('device:a'), legacy('device:b')])
    // The first run writes the keys and then dies at its first device rewrite.
    const dying = Object.create(database) as PouchDB.Database
    dying.put = (async (doc: { _id: string }) => {
      if (doc._id.startsWith('device:')) throw new Error('the tab was closed')
      return database.put(doc as never)
    }) as never
    await expect(
      adoptLegacyCatalogue('Home', { ...localProjectDefaults, database: () => dying }),
    ).rejects.toThrow('the tab was closed')
    // Nothing listed, so the next run adopts again; the keys are already there.
    expect(await localProfileCache().readLocalProjects()).toEqual([])
    const [wrap] = await keyDocuments()
    if (wrap?.doc === undefined) throw new Error('the interrupted run wrote no key')
    const dek = await catalogueDek()

    await adoptLegacyCatalogue('Home')

    // The same wrap, untouched: no second DEK was minted over it.
    const after = await keyDocuments()
    expect(after).toHaveLength(1)
    expect(after[0]?.doc).toEqual(wrap.doc)
    // And that one DEK opens everything the second run encrypted.
    for (const id of ['device:a', 'device:b']) {
      const raw = await stored(id)
      expect(await decryptField(dek, id, 'manualCode', raw.manualCode ?? '')).toBe('34970112332')
      expect(await decryptField(dek, id, 'payload', raw.payload ?? '')).toBe(PAYLOAD)
    }
    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName: PROJECT_DATABASE_NAME, name: 'Home' },
    ])
  })

  it('leaves already-encrypted devices as stored and never re-encrypts a sealed field', async () => {
    const database = rawDatabase(PROJECT_DATABASE_NAME)
    // An interrupted run got as far as the keys and one device.
    const dek = await createProjectKeys(database, null)
    const sealed = {
      ...legacy('device:sealed'),
      payload: await encryptField(dek, 'device:sealed', 'payload', PAYLOAD),
      manualCode: await encryptField(dek, 'device:sealed', 'manualCode', '34970112332'),
    }
    // Half sealed: `encryptField` throws on `enc:` input, so re-sealing this payload would fail
    // the whole adoption — succeeding proves only the plaintext field went through it.
    const half = {
      ...legacy('device:half'),
      payload: await encryptField(dek, 'device:half', 'payload', PAYLOAD),
    }
    await database.bulkDocs([sealed, half, legacy('device:plain')])
    const sealedBefore = await stored('device:sealed')

    await adoptLegacyCatalogue('Home')

    // Not rewritten at all: same revision, same (randomised-IV) ciphertext.
    expect(await stored('device:sealed')).toEqual(sealedBefore)
    // Read back through the cipher and sealed again from plaintext: one layer, not two.
    const halfAfter = await stored('device:half')
    expect(await decryptField(dek, 'device:half', 'payload', halfAfter.payload ?? '')).toBe(PAYLOAD)
    expect(halfAfter.manualCode).toMatch(/^enc:v1:/)
    expect(await decryptField(dek, 'device:half', 'manualCode', halfAfter.manualCode ?? '')).toBe(
      '34970112332',
    )
    expect((await stored('device:plain')).payload).toMatch(/^enc:v1:/)
  })

  it('finishes when the open catalogue seals the same devices first (the CI 409)', async () => {
    // The catalogue is the open project, so its handle keys and seals it on its own the moment
    // adoption drops the key memo (#336, and eagerly while the conflict watch runs on it). Here
    // that rewrite lands between adoption's read of a device and its put — deterministically,
    // where in CI it only sometimes did — so adoption's put meets a newer revision.
    const database = rawDatabase(PROJECT_DATABASE_NAME)
    await database.bulkDocs([legacy('device:a'), legacy('device:b')])
    let raced = false
    const racing = Object.create(database) as PouchDB.Database
    racing.put = (async (doc: { _id: string }) => {
      if (!raced && doc._id.startsWith('device:')) {
        raced = true
        await projectDatabase().devices.list()
        for (const id of ['device:a', 'device:b']) sealedByHandle.set(id, (await stored(id))._rev)
      }
      return database.put(doc as never)
    }) as never
    const sealedByHandle = new Map<string, string>()

    await adoptLegacyCatalogue('Home', { ...localProjectDefaults, database: () => racing })

    expect(raced).toBe(true)
    // What the other writer sealed is left as it sealed it: no second revision for either.
    for (const [id, rev] of sealedByHandle) expect((await stored(id))._rev).toBe(rev)
    // Sealed once, by whichever writer won: one layer of ciphertext, never two.
    const dek = await catalogueDek()
    for (const id of ['device:a', 'device:b']) {
      const raw = await stored(id)
      expect(await decryptField(dek, id, 'payload', raw.payload ?? '')).toBe(PAYLOAD)
      expect(await decryptField(dek, id, 'manualCode', raw.manualCode ?? '')).toBe('34970112332')
      expect(raw.updatedAt).toBe('2026-08-26T09:00:00.000Z')
    }
    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName: PROJECT_DATABASE_NAME, name: 'Home' },
    ])
  })
})

// #336: a project repository whose key state resolves to nothing refuses every plaintext secret.
// The catalogue is the one database that can legitimately be met keyless — before adoption, or
// indexed before #331 — so its provider keys it at open instead, and no write ever meets it bare.
describe('the catalogue keys itself when it is opened', () => {
  const PAYLOAD = 'MT:Y.K9042C00KA0648G00'
  const keyDocuments = async () =>
    (await rawDatabase(PROJECT_DATABASE_NAME).allDocs(projectKeyRange())).rows
  const stored = async (id: string) =>
    (await rawDatabase(PROJECT_DATABASE_NAME).get(id)) as unknown as {
      payload?: string
      manualCode?: string
      updatedAt?: string
    }

  it('mints its keys at the first read, before adoption, so the first device saved is encrypted', async () => {
    expect(await projectDatabase().devices.list()).toEqual([])

    expect((await keyDocuments()).map((row) => row.id)).toEqual([
      projectKeyDocumentId((await ensureDeviceKey()).kid),
    ])
    await projectDatabase().devices.save(device('device:first'))
    expect((await stored('device:first')).manualCode).toMatch(/^enc:v1:/)
  })

  it('keys and seals a catalogue indexed before #331 on its next open, then encrypts writes', async () => {
    // Indexed, so adoption returns early and never keys it; until now it stayed keyless.
    const legacy = {
      ...device('device:old'),
      payload: PAYLOAD,
      updatedAt: '2026-08-26T09:00:00.000Z',
    }
    await rawDatabase(PROJECT_DATABASE_NAME).put(legacy)
    await localProfileCache().addLocalProject({
      dbName: PROJECT_DATABASE_NAME,
      name: 'Home',
      createdAt: '2026-08-26T09:00:00.000Z',
    })
    await adoptLegacyCatalogue('Home')

    expect(await projectDatabase().devices.list()).toMatchObject([
      { _id: 'device:old', payload: PAYLOAD, manualCode: '34970112332' },
    ])

    expect(await keyDocuments()).toHaveLength(1)
    const old = await stored('device:old')
    expect(old.payload).toMatch(/^enc:v1:/)
    expect(old.manualCode).toMatch(/^enc:v1:/)
    expect(old.updatedAt).toBe('2026-08-26T09:00:00.000Z')
    await projectDatabase().devices.save(device('device:new'))
    expect((await stored('device:new')).manualCode).toMatch(/^enc:v1:/)
  })

  it('seals a conflict whose newer losing revision is plaintext, leaving no plaintext leaf', async () => {
    // Review of #335 on eb7d14c: the sealing pass looked at winners only. A ciphertext winner
    // with a newer plaintext loser was skipped, and the next unlocked read resolved it — the
    // merge, written below the seam, landing the loser's plaintext at rest.
    const database = rawDatabase(PROJECT_DATABASE_NAME)
    const dek = await createProjectKeys(database, null)
    const id = 'device:conflicted'
    await database.bulkDocs(
      [
        {
          ...device(id),
          payload: await encryptField(dek, id, 'payload', PAYLOAD),
          manualCode: await encryptField(dek, id, 'manualCode', '34970112332'),
          updatedAt: '2026-08-26T09:00:00.000Z',
          _rev: '1-ffffffffffffffffffffffffffffffff',
        },
        {
          ...device(id),
          name: 'Kitchen spotlight',
          payload: PAYLOAD,
          updatedAt: '2026-08-27T09:00:00.000Z',
          _rev: '1-00000000000000000000000000000000',
        },
      ] as never,
      { new_edits: false },
    )

    expect(await projectDatabase().devices.list()).toMatchObject([
      { _id: id, name: 'Kitchen spotlight', payload: PAYLOAD, manualCode: '34970112332' },
    ])

    const winner = (await database.get(id, { conflicts: true })) as unknown as {
      payload?: string
      manualCode?: string
      _conflicts?: string[]
    }
    expect(winner._conflicts).toBeUndefined()
    expect(winner.payload).toMatch(/^enc:v1:/)
    expect(winner.manualCode).toMatch(/^enc:v1:/)
    // Every leaf, the deleted losers included: none may carry a code in plaintext, because a
    // leaf is what replication sends.
    const leaves = (await database.get(id, { open_revs: 'all' })) as unknown as {
      ok?: { _deleted?: boolean; payload?: string; manualCode?: string }
    }[]
    for (const leaf of leaves) {
      if (leaf.ok === undefined || leaf.ok._deleted === true) continue
      expect(leaf.ok.payload).toMatch(/^enc:v1:/)
      expect(leaf.ok.manualCode).toMatch(/^enc:v1:/)
    }
  })

  it('keys the catalogue on a device that knows server projects, yet adopts nothing', async () => {
    // Ruling C-R7, redefined: "empty" means no user content, and key documents are not content.
    // Keying is not skipped here — that would reopen the keyless window — and a catalogue holding
    // only its keys is harmless.
    await localProfileCache().writeProjects(
      [{ projectId: 'p1', dbName: 'project_p1', name: 'Beta', role: 'owner' }],
      '2026-10-03T08:00:00.000Z',
    )
    await projectDatabase().devices.list()
    expect(await keyDocuments()).toHaveLength(1)

    await adoptLegacyCatalogue('')

    expect(await localProfileCache().readLocalProjects()).toEqual([])
    await expect(rawDatabase(PROJECT_DATABASE_NAME).get(PROJECT_DOCUMENT_ID)).rejects.toMatchObject(
      { status: 404 },
    )
  })
})

describe('adopting on a device with nothing to adopt', () => {
  it('adopts the empty catalogue when nothing is indexed, so the device has a project to name', async () => {
    // Ruling C-R7: a brand-new device always has one nameable project. Without it the first
    // run would land on a page with nothing to open and nowhere to record a device.
    await adoptLegacyCatalogue('')

    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName: PROJECT_DATABASE_NAME, name: '' },
    ])
    expect(await rawDatabase(PROJECT_DATABASE_NAME).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      type: 'project',
      name: '',
    })
  })

  it('creates and indexes nothing on a device that has heard of server projects', async () => {
    // A signed-in Home account that removed their last local copy: their projects are on the server,
    // and an empty project they never made would count against their plan.
    await localProfileCache().writeProjects(
      [{ projectId: 'p1', dbName: 'project_p1', name: 'Beta', role: 'owner' }],
      '2026-10-03T08:00:00.000Z',
    )

    await adoptLegacyCatalogue('')

    expect(await localProfileCache().readLocalProjects()).toEqual([])
    expect(await documentCount(PROJECT_DATABASE_NAME)).toBe(0)
  })

  it('creates and indexes nothing when another project is already indexed', async () => {
    // A device that has projects already has somewhere to work; an empty catalogue listed
    // beside them would be a project nobody made.
    const other = await createLocalProject({ name: 'Elsewhere' })

    await adoptLegacyCatalogue('Phantom')

    expect(await localProfileCache().readLocalProjects()).toEqual([other])
    expect(await documentCount(PROJECT_DATABASE_NAME)).toBe(0)
  })

  it('overwrites a malformed project document instead of failing with a conflict', async () => {
    await rawDatabase(PROJECT_DATABASE_NAME).put({ _id: PROJECT_DOCUMENT_ID, type: 'oops' })

    await adoptLegacyCatalogue('Repaired')

    expect(await rawDatabase(PROJECT_DATABASE_NAME).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      type: 'project',
      name: 'Repaired',
    })
  })
})

describe('signing out with indexed local projects', () => {
  it('destroys indexed databases that were never opened', async () => {
    // Created in a handle of its own, as a previous page load would have left it.
    const dbName = 'project_local_00000000-0000-4000-8000-000000000001'
    const untouched = new PouchDB(dbName)
    await untouched.put({ _id: 'device:left-behind' })
    await untouched.close()
    await localProfileCache().addLocalProject({ dbName, name: 'Left', createdAt: 'x' })

    await removeLocalDatabases({ includeLocalCatalogue: true })

    expect(await documentCount(dbName)).toBe(0)
    expect(await localProfileCache().readLocalProjects()).toEqual([])
  })

  it('keeps indexed local-only projects, and their listing, unless asked', async () => {
    const dbName = 'project_local_00000000-0000-4000-8000-000000000002'
    const untouched = new PouchDB(dbName)
    await untouched.put({ _id: 'device:mine' })
    await untouched.close()
    await localProfileCache().addLocalProject({ dbName, name: 'Mine', createdAt: 'x' })

    await removeLocalDatabases()

    expect(await documentCount(dbName)).toBe(1)
    expect(await localProfileCache().readLocalProjects()).toMatchObject([{ dbName }])
  })

  it('keeps an opened local-only project even when the cache cannot be read', async () => {
    // Without the index, the opened-handle fallback must not mistake local-only data for
    // account data.
    const { dbName } = await createLocalProject({ name: 'Mine' })
    await localDatabase().close()
    const destroyed: string[] = []

    await removeLocalDatabases({}, async (name) => {
      destroyed.push(name)
    })

    expect(destroyed).not.toContain(dbName)
  })

  it('keeps a local-only project whose promotion stopped half way, unless asked', async () => {
    // Its entry already carries the server's id, but its data is still only here: the id does
    // not make it a server copy, its database name says what it is.
    const dbName = 'project_local_00000000-0000-4000-8000-000000000003'
    const untouched = new PouchDB(dbName)
    await untouched.put({ _id: 'device:unpushed' })
    await untouched.close()
    await localProfileCache().addLocalProject({
      dbName,
      name: 'Half',
      projectId: 'p7',
      createdAt: 'x',
    })

    await removeLocalDatabases()

    expect(await documentCount(dbName)).toBe(1)
    expect(await localProfileCache().readLocalProjects()).toMatchObject([
      { dbName, projectId: 'p7' },
    ])
  })

  it('always destroys a downloaded server copy', async () => {
    const dbName = 'project_p9'
    const copy = new PouchDB(dbName)
    await copy.put({ _id: 'device:theirs' })
    await copy.close()
    await localProfileCache().addLocalProject({
      dbName,
      name: 'Shared',
      projectId: 'p9',
      createdAt: 'x',
    })

    await removeLocalDatabases()

    expect(await documentCount(dbName)).toBe(0)
  })
})

describe('a kept copy follows its server project (#429)', () => {
  const NOW = () => '2026-12-18T10:00:00.000Z'
  const SERVER = 'kept-test-server'
  const remark = (id: string, text: string) => ({
    id,
    text,
    authorSub: 'someone',
    authorName: 'Someone',
    createdAt: '2026-12-01T00:00:00.000Z',
  })

  afterEach(async () => {
    await new PouchDB(SERVER).destroy().catch(() => undefined)
  })

  /**
   * A replica holding this device's own wrap, and a stand-in for its server project holding
   * everything the replica does: as a download leaves the two.
   */
  async function keyedReplica() {
    await indexServerProject({ projectId: 'p1', dbName: 'project_p1', name: 'Beta', role: 'owner' })
    // Stamped, as a download made signed in is: only a stamped copy is followed.
    await localProfileCache().updateLocalProject('project_p1', { account: 'google|1' })
    const source = rawDatabase('project_p1')
    await source.put({ _id: PROJECT_DOCUMENT_ID, type: 'project', name: 'Beta' })
    const keyState = {
      kind: 'unlocked',
      cipher: fieldCipher(await createProjectKeys(source, null)),
    } as const
    await projectRepositories(source, NOW, keyState).devices.save(device('device:one'))
    const server = new PouchDB(SERVER)
    await source.replicate.to(server)
    return { server, keyState }
  }

  /** The pull the application makes, from the stand-in rather than over HTTP. */
  const pullFrom =
    (server: PouchDB.Database): KeptCopyPull =>
    (into) =>
      pullOnce(into as never, server, { filter: followedByKeptCopy })

  async function keptCopy() {
    const replica = await keyedReplica()
    const entry = await detachServerCopy('project_p1', localProjectDefaults, {}, { follow: true })
    if (entry === undefined) throw new Error('the detach yielded, with no other tab around')
    return { ...replica, entry }
  }

  it('links the copy when the replica held a wrap of its own', async () => {
    const { entry } = await keptCopy()

    expect(entry.keptFrom).toEqual({ projectId: 'p1', dbName: 'project_p1' })
    expect(await localProfileCache().readLocalProjects()).toEqual([entry])
  })

  it('does not link a keyless replica, whose copy gets a DEK the server never had', async () => {
    await indexServerProject({ projectId: 'p1', dbName: 'project_p1', name: 'Beta', role: 'owner' })
    await rawDatabase('project_p1').put(device('device:one'))

    const entry = await detachServerCopy('project_p1', localProjectDefaults, {}, { follow: true })

    expect(entry).toBeDefined()
    expect(entry).not.toHaveProperty('keptFrom')
  })

  it('does not link an orphan, which is detached without following', async () => {
    await keyedReplica()

    const entry = await detachServerCopy('project_p1')

    expect(entry).toBeDefined()
    expect(entry).not.toHaveProperty('keptFrom')
  })

  it('brings in a member’s encrypted edit, which decrypts in the copy', async () => {
    const { server, keyState, entry } = await keptCopy()
    const member = projectRepositories(server, NOW, keyState).devices
    const seen = await member.get('device:one')
    if (seen === undefined) throw new Error('the server has no device')
    await member.save({ ...seen, remarks: [remark('r1', 'Moved to the hall')] })

    const outcome = await pullKeptChanges(entry.dbName, pullFrom(server))

    expect(outcome).toEqual({ pulled: 1, failed: 0 })
    const raw = (await rawDatabase(entry.dbName).get('device:one')) as { manualCode?: string }
    expect(raw.manualCode).toMatch(/^enc:v1:/)
    const copy = projectRepositories(rawDatabase(entry.dbName), NOW, keyState).devices
    expect(await copy.get('device:one')).toMatchObject({
      manualCode: '34970112332',
      remarks: [{ id: 'r1', text: 'Moved to the hall' }],
    })
  })

  it('keeps both sides’ remarks when the owner and a member edited at once', async () => {
    const { server, keyState, entry } = await keptCopy()
    const copyDatabase = rawDatabase(entry.dbName)
    const owner = projectRepositories(copyDatabase, NOW, keyState).devices
    const member = projectRepositories(server, NOW, keyState).devices
    const mine = await owner.get('device:one')
    const theirs = await member.get('device:one')
    if (mine === undefined || theirs === undefined) throw new Error('a side has no device')
    await owner.save({ ...mine, remarks: [remark('mine', 'Owner’s note')] })
    await member.save({ ...theirs, remarks: [remark('theirs', 'Member’s note')] })

    await pullKeptChanges(entry.dbName, pullFrom(server))

    // Merged and written back: no losing branch is left for a later read to find.
    const raw = await copyDatabase.get('device:one', { conflicts: true })
    expect(raw._conflicts ?? []).toEqual([])
    const merged = await owner.get('device:one')
    expect(merged?.remarks.map((each) => each.id).sort()).toEqual(['mine', 'theirs'])
  })

  it('seals a code an earlier pull left in plaintext, even when the next pull brings nothing', async () => {
    const { server, entry } = await keptCopy()
    // As if a pull had written it and its seal then failed.
    await rawDatabase(entry.dbName).put({ ...device('device:two'), manualCode: '34970112332' })

    expect(await pullKeptChanges(entry.dbName, pullFrom(server))).toEqual({ pulled: 0, failed: 0 })
    const raw = (await rawDatabase(entry.dbName).get('device:two')) as { manualCode?: string }
    expect(raw.manualCode).toMatch(/^enc:v1:/)
  })

  it('answers locked, pulling nothing, for a copy whose key is not open here', async () => {
    await indexServerProject({ projectId: 'p1', dbName: 'project_p1', name: 'Beta', role: 'owner' })
    const local = 'project_local_lockedkept'
    await localProfileCache().addLocalProject({
      dbName: local,
      name: 'Beta',
      createdAt: '2026-12-01T00:00:00.000Z',
      keptFrom: { projectId: 'p1', dbName: 'project_p1' },
    })
    let asked = false

    const outcome = await pullKeptChanges(local, async () => {
      asked = true
      return { pulled: 0, failed: 0, docIds: [] }
    })

    expect(outcome).toBe('locked')
    expect(asked).toBe(false)
  })

  it('writes nothing on a second pull with nothing new', async () => {
    const { server, entry } = await keptCopy()
    await pullKeptChanges(entry.dbName, pullFrom(server))

    expect(await pullKeptChanges(entry.dbName, pullFrom(server))).toEqual({ pulled: 0, failed: 0 })
  })

  it('tries nothing, and creates no database, once the copy has been deleted', async () => {
    const { server, entry } = await keptCopy()
    // Whether IndexedDB holds the copy's store, under whatever prefix this file's isolation adds.
    const onDisk = async () =>
      (await indexedDB.databases()).some((database) => database.name?.endsWith(entry.dbName))
    expect(await onDisk()).toBe(true)
    await destroyLocalProject(entry.dbName)
    let asked = false

    const outcome = await pullKeptChanges(entry.dbName, (into, name) => {
      asked = true
      return pullFrom(server)(into, name)
    })

    expect(outcome).toBeUndefined()
    expect(asked).toBe(false)
    expect(await onDisk()).toBe(false)
  })

  it('does not bring back a copy deleted while its pull was under way', async () => {
    const { server, keyState, entry } = await keptCopy()
    const member = projectRepositories(server, NOW, keyState).devices
    const seen = await member.get('device:one')
    if (seen === undefined) throw new Error('the server has no device')
    await member.save({ ...seen, remarks: [remark('r1', 'Edited on the server')] })
    const onDisk = async () =>
      (await indexedDB.databases()).some((database) => database.name?.endsWith(entry.dbName))

    // The delete lands after the copy was opened for the pull and before anything is written,
    // as the owner's Delete would: exclusive lock, destroy, entry gone.
    const outcome = pullKeptChanges(entry.dbName, async (into, name) => {
      await withDestroyLock(entry.dbName, () => destroyLocalProject(entry.dbName))
      return pullFrom(server)(into, name)
    })

    // Refused one way or another, never written: no store comes back, and no entry.
    await outcome.then(
      (result) => expect(typeof result === 'object' ? result.pulled : 0).toBe(0),
      () => undefined,
    )
    expect(await onDisk()).toBe(false)
    expect(
      (await localProfileCache().readLocalProjects()).some((each) => each.dbName === entry.dbName),
    ).toBe(false)
  })

  it('unlinks, leaving an ordinary local project', async () => {
    const { server, entry } = await keptCopy()

    await unlinkKeptCopy(entry.dbName)

    const { keptFrom: _gone, ...rest } = entry
    expect(await localProfileCache().readLocalProjects()).toEqual([rest])
    expect(await pullKeptChanges(entry.dbName, pullFrom(server))).toBeUndefined()
  })
})
