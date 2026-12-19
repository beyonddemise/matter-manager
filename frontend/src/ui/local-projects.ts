/**
 * Projects that live only on this device.
 *
 * Each is its own PouchDB database, `project_local_<uuid>`, holding a `project` document that
 * names it, and is listed in the `mm-local` index so it can be found again without enumerating
 * IndexedDB. The frontend writes the `project` document here and only here: on a server
 * database the service owns it (see `domain/documents/project.ts`).
 *
 * The name lives twice - in the database's `project` document, which travels with the data if
 * the project is ever synchronized, and in the index entry, which lets a list render without
 * opening a database per row. Every operation here writes both, document first: the document is
 * the truth and the entry a convenience, so a failure between the two leaves the truth ahead.
 *
 * @module
 */

import {
  type DrawingContent,
  isLocalOnlyDatabase,
  type KeyState,
  type LocalCache,
  type LocalProjectEntry,
  projectRepositories,
} from '../data/index.js'
import type { ImportedProject } from '../domain/archive/project-archive.js'
import { PROJECT_KEY_PREFIX } from '../domain/documents/keys.js'
import {
  isProjectDocument,
  PROJECT_DOCUMENT_ID,
  type ProjectDocument,
} from '../domain/documents/project.js'
import type { Unsaved } from '../domain/documents/types.js'
import type { LayoutHead } from '../domain/layouts/head.js'
import { profile } from './composition.js'
import { PROJECT_DATA_CHANGED } from './current-project.js'
import { withDestroyLock, withWriteLock } from './db/db-lock.js'
import { encryptPlaintextDevices, ensureProjectKeys, resolveKeyState } from './db/keyring.js'
import {
  currentProjectDatabaseName,
  forgetProject,
  localDatabase,
  localProfileCache,
  mintProjectKeys,
  PROJECT_DATABASE_NAME,
  rawDatabase,
  recheckSchemaOnInboundMarkers,
  refreshProjectKeyState,
} from './db/project-database.js'
import { cachedProfileOf, type Profile } from './profile.js'
import { beginProjectAction } from './project-busy.js'
import { type Project, ProjectCreationError } from './projects.js'
import { decodeRefreshClaims } from './startup.js'
import { readStoredRefreshToken } from './tokens.js'

/** The prefix of a local-only project's database name. */
const LOCAL_PROJECT_PREFIX = 'project_local_'

/** What this module touches: injectable so a test need not own the browser's databases. */
export interface LocalProjectDependencies {
  readonly cache: () => LocalCache
  readonly database: (dbName: string) => PouchDB.Database
  readonly forget: (dbName: string) => void
  readonly uuid: () => string
  readonly now: () => string
  /**
   * The signed-in account's `sub`, or `undefined` while nobody is — what a new index entry is
   * stamped with (`LocalProjectEntry#account`). See {@link resolveAccount}.
   *
   * @throws ProjectCreationError (`unreachable`) when somebody is signed in but who cannot be
   *   learned yet
   */
  readonly account: () => Promise<string | undefined>
  /**
   * Whether this device holds a session: a stored refresh token. What decides whether the
   * projects page filters by account — not the shell's session state, which is unknown until the
   * refresher first answers, and stays unknown through an offline start.
   */
  readonly signedIn: () => Promise<boolean>
  /**
   * Mints a new project database's keys (#302) and answers the key state its first writes run
   * under. Called by creation and import **before the first device write** — a device stored
   * first would be plaintext in a database whose every later open expects ciphertext. Optional
   * so the existing test stores need not know about keys; absent, the real keyring is used.
   */
  readonly projectKeys?: (database: PouchDB.Database) => Promise<KeyState>
  /**
   * The stored refresh token's `sub` claim, decoded unverified (`decodeRefreshClaims`), or
   * `undefined` when no token is stored or it names nobody. What ties the cached profile to this
   * session before {@link claimUnstampedProjects} stamps with it (#391): the server mints the
   * refresh token's `sub` and the profile's from the same account id. Optional so the existing
   * test stores need not know about tokens; absent, the real stored token is read.
   */
  readonly sessionAccount?: () => Promise<string | undefined>
}

/** Where {@link resolveAccount} learns who is signed in: injectable, like the rest. */
export interface AccountSources {
  /** The cached profile's `sub`, or `undefined` when none is cached. May throw if unreadable. */
  readonly cachedSub: () => Promise<string | undefined>
  /** Whether this device holds a session — a stored refresh token — whatever is cached. */
  readonly signedIn: () => Promise<boolean>
  /** `GET /profile`; `undefined` while no access token is held. Throws when unreachable. */
  readonly fetchProfile: () => Promise<Profile | undefined>
  /** Caches a fetched profile, as startup does. */
  readonly remember: (profile: Profile) => Promise<void>
}

/**
 * Who a new index entry belongs to: the signed-in account's `sub`, or `undefined` when nobody
 * is signed in on this device.
 *
 * Why not just the cached profile: the profile is cached by a fetch that `startSyncing` fires
 * and does not await, and that may fail. A project created in that window - or for the whole
 * session, if the fetch failed - would read as made signed out and go unstamped, and nothing
 * stamps it later, so the next account on the device would see it. The stored refresh token
 * alone decides "signed out", in both directions: no cached profile is not proof of it, and a
 * cached profile is not proof against it. While there is a token and no profile, the profile is
 * fetched (and cached, so the listing filter has it too). If it cannot be, the caller is refused
 * rather than handed an entry with no owner.
 *
 * @throws ProjectCreationError (`unreachable`) when signed in and the profile cannot be fetched
 */
export async function resolveAccount(sources: AccountSources): Promise<string | undefined> {
  // The session first: a profile can outlive it (a sign-out whose cleanup half failed), and
  // stamping with it would hide a signed-out project from whoever signs in next.
  if (!(await sources.signedIn())) return undefined
  const cached = await sources.cachedSub().catch(() => undefined)
  if (cached !== undefined) return cached
  let fresh: Profile | undefined
  try {
    fresh = await sources.fetchProfile()
  } catch {
    throw new ProjectCreationError('unreachable')
  }
  // No access token yet: the refresher is between tokens. Same answer for the reader - try again.
  if (fresh === undefined) throw new ProjectCreationError('unreachable')
  // A cache that refuses the write still leaves this stamp right; the listing catches up later.
  await sources.remember(fresh).catch(() => undefined)
  return fresh.sub
}

/**
 * The stored refresh token's `sub`, for {@link LocalProjectDependencies.sessionAccount}. Rejects
 * when the token cannot be read, so a claim is skipped rather than made on a guess.
 */
async function storedSessionAccount(): Promise<string | undefined> {
  const token = await readStoredRefreshToken(localDatabase())
  return token === undefined ? undefined : decodeRefreshClaims(token)?.sub
}

/** The real sources: the `mm-local` profile cache, the stored refresh token, and the API. */
const accountSources: AccountSources = {
  cachedSub: async () => (await localProfileCache().readProfile())?.sub,
  // Strict (#391): a token that cannot be read rejects rather than reading as signed out, which
  // would hide every stamped project; the projects read treats the rejection as unknown.
  signedIn: async () => (await readStoredRefreshToken(localDatabase())) !== undefined,
  fetchProfile: () => profile().read(),
  remember: (fresh) =>
    localProfileCache().writeProfile(cachedProfileOf(fresh, new Date().toISOString())),
}

/** The real dependencies: the browser's databases and the shared `mm-local` index. */
export const localProjectDefaults: LocalProjectDependencies = {
  cache: localProfileCache,
  database: rawDatabase,
  forget: forgetProject,
  uuid: () => crypto.randomUUID(),
  now: () => new Date().toISOString(),
  account: () => resolveAccount(accountSources),
  signedIn: accountSources.signedIn,
  projectKeys: mintProjectKeys,
  sessionAccount: storedSessionAccount,
}

/**
 * Claims every local-only project nobody's account put in the index for the signed-in account
 * (#391), so a local project is listed only for the account that put it on this device.
 *
 * Unstamped entries were made while nobody was signed in, before stamps existed, or by an
 * adoption that could not learn the account (`adoptLegacyCatalogue`). ADR 0024 attributes such
 * legacy data to the account at first sign-in; until this stamp, the listing showed it to every
 * account that signed in here, the next person on a shared browser included.
 *
 * Only on the word of the cached profile, never a fetch: the claim runs on every read, offline
 * too. A profile can outlive its token, though, so it is trusted only while it names the account
 * the stored refresh token names ({@link LocalProjectDependencies.sessionAccount}), checked
 * before each stamp, and again by `claimLocalProject` just before its write.
 * Signed out there is nobody to claim for, and a profile a half-failed sign-out left behind
 * names somebody who is no longer here.
 *
 * Only local-only databases, judged by name (`isLocalOnlyDatabase`): a downloaded server copy is
 * the server project's, whoever's session fetched it, and claiming it would hide a shared
 * project from its other members on this device. Each stamp is written by
 * `LocalCache.claimLocalProject`, which never overwrites a stamp another tab wrote first.
 *
 * @param deps the index and the session, injectable like the rest of this module
 */
export async function claimUnstampedProjects(
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<void> {
  if (!(await deps.signedIn())) return
  const cache = deps.cache()
  const sessionAccount = deps.sessionAccount ?? storedSessionAccount
  const account = (await cache.readProfile())?.sub
  if (account === undefined) return
  const unclaimed = (await cache.readLocalProjects()).filter(
    (entry) => entry.account === undefined && isLocalOnlyDatabase(entry.dbName),
  )
  for (const entry of unclaimed) {
    // Before each stamp, the profile must still be the stored token's account: a profile that
    // outlived its token (its forgetting failed, or a stale tab cached it again after another
    // tab's sign-in) names the last account, not this session's. `claimLocalProject` then asks
    // the profile once more, just before its write.
    if ((await sessionAccount()) !== account) return
    await cache.claimLocalProject(entry.dbName, account)
  }
}

/** An optional account stamp, absent rather than empty, like {@link clientField}. */
const accountField = (account: string | undefined): { account?: string } =>
  account === undefined ? {} : { account }

/** An optional client, absent rather than empty so the stored shape matches `isProjectDocument`. */
const clientField = (client: string | undefined): { client?: string } =>
  client === undefined || client === '' ? {} : { client }

/** The stored `project` document, or `undefined` when the database has none (or a malformed one). */
async function readProjectDocument(
  database: PouchDB.Database,
): Promise<(ProjectDocument & { _rev: string }) | undefined> {
  const stored = await readRawProjectDocument(database)
  return isProjectDocument(stored) ? (stored as ProjectDocument & { _rev: string }) : undefined
}

/** Whatever is stored under the `project` id, valid or not, or `undefined` if nothing is. */
async function readRawProjectDocument(
  database: PouchDB.Database,
): Promise<{ _rev: string } | undefined> {
  try {
    return (await database.get(PROJECT_DOCUMENT_ID)) as unknown as { _rev: string }
  } catch (error) {
    if ((error as { status?: unknown }).status === 404) return undefined
    throw error
  }
}

/** How many times a `project` document write re-reads after losing a revision race. */
const WRITE_ATTEMPTS = 3

/**
 * Writes the `project` document, replacing a previous revision's name and client.
 *
 * Keeps `serverDb` if one is already there: this is also reached for a database that was
 * synchronized, and dropping the pointer would sever it from its server project. A *malformed*
 * document is overwritten through its `_rev` rather than left to fail with a 409. Retries a lost
 * revision race a bounded number of times, like the index.
 */
async function writeProjectDocument(
  database: PouchDB.Database,
  name: string,
  client: string | undefined,
): Promise<void> {
  for (let remaining = WRITE_ATTEMPTS; ; remaining -= 1) {
    const raw = await readRawProjectDocument(database)
    const existing = isProjectDocument(raw) ? raw : undefined
    const document: ProjectDocument = {
      _id: PROJECT_DOCUMENT_ID,
      type: 'project',
      name,
      ...clientField(client),
      ...(existing?.serverDb === undefined ? {} : { serverDb: existing.serverDb }),
    }
    try {
      await database.put({
        ...document,
        ...(raw === undefined ? {} : { _rev: raw._rev }),
      } as unknown as PouchDB.Core.PutDocument<object>)
      return
    } catch (error) {
      const conflict = (error as { status?: unknown }).status === 409
      if (!conflict || remaining <= 1) throw error
    }
  }
}

/**
 * Creates a local-only project: its database, its `project` document, its index entry.
 *
 * The entry is written last. A failure earlier leaves an unlisted, nearly empty database -
 * invisible and harmless - rather than a listed project with nothing behind it.
 *
 * @returns the new index entry
 */
export async function createLocalProject(
  input: { readonly name: string; readonly client?: string },
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<LocalProjectEntry> {
  // Held until the entry is indexed: every creation ends here — by hand or the account's
  // default (#389), local or about to be promoted — and a read that lands before the entry would
  // see an empty index. Holding moves the action epoch, so a read spanning this is dropped, and
  // the default project waits out a creation in flight instead of making a second one.
  const end = beginProjectAction()
  try {
    return await indexNewLocalProject(input, deps)
  } finally {
    end()
  }
}

/** The work of {@link createLocalProject}, run while it holds the busy registry. */
async function indexNewLocalProject(
  input: { readonly name: string; readonly client?: string },
  deps: LocalProjectDependencies,
): Promise<LocalProjectEntry> {
  // Asked first: a refusal (signed in, account not yet known) must leave nothing behind.
  const account = await deps.account()
  const dbName = `${LOCAL_PROJECT_PREFIX}${deps.uuid()}`
  const database = deps.database(dbName)
  // The keys before anything else (#302): every project is encrypted from creation, and the
  // key documents must exist before any write that could need them. A failure here leaves an
  // unlisted, nearly empty database, like any other failure before the index entry.
  await (deps.projectKeys ?? mintProjectKeys)(database)
  await writeProjectDocument(database, input.name, input.client)
  const entry: LocalProjectEntry = {
    dbName,
    name: input.name,
    ...clientField(input.client),
    ...accountField(account),
    createdAt: deps.now(),
  }
  await deps.cache().addLocalProject(entry)
  return entry
}

/**
 * A name no listed local project has: the one offered, else `<name> (imported)`, then
 * `<name> (imported 2)` and so on.
 *
 * Only this device's index is consulted. Two projects with one name are allowed, but an import
 * that silently lands beside the project it was exported from would be picked by mistake.
 */
function unusedName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? `${name} (imported)` : `${name} (imported ${n})`
    if (!taken.has(candidate)) return candidate
  }
}

/** A layout ready to write: its head, and how to make the drawing's content, the plan checked. */
export interface LayoutToImport {
  readonly head: Unsaved<LayoutHead>
  /**
   * Makes the drawing's content (the woven copy, about 1 KB per marker) when the layout is
   * written, not before: the import holds one woven copy at a time, never one per layout.
   */
  readonly content: () => Promise<DrawingContent>
}

/** What an import writes: the archive's project and devices, and its layouts made storable. */
export type ProjectToImport = Omit<ImportedProject, 'layouts'> & {
  readonly layouts: readonly LayoutToImport[]
}

/**
 * Creates a local-only project from an import: its database, its `project` document, its
 * devices, and last its index entry.
 *
 * The order is {@link createLocalProject}'s, and here it carries more weight: a failure while
 * the devices are written leaves a project with some of them, and listing that would present a
 * partial backup as the whole one. So on any failure the database is destroyed and nothing is
 * listed - the import either happened or did not.
 *
 * @param imported the project, devices and layouts, from `readProjectArchive`, each plan through
 *   the plan import checks (`ui/archive/project-import.ts`); validated already
 * @returns the new index entry
 */
export async function importLocalProject(
  imported: ProjectToImport,
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<LocalProjectEntry> {
  const account = await deps.account()
  const taken = new Set((await deps.cache().readLocalProjects()).map((entry) => entry.name))
  const name = unusedName(imported.project.name, taken)
  const dbName = `${LOCAL_PROJECT_PREFIX}${deps.uuid()}`
  const database = deps.database(dbName)
  try {
    // The keys before the first device write (#302): the archive is plaintext by design, and
    // saving through the unlocked repository below is what re-encrypts it.
    const keyState = await (deps.projectKeys ?? mintProjectKeys)(database)
    await writeProjectDocument(database, name, imported.project.client)
    // Through the repository, so each device gets this device's `updatedAt` stamp (ADR 0010)
    // rather than whatever the file said.
    const { devices, layouts } = projectRepositories(database, deps.now, keyState)
    for (const device of imported.devices) await devices.save(device)
    // Each drawing, then its head (`create`), after the devices: a failure anywhere destroys the
    // database below, so no plan is restored without the rest of the project, or the reverse.
    for (const layout of imported.layouts) await layouts.create(layout.head, await layout.content())
    const entry: LocalProjectEntry = {
      dbName,
      name,
      ...clientField(imported.project.client),
      ...accountField(account),
      createdAt: deps.now(),
    }
    // Inside the cleanup too: a database nobody lists is a full backup nobody can open.
    await deps.cache().addLocalProject(entry)
    return entry
  } catch (error) {
    await database.destroy().catch(() => undefined)
    deps.forget(dbName)
    throw error
  }
}

/** Looks an entry up, failing loudly: a rename of an unlisted project is a caller bug. */
async function entryOf(cache: LocalCache, dbName: string): Promise<LocalProjectEntry> {
  const entry = (await cache.readLocalProjects()).find((candidate) => candidate.dbName === dbName)
  if (entry === undefined) throw new Error(`No local project is indexed as ${dbName}.`)
  return entry
}

/** Renames a local project, in its `project` document and in the index. */
export async function renameLocalProject(
  dbName: string,
  name: string,
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<void> {
  const entry = await entryOf(deps.cache(), dbName)
  await writeProjectDocument(deps.database(dbName), name, entry.client)
  await deps.cache().updateLocalProject(dbName, { name })
}

/**
 * Sets, or with an empty value clears, a local project's client, in its `project` document and
 * in the index.
 */
export async function setLocalClient(
  dbName: string,
  client: string | undefined,
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<void> {
  const entry = await entryOf(deps.cache(), dbName)
  await writeProjectDocument(deps.database(dbName), entry.name, client)
  // Rewritten rather than patched: a patch cannot express "no client", and an entry left with a
  // stale one would disagree with its document.
  const { client: _stale, ...rest } = entry
  await deps.cache().addLocalProject({ ...rest, ...clientField(client) })
}

/**
 * Lists this device's copy of a server project in the index, or brings its listing up to date.
 *
 * Writes the index only, never the database: on a server database the service owns the
 * `project` document, and replication brings it down. The entry is what lets the page show the
 * copy's name, and tell it from a server-only project, while offline. Rewritten whole, keeping
 * only when the device first knew of it: a client the server has cleared must go from the entry
 * too, which a patch cannot express.
 *
 * @param project as `POST /projects` or `PATCH /projects/:id` returned it
 */
export async function indexServerProject(
  project: Pick<Project, 'projectId' | 'dbName' | 'name' | 'client' | 'role'>,
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<void> {
  const cache = deps.cache()
  const existing = (await cache.readLocalProjects()).find(
    (candidate) => candidate.dbName === project.dbName,
  )
  await cache.addLocalProject({
    dbName: project.dbName,
    name: project.name,
    ...clientField(project.client),
    projectId: project.projectId,
    role: project.role,
    // The server listed it for whoever is signed in now, so the stamp is theirs; an earlier
    // stamp stands in only when nobody is (a refresh racing a sign-out). Unlike creating, a
    // refusal is not passed on: the server already holds the project, and failing here would
    // report a create or rename that happened as one that did not.
    ...accountField((await deps.account().catch(() => undefined)) ?? existing?.account),
    createdAt: existing?.createdAt ?? deps.now(),
  })
}

/** How many times a detach repeats its copy because the source changed while it ran. */
const DETACH_ATTEMPTS = 2

/** What a detach may be told to do between its bookkeeping and the source's destroy. */
export interface DetachHooks {
  /**
   * Runs inside the exclusive lock, once the detached copy is complete and listed and the old
   * entry removed, immediately before the source database is destroyed — the moment for the
   * caller to move views off the source and onto the copy. Never called for a detach that is
   * refused or yields, so the views stay where they are when nothing changed.
   */
  readonly beforeDestroy?: (newDbName: string) => void
}

/**
 * Detaches a copy of a server project into an ordinary local-only project: its data is copied
 * into a new
 * `project_local_<uuid>` database, listed in the index with no `projectId` and no `role`, and
 * only then is the source destroyed and its entry removed.
 *
 * Two callers. The shell detaches an **orphan** (#290), a copy whose project the server
 * hard-deleted, because it is then the last place that data exists. The projects page detaches a
 * Free owner's copy when they choose **Keep on this device** (#398): the copy becomes their local
 * project, and the server project, which only the local database is taken from, is untouched. The copy gets its own `project`
 * document, written from the entry's name and client, so the `serverDb` pointer the service's
 * replicated document carried does not survive into a database that has no server side.
 *
 * **Which copies qualify is the model's call** (`detachableOrphans` and `RowActions.keep` in
 * `projects-model.ts`): an owner's copy a *fresh* list no longer names, or one its Free owner
 * keeps. This function checks only what would be a caller bug — an entry with no id, or a
 * local-only database.
 *
 * **Data safety is `project-actions.ts`'s order.** The copy runs first and is verified: the
 * source's `update_seq` must be unchanged across it, or the copy is repeated once and then the
 * detach refused — a database still being written to is kept. The final check, the index
 * bookkeeping and the destroy run under the database's exclusive Web Lock (`db/db-lock.ts`,
 * #220), so no tab can write between the check and the destroy. Under the same lock the entry is
 * read again: a second tab's finished detach (the entry gone, or re-pointed) makes this one
 * yield — its half copy destroyed, nothing else touched — rather than list the project twice.
 *
 * The source's own destroy is the one step whose failure is swallowed: by then the copy is the
 * listed truth, and surfacing the failure would invite a retry that copies the data *again* into
 * a second local project. A database that would not go is unlisted, unopened waste, not a loss.
 *
 * **Following (#429).** A keep made while the server project is still writable passes `follow`:
 * members may go on editing it until it turns read-only, and the copy records where it came from
 * ({@link LocalProjectEntry.keptFrom}) so {@link pullKeptChanges} can bring those edits in. Only
 * when the replica already held a wrap this device opens: then the copy carries the server
 * project's own DEK, and what members encrypt there decrypts here. A keyless replica gets a newly
 * minted DEK below, under which nothing from the server would ever read, so it is not linked. Nor
 * is a replica no account stamped (one downloaded before stamps existed): following is the
 * signed-in account's. An orphan never follows — its server project is gone.
 *
 * @param options.follow link the copy to its server project for {@link pullKeptChanges}
 * @returns the detached copy's index entry, or `undefined` when another tab got there first
 */
export async function detachServerCopy(
  dbName: string,
  deps: LocalProjectDependencies = localProjectDefaults,
  hooks: DetachHooks = {},
  { follow = false }: { readonly follow?: boolean } = {},
): Promise<LocalProjectEntry | undefined> {
  const entry = await entryOf(deps.cache(), dbName)
  if (entry.projectId === undefined || isLocalOnlyDatabase(dbName)) {
    throw new Error(`${dbName} is not a copy of a server project.`)
  }
  const source = deps.database(dbName)
  const newDbName = `${LOCAL_PROJECT_PREFIX}${deps.uuid()}`
  const copy = deps.database(newDbName)
  /** Whether the copy has been listed in the index, after which it is the project itself. */
  let listed = false
  /**
   * Whether the copy came with a wrap this device opens, judged once, on the first attempt: a
   * second attempt would find the keys the first one minted and mistake them for inherited.
   */
  let inherited: boolean | undefined
  const discard = async (): Promise<void> => {
    await copy.destroy().catch(() => undefined)
    deps.forget(newDbName)
  }

  try {
    for (let attempt = 0; attempt < DETACH_ATTEMPTS; attempt += 1) {
      const before = (await source.info()).update_seq
      // Everything but the `project` document, which is the service's and carries `serverDb`;
      // the copy gets its own below. Copying again copies only what is missing.
      const copied = await source.replicate.to(copy, {
        filter: (doc: { _id: string }) => doc._id !== PROJECT_DOCUMENT_ID,
      })
      if (copied.doc_write_failures > 0) {
        throw new Error(`${copied.doc_write_failures} documents could not be copied.`)
      }
      await writeProjectDocument(copy, entry.name, entry.client)
      // Keyed before it is listed, as every local project is born keyed. A keyless copy (codes
      // never encrypted) would otherwise refuse every secret write, and since it never
      // replicates, no wrap can ever arrive to lift that. A copy with wraps keeps them: minting
      // beside a DEK would strand it. Idempotent, so a second attempt reuses the first's keys.
      inherited ??= (await resolveKeyState(copy))?.kind === 'unlocked'
      const keys = await ensureProjectKeys(copy, deps.projectKeys ?? mintProjectKeys)
      if (keys.kind === 'unlocked') await encryptPlaintextDevices(copy, keys)

      const detached: LocalProjectEntry = {
        dbName: newDbName,
        name: entry.name,
        ...clientField(entry.client),
        ...accountField(entry.account),
        // Stamped only: following is per account (`keptCopySteps`), so an unstamped link would
        // never be followed and only promise changes on the row that never come.
        ...(follow && inherited && entry.account !== undefined
          ? { keptFrom: { projectId: entry.projectId, dbName } }
          : {}),
        // When this device first knew the project, not when it was detached, as indexing keeps it.
        createdAt: entry.createdAt,
      }
      const outcome = await withDestroyLock(
        dbName,
        async (): Promise<'done' | 'changed' | 'lost'> => {
          const current = (await deps.cache().readLocalProjects()).find(
            (candidate) => candidate.dbName === dbName,
          )
          if (current === undefined || current.projectId !== entry.projectId) return 'lost'
          if ((await source.info()).update_seq !== before) return 'changed'
          // Bookkeeping before the destroy, unlike `destroyLocalProject`: the data's safety hangs
          // on the copy being listed, not on the source going, so a failure between the two must
          // leave the copy listed rather than the orphan — see the destroy note above.
          await deps.cache().addLocalProject(detached)
          listed = true
          await deps.cache().removeLocalProject(dbName)
          hooks.beforeDestroy?.(newDbName)
          try {
            await source.destroy().catch(() => undefined)
          } finally {
            deps.forget(dbName)
          }
          return 'done'
        },
      )
      if (outcome === 'done') return detached
      if (outcome === 'lost') {
        await discard()
        return undefined
      }
    }
    throw new Error(`${dbName} is still being written to.`)
  } catch (error) {
    // A copy that never became the project leaves no trace; one that did is kept, listed.
    if (!listed) await discard()
    throw error
  }
}

/** A kept copy's pull from its server project; `pullServerChanges` in `composition.ts`. */
export type KeptCopyPull = (
  into: PouchDB.Database,
  serverDbName: string,
) => Promise<{ pulled: number; failed: number; docIds: readonly string[] }>

/** What one {@link pullKeptChanges} did: documents written, and documents that could not be. */
export interface KeptPullOutcome {
  readonly pulled: number
  readonly failed: number
}

/** The index entry for `dbName`, or `undefined` when none is listed. */
async function findEntry(
  cache: LocalCache,
  dbName: string,
): Promise<LocalProjectEntry | undefined> {
  return (await cache.readLocalProjects()).find((candidate) => candidate.dbName === dbName)
}

/**
 * Brings members' changes to the server project into the copy its owner kept (#429), once.
 *
 * **Reads the server, never writes it**: `pull` is a one-shot, checkpoint-free pull of devices
 * and schema markers only (`pullServerChanges`). Whatever arrived is then put in this copy's
 * shape: a conflict between a member's edit and the owner's is merged and any plaintext code
 * sealed ({@link encryptPlaintextDevices}), so both sides' remarks survive and nothing lands at
 * rest unencrypted. A schema marker is checked as live sync checks one (#373), and the views
 * re-read when the copy is the open project.
 *
 * **Never reopens a copy that is gone.** `rawDatabase` creates a store on open, so the entry is
 * read first, under the database's shared Web Lock (`db/db-lock.ts`), and the handle opened
 * there: a delete takes the exclusive lock across its destroy and its entry removal, so inside
 * the shared one an entry that is listed is a database that exists. A delete that lands while the
 * pull runs destroys this very handle, and the pull's writes then fail rather than recreate it.
 * The lock is not held across the pull itself: every write takes the shared lock again, and a
 * delete queued between the two would wait for this one while this one's writes waited for it.
 *
 * Also nothing for a copy that is not linked (any more), or whose promotion has begun (an id on a
 * local-only entry). A copy whose key this device cannot open (yet) answers `'locked'`: sealing
 * needs the unlocked DEK, and escrow recovery may yet bring it, so the link must stay.
 *
 * @returns what was pulled; `'locked'` when the copy's key is not open here; `undefined` when
 *   there is nothing to follow
 */
export async function pullKeptChanges(
  dbName: string,
  pull: KeptCopyPull,
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<KeptPullOutcome | 'locked' | undefined> {
  const prepared = await withWriteLock(dbName, async () => {
    const entry = await findEntry(deps.cache(), dbName)
    if (entry?.keptFrom === undefined || entry.projectId !== undefined) return undefined
    const copy = deps.database(dbName)
    const keyState = await resolveKeyState(copy)
    if (keyState?.kind !== 'unlocked') return 'locked' as const
    return { copy, keyState, from: entry.keptFrom }
  })
  if (prepared === undefined || prepared === 'locked') return prepared
  const { pulled, failed, docIds } = await pull(prepared.copy, prepared.from.dbName)
  // Every time, not only after a pull that wrote: a seal that failed after an earlier pull's
  // write leaves plaintext at rest, and the next pull, finding nothing new, must still finish it
  // before a final step may call the copy done. Cheap when there is nothing to seal.
  await encryptPlaintextDevices(prepared.copy, prepared.keyState, deps.now)
  if (pulled > 0) {
    // Under the lock again: the schema check opens the database by name, which must not
    // recreate a copy deleted since the pull.
    await withWriteLock(dbName, async () => {
      if ((await findEntry(deps.cache(), dbName)) === undefined) return
      recheckSchemaOnInboundMarkers(dbName, docIds)
      if (currentProjectDatabaseName() === dbName) {
        window.dispatchEvent(new CustomEvent(PROJECT_DATA_CHANGED))
      }
    })
  }
  return { pulled, failed }
}

/**
 * Ends a kept copy's link to its server project (#429): {@link LocalProjectEntry.keptFrom} is
 * removed and the copy is an ordinary local project from then on. A no-op for an entry that is
 * gone.
 *
 * Only that field, applied to the entry as stored at the write (`updateLocalProject`'s
 * compare-and-swap): a promotion recording its `projectId` meanwhile keeps it, where rewriting
 * a snapshot read earlier would erase it and let the next attempt create a second server
 * project. Under the shared Web Lock, as {@link pullKeptChanges} reads.
 */
export async function unlinkKeptCopy(
  dbName: string,
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<void> {
  await withWriteLock(dbName, () =>
    deps.cache().updateLocalProject(dbName, { keptFrom: undefined }),
  )
}

/**
 * Deletes a local project's data and forgets it.
 *
 * **The caller must stop replication of this database first** (a running sync would recreate or
 * fight the destroy) **and must not leave it as the current project** - views holding its
 * repositories would fail after the handle is forgotten.
 *
 * Destroy first, entry second: if the destroy fails the project stays listed and can be tried
 * again, whereas the other order would strand a database nothing names. The memoised handle is
 * dropped either way, because after a failed destroy it may point at a half-removed store.
 */
export async function destroyLocalProject(
  dbName: string,
  deps: LocalProjectDependencies = localProjectDefaults,
): Promise<void> {
  try {
    await deps.database(dbName).destroy()
  } finally {
    deps.forget(dbName)
  }
  await deps.cache().removeLocalProject(dbName)
}

/**
 * The adopted catalogue's key state: the DEK it already has, else a freshly minted one.
 *
 * Why resolve before minting: an adoption interrupted after its key write left `key:<own kid>`
 * behind, and a second DEK minted over it would strand everything the first one encrypted. So
 * an own wrap is reused, and a catalogue holding only other devices' wraps resolves *locked* and
 * is left that way — minting beside a DEK this device cannot open helps nothing. Only a
 * catalogue with no `key:*` documents at all gets new keys (decision 1: escrow-wrapped too when
 * the escrow key is cached).
 *
 * Cross-tab safety comes from the wrap's id, not a lock: `key:<own kid>` is the same id in every
 * tab of this browser, so a second minter — another tab, or the catalogue's own key-state
 * provider, which keys it at open (#336) — loses with a 409 before writing anything else and
 * answers the winner's DEK (`ensureProjectKeys`).
 */
async function catalogueKeyState(
  database: PouchDB.Database,
  deps: LocalProjectDependencies,
): Promise<KeyState> {
  return ensureProjectKeys(database, deps.projectKeys ?? mintProjectKeys)
}

/**
 * Whether the catalogue holds anything the user made: any document but its `key:*` wraps (and
 * `_design/*`, should one ever exist). Ruling C-R7 judges "empty" by this, not by `doc_count`:
 * since #336 the catalogue is keyed whenever it is opened, so an unused one holds its keys and
 * nothing else — harmless, and not a project anybody made.
 */
async function holdsUserContent(database: PouchDB.Database): Promise<boolean> {
  const { rows } = await database.allDocs()
  return rows.some(
    (row) => !row.id.startsWith(PROJECT_KEY_PREFIX) && !row.id.startsWith('_design/'),
  )
}

/**
 * Makes today's single `project_local` catalogue the first local project, keyed and encrypted
 * like every other project (#331).
 *
 * Idempotent: if it is already indexed nothing is written, so a later call with another name
 * never renames it. A `project` document that is already there (the index was lost, the
 * database survived) is respected over the name offered, because it is what the user last saw.
 *
 * **Crash-safe order: keys, `project` document, device rewrites, index entry.** The keys come
 * first so no device is ever rewritten under a key that does not exist; the index entry comes
 * last because it is what ends adoption — a run that dies anywhere before it is simply run again
 * by the next read, which reuses the keys it finds ({@link catalogueKeyState}) and rewrites only
 * the devices still in plaintext ({@link encryptPlaintextDevices}). Once the keys land, this
 * handle's memoised key state is dropped (`refreshProjectKeyState`): a view that read the
 * keyless catalogue first memoised "plaintext", and would otherwise pass the new ciphertext on.
 *
 * An empty `project_local` is adopted only on a device that has **never known a project**
 * (ruling C-R7, refined): nothing indexed and no server list remembered. A brand-new device then
 * has one project, under the default name (#389), rather than a page with nothing to open and
 * nowhere to record a device. A signed-in browser passes `adoptEmpty: false`: there the account's
 * default project is decided once its server list is known (`projects-controller.ts`) — on a
 * plan that syncs a synchronized one, beside which an adopted catalogue would be a second, local
 * project; on Free this very catalogue, adopted then. Anywhere else an empty catalogue would be
 * a project nobody made — beside other projects, or for a Home account that has just removed
 * their last local copy, whose projects are on the server and whose plan it would count against.
 *
 * An entry an earlier build adopted without a name — it asked for one on the projects page,
 * which no longer does (#389) — is given `name`, and so is a nameless `project` document such a
 * build wrote before dying short of the index entry; a named one is never renamed.
 *
 * @param name what to call it, used only when it has no name yet
 * @param options.adoptEmpty whether a catalogue without user content may be adopted (default);
 *   one holding user content is adopted either way, because its data must never be left out
 * @returns whether this call indexed the catalogue: false when it already was, or was declined
 */
export async function adoptLegacyCatalogue(
  name: string,
  deps: LocalProjectDependencies = localProjectDefaults,
  { adoptEmpty = true }: { readonly adoptEmpty?: boolean } = {},
): Promise<boolean> {
  const cache = deps.cache()
  const indexed = await cache.readLocalProjects()
  const adopted = indexed.find((entry) => entry.dbName === PROJECT_DATABASE_NAME)
  if (adopted !== undefined) {
    if (adopted.name.trim() === '' && name !== '') {
      await renameLocalProject(PROJECT_DATABASE_NAME, name, deps)
    }
    return false
  }

  const database = deps.database(PROJECT_DATABASE_NAME)
  // `rawDatabase` creates the store on open, so existence is judged by content. An empty one is
  // adopted only as the device's first project; see above.
  if (!(await holdsUserContent(database))) {
    if (!adoptEmpty) return false
    const known = indexed.length > 0 || (await cache.readProjects()).length > 0
    if (known) return false
  }
  const keyState = await catalogueKeyState(database, deps)
  refreshProjectKeyState(PROJECT_DATABASE_NAME)
  const found = await readProjectDocument(database)
  // A blank name is no name: an earlier build wrote one, then died before the index entry.
  const nameless = found !== undefined && found.name.trim() === '' && name !== ''
  if (found === undefined || nameless) await writeProjectDocument(database, name, found?.client)
  const existing = nameless ? { ...found, name } : found
  // Locked (another device's DEK only) leaves the codes as they are: there is nothing to seal
  // them with, and the repository would refuse the writes anyway.
  if (keyState.kind === 'unlocked') await encryptPlaintextDevices(database, keyState, deps.now)

  await cache.addLocalProject({
    dbName: PROJECT_DATABASE_NAME,
    name: existing?.name ?? name,
    ...clientField(existing?.client),
    // Whose it is, as a created project is stamped: signed in, the account's default (#389).
    // Best effort: an account not yet known leaves it unstamped, as adoption always did.
    ...accountField(await deps.account().catch(() => undefined)),
    createdAt: deps.now(),
  })
  return true
}
