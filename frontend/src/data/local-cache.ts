/**
 * `mm-local`: what the server has told this browser, kept so the browser stays usable without
 * one.
 *
 * A PouchDB database that **exists only here and is never given a remote counterpart**. It
 * caches the two things that are server-only in an application where everything else works
 * offline — the profile now, the project list at M5 (ADR 0012).
 *
 * ## It is a cache, not a source of truth, and the distinction is a security one
 *
 * **A permission check that reads `mm-local` is a defect.** The cache decides what the client
 * *attempts*; CouchDB's `_security` decides what *succeeds*. Any code that consults this to
 * decide whether something is allowed has moved an authorisation decision onto the machine of
 * the person it is meant to constrain — where it can be edited in a devtools console.
 *
 * ## Never synchronised, structurally
 *
 * The issue asks for a test that fails if anything calls `sync()` on this database. There is
 * one. But the stronger guarantee is the shape: {@link LocalCache} exposes reading, writing and
 * clearing, and **never hands back the PouchDB handle**. A caller cannot replicate what it
 * cannot reach, so "nobody synced it" stops being a thing to remember and becomes a thing that
 * cannot be expressed.
 *
 * That matters more than tidiness. Replicating this database would push a *cached copy of
 * server state* back at the server as though it were user data — and pull other people's
 * cached state down.
 *
 * @module
 */

import { isConflict } from './errors.js'

/** What is cached about the signed-in user. */
export interface CachedProfile {
  /** The CouchDB user name, `google|1234`. */
  readonly sub: string
  /** BCP 47, as the profile endpoint returns it. `undefined` means "follow the browser". */
  readonly locale?: string
  readonly email?: string
  readonly name?: string
  /**
   * The account's plan, as the server reported it. A plain string: it is whatever an older or
   * newer build wrote, and `planOf` decides what this build makes of it.
   */
  readonly plan?: string
  /** The server's project limit for the account; `-1` is unlimited. */
  readonly projectLimit?: number
  /** What the account's plan includes today, as the server reported it; `-1` is unlimited. */
  readonly planProjectLimit?: number
  /**
   * People besides the owner each project the account owns may hold (#415), as the server
   * reported it; `-1` is unlimited.
   */
  readonly memberLimit?: number
  /**
   * The plan the account is waiting for, as the server reported it (#224). A plain string, for
   * the reason `plan` is one; `cachedRequest` decides what this build makes of it.
   */
  readonly planRequested?: string
  /** When the account joined the waitlist or last changed the plan, ISO-8601. */
  readonly requestedAt?: string
  /**
   * The Stripe subscription as the profile's `billing` last reported it (#263). `unknown`: it is
   * whatever an older or newer build wrote, and `cachedBilling` decides what this build makes
   * of it.
   */
  readonly billing?: unknown
  /**
   * The account's state as the profile's `account` last reported it (#432). `unknown`, for the
   * reason `billing` is: `cachedAccount` decides what this build makes of it.
   */
  readonly account?: unknown
  /** When this was fetched, ISO-8601. For showing how stale a cached answer is. */
  readonly fetchedAt: string
}

/** The document id the profile is cached under. One user per browser profile. */
export const PROFILE_ID = 'cache:profile'

/**
 * The plan matrix as `GET /plans` last answered it, kept so the upgrade dialog compares the
 * published plans offline too.
 *
 * `matrix` is `unknown` deliberately: it is whatever an older or newer build wrote, and the
 * reader's shape guard decides what this build makes of it — the posture {@link CachedProfile}
 * takes with `plan`.
 */
export interface CachedPlanMatrix {
  readonly matrix: unknown
  /** When it was fetched, ISO-8601. For showing how stale a cached answer is. */
  readonly fetchedAt: string
}

/** The document id the plan matrix is cached under. */
export const PLAN_MATRIX_ID = 'cache:plans'

/**
 * The plans `GET /billing` last said this deployment sells (#263), kept so the account page
 * knows offline that a subscription can be bought here, and says it needs a connection rather
 * than saying nothing. An empty list is an answer: the deployment has no Stripe (a 404).
 *
 * The offer is the deployment's, not the account's, so it is not personal data and survives a
 * change of account like the plan matrix. `plans` is `unknown` for the reason
 * {@link CachedPlanMatrix} gives for `matrix`.
 */
export interface CachedBillingOffer {
  readonly plans: unknown
  /** When it was fetched, ISO-8601. */
  readonly fetchedAt: string
}

/** The document id the billing offer is cached under. */
export const BILLING_OFFER_ID = 'cache:billing'

/**
 * The escrow public key as `GET /escrowkey` last answered it (#301), kept so a project born
 * offline can still be given its escrow wrap from what was heard while online.
 *
 * All three fields are the server's verbatim. The kid is the full SHA-256 of the SPKI, and it
 * travels with the key because a wrap written under a stale kid would be rejected at
 * provisioning — the reader compares, it does not derive.
 */
export interface CachedEscrowKey {
  /** SHA-256 of the SPKI, 64 lowercase hex chars, as the server derives it. */
  readonly kid: string
  /** The wrapping algorithm, `RSA-OAEP-256` today. */
  readonly alg: string
  /** The SubjectPublicKeyInfo DER, standard base64. */
  readonly publicKey: string
  /** When it was fetched, ISO-8601. For showing how stale a cached answer is. */
  readonly fetchedAt: string
}

/** The document id the escrow key is cached under. One escrow key per deployment. */
export const ESCROW_KEY_ID = 'cache:escrowkey'

/** Whether this device holds a replica of a project, as opposed to being allowed to. */
export type ProjectLocalState =
  /** The replica is here and the project opens with no connectivity. */
  | 'downloaded'
  /** Listed by the server, never opened on this device. */
  | 'not-downloaded'

/**
 * A project as the server described it.
 *
 * Deliberately **not** the whole of `GET /projects`. This is a cache of the questions an
 * offline list has to answer — what is it called, who is it for, may I write to it, is it put
 * away, which database is it — and every field beyond those is a second copy of a schema to keep
 * in step for no reader.
 */
export interface ServerProject {
  readonly projectId: string
  readonly dbName: string
  readonly name: string
  readonly role: 'owner' | 'manage' | 'write' | 'read'
  /** Who the project is for, when the server named one. Absent rather than empty. */
  readonly client?: string
  /**
   * Whether the server has put the project away. Optional because lists cached by older builds
   * lack it; absent reads as not archived. Cached because an offline projects page has to open
   * an archived project's copy read-only, and must not count it.
   */
  readonly archived?: boolean
  /**
   * Over its owner's plan limit, and so refusing writes (#211, #284). Cached because an offline
   * page must open the copy non-editable and say why. Optional, as `archived` is: lists cached
   * by older builds lack it, and absent reads as writable.
   */
  readonly readOnly?: boolean
  /** When the read-only grace ends, in seconds since the epoch; absent when not heard. */
  readonly graceUntil?: number
  /** Archived by the grace's end rather than by a person; absent reads as `false`. */
  readonly autoArchived?: boolean
  /** When the server may hard-delete the archived project, in seconds since the epoch. */
  readonly deleteAfter?: number
  /**
   * The owner chose to keep it writable when a scheduled downgrade takes effect (#397). Cached so
   * an offline page still shows the choice; absent reads as no choice.
   */
  readonly keepOnDowngrade?: boolean
}

/**
 * A cached project: what the server said, plus what this device knows about its own copy.
 *
 * The two halves have **different owners and different lifetimes**, which is the whole reason
 * this type is not simply {@link ServerProject}. The server's half is replaced wholesale every
 * time the list is fetched; the local half is written by this device and has to survive that.
 */
export interface CachedProject extends ServerProject {
  /**
   * What this device actually has.
   *
   * Not redundant with being listed at all: the server says what you *may* open, and this says
   * what you can open *right now, here*. They diverge constantly, and only this one answers the
   * question a user asks when the train goes into a tunnel.
   */
  readonly localState: ProjectLocalState
  /**
   * Whether access to this project has gone while a copy of it is still on this device.
   *
   * Set from either direction — a list that no longer mentions it, or a replication the server
   * refused — because a user whose project vanishes without explanation concludes the
   * application lost it.
   */
  readonly accessRemoved: boolean
  /** When the server's half was last fetched, ISO-8601. For saying how stale a list is. */
  readonly fetchedAt: string
}

/**
 * A project database that lives on this device and is listed in the index.
 *
 * The index exists because IndexedDB cannot be enumerated portably (`indexedDB.databases()` is
 * missing from Firefox before 126), so "which databases does this browser hold for me" has to be
 * written down. It names every local-only project and every downloaded copy of a server one.
 *
 * Stored and read back whole, unvalidated, so an optional field such as {@link keptFrom} survives
 * every rewrite that spreads the stored entry (`updateLocalProject`, `setLocalClient`).
 */
export interface LocalProjectEntry {
  /** The PouchDB name: `project_local_<uuid>`, `project_local`, or a server `project_<id>`. */
  readonly dbName: string
  /** What the project is called. Mirrors the `project` document so a list needs no database. */
  readonly name: string
  /** Who the project is for. Absent rather than empty. */
  readonly client?: string
  /**
   * The server's id for it once it has one. Absent while local-only — except on a local-only
   * database whose promotion has started but not finished: see {@link isLocalOnlyDatabase}.
   */
  readonly projectId?: string
  /**
   * The caller's role on the server project, as last heard when the copy was made or refreshed.
   *
   * Recorded so the projects page can tell a downloaded *shared* project from an owned one when
   * no server list is to hand: owned ones count against the limit and follow the owner's plan.
   * Absent on a copy with a `projectId` reads as owner: counting a project that may be shared
   * can refuse a create that would have fitted, while the opposite reading could create past
   * the limit. Promoting writes `owner`; downloading writes the role the server reported.
   * Meaningless while local-only.
   */
  readonly role?: 'owner' | 'manage' | 'write' | 'read'
  /**
   * The signed-in account (the profile's `sub`) that put this entry in the index — whose copy
   * it is, not who owns the project on the server (`role` speaks to that). Absent on an entry
   * made while signed out, and on entries that predate the field, until the first account
   * signed in here claims a local-only one ({@link LocalCache.claimLocalProject}, #391). The
   * projects page hides an entry whose account is somebody else's; the data
   * itself stays on the device (hiding is listing, removal is a sign-out's decision).
   */
  readonly account?: string
  /**
   * The server project a kept copy still picks members' changes up from (#429): set when a
   * Free-bound owner keeps a still-writable server project on this device before the paid period
   * ends, and removed once the server project turns read-only, is archived, or is no longer
   * listed (`keptCopySteps` in `projects-model.ts`). Only ever on a local-only database.
   *
   * A field of its own rather than {@link projectId}: rows are matched to server projects by
   * `projectId` and `dbName`, and a kept copy carrying the id would be read as that project's
   * replica — counted, replicated and offered its actions. This link is read by nothing but the
   * one-way pull (`pullKeptChanges` in `local-projects.ts`), which only reads from the server.
   */
  readonly keptFrom?: { readonly projectId: string; readonly dbName: string }
  /** When this device first knew of the project, ISO-8601. */
  readonly createdAt: string
}

/**
 * Changes to a {@link LocalProjectEntry}: each field given is set, and one given as `undefined`
 * is removed. See {@link LocalCache.updateLocalProject}.
 */
export type LocalProjectPatch = {
  readonly [K in keyof Omit<LocalProjectEntry, 'dbName'>]?: LocalProjectEntry[K] | undefined
}

/**
 * Whether a database name is a local-only project's: today's `project_local` catalogue or a
 * `project_local_<uuid>`.
 *
 * **The name, not the entry's `projectId`, says whether the data is anywhere else.** A promotion
 * records the server's id on the local-only entry the moment `POST /projects` answers, so that a
 * retry does not create a second project, and the data only reaches the server-named copy
 * later. Until it has, the entry has an id and the data is still only here: anything deciding
 * whether a database may be thrown away (signing out, the projects page) has to ask this.
 */
export function isLocalOnlyDatabase(dbName: string): boolean {
  return dbName === 'project_local' || dbName.startsWith('project_local_')
}

/** The id prefix that makes the local index a contiguous, listable key range. */
const LOCAL_PROJECT_PREFIX = 'local:project:'

/** The document id one index entry is stored under. */
const localProjectId = (dbName: string): string => `${LOCAL_PROJECT_PREFIX}${dbName}`

/** The id prefix that makes cached projects a contiguous, listable key range. */
const PROJECT_PREFIX = 'cache:project:'

/** Higher than anything a project id can contain; CouchDB's documented convention. */
const HIGHEST_ID_CHARACTER = '\uFFF0'

/** The document id one project is cached under. */
const projectCacheId = (projectId: string): string => `${PROJECT_PREFIX}${projectId}`

/** A cached project as PouchDB stores it, with the bookkeeping a rewrite needs. */
type StoredProject = CachedProject & { readonly _id: string; readonly _rev: string }

/** How many times a cache mutation re-reads after losing a revision race. */
const WRITE_ATTEMPTS = 3

/** Reading and writing what the server said. Deliberately small. */
export interface LocalCache {
  /** The cached profile, or `undefined` if the server has never been reached. */
  readProfile(): Promise<CachedProfile | undefined>
  /** Replaces the cached profile. */
  writeProfile(profile: CachedProfile): Promise<void>
  /**
   * Forgets the cached profile, and only it; a no-op when none is cached.
   *
   * Called when a different refresh token is stored (`pouchRefreshTokenStore`): a new sign-in,
   * which may be somebody else's, because an expired session keeps local data. The profile
   * cached is the previous account's until the new one is fetched; read in that window, it
   * would stamp and filter the newcomer's projects as the previous account's.
   */
  clearProfile(): Promise<void>
  /** The cached plan matrix, or `undefined` if `GET /plans` has never answered. */
  readPlanMatrix(): Promise<CachedPlanMatrix | undefined>
  /** Replaces the cached plan matrix. */
  writePlanMatrix(cached: CachedPlanMatrix): Promise<void>
  /** The cached billing offer, or `undefined` if `GET /billing` has never answered. */
  readBillingOffer(): Promise<CachedBillingOffer | undefined>
  /** Replaces the cached billing offer. */
  writeBillingOffer(cached: CachedBillingOffer): Promise<void>
  /** The cached escrow key, or `undefined` if `GET /escrowkey` has never answered. */
  readEscrowKey(): Promise<CachedEscrowKey | undefined>
  /** Replaces the cached escrow key — a rotation replaces, two keys would be two answers. */
  writeEscrowKey(cached: CachedEscrowKey): Promise<void>
  /**
   * Every project this browser knows of, in id order.
   *
   * Id order rather than anything a person would recognise: display order is a question about
   * locale and about what the list is sorted by that day, and answering it here would put a
   * collation decision in the storage layer.
   */
  readProjects(): Promise<CachedProject[]>
  /**
   * Replaces the server's half of the list, leaving each project's local half alone.
   *
   * A project the list no longer mentions is **removed if this device holds nothing of it**,
   * and kept but marked {@link CachedProject.accessRemoved} if it does. A project that
   * reappears has that mark cleared, because being re-granted is ordinary.
   *
   * @param projects the list exactly as the server gave it
   * @param fetchedAt when it was fetched; this package holds no clock
   */
  writeProjects(projects: readonly ServerProject[], fetchedAt: string): Promise<void>
  /** Records that this device has, or no longer has, a replica. */
  setLocalState(projectId: string, state: ProjectLocalState): Promise<void>
  /**
   * Records that the server refused replication of this project.
   *
   * Does nothing for a project the cache has never heard of: there is no name to show and
   * nothing on this device to explain, so inventing an entry would put a row in the list that
   * says only that something went wrong somewhere.
   */
  markAccessRemoved(projectId: string): Promise<void>
  /** Every project database this device holds, in id order (the prefix is constant, so name order). */
  readLocalProjects(): Promise<LocalProjectEntry[]>
  /**
   * Lists a database in the index. Re-adding a name replaces its entry, so adopting twice is
   * harmless.
   */
  addLocalProject(entry: LocalProjectEntry): Promise<void>
  /**
   * Changes an entry's fields. Does nothing for a name that is not indexed: inventing an entry
   * would claim a database this device may not hold.
   *
   * A field patched to `undefined` is removed (#429: ending a kept copy's link). Applied to the
   * entry as stored at the write, compare-and-swap on its `_rev`, so a field another path wrote
   * meanwhile — a promotion's `projectId` — survives, where rewriting a snapshot would drop it.
   */
  updateLocalProject(dbName: string, patch: LocalProjectPatch): Promise<void>
  /**
   * Stamps an entry with `account` if, and only if, it has no account yet (#391): the first
   * account signed in on this device claims what was made while nobody was, so the next one
   * does not see it. Does nothing for a name that is not indexed, or an entry already stamped,
   * or once the cached profile no longer names `account` (checked just before the write).
   *
   * Why its own operation rather than {@link updateLocalProject}: a patch would overwrite a stamp
   * another tab wrote since the caller read the entry. Here the "unstamped" test is made on the
   * entry as stored at the write, under the same compare-and-swap on its `_rev`, so of two tabs
   * claiming for two accounts exactly one wins and the other leaves the entry alone.
   */
  claimLocalProject(dbName: string, account: string): Promise<void>
  /** Removes an entry, if there is one. Does not touch the database itself. */
  removeLocalProject(dbName: string): Promise<void>
  /**
   * Removes everything, the local index included (it lives in this database).
   *
   * Called on sign-out. The cache holds a name and an email address, which are the
   * signed-in user's and nobody else's — leaving them behind on a shared machine is the
   * whole reason this exists as an operation rather than as a comment.
   */
  clear(): Promise<void>
}

/** PouchDB reports a missing document with `status: 404`; everything else is a real failure. */
function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
  )
}

/** A row `bulkDocs` reports as a failure. */
function isBulkFailure(result: unknown): boolean {
  return typeof result === 'object' && result !== null && 'error' in result
}

/**
 * Builds the cache over an open database.
 *
 * @param database an open PouchDB database, supplied by the caller — this package constructs
 *   none, for the reason in `index.ts`
 */
export function localCache(database: PouchDB.Database): LocalCache {
  /** A stored document as the cached project it is, without the PouchDB bookkeeping. */
  const asCachedProject = (document: unknown): CachedProject => {
    const { _id, _rev, ...project } = document as CachedProject & {
      _id: string
      _rev: string
    }
    return project as CachedProject
  }

  /** Every cached project as stored, its bookkeeping included, for the writes that replace them. */
  const storedProjects = async (): Promise<StoredProject[]> => {
    const { rows } = await database.allDocs({
      startkey: PROJECT_PREFIX,
      endkey: `${PROJECT_PREFIX}${HIGHEST_ID_CHARACTER}`,
      include_docs: true,
    })
    return rows.flatMap((row) => (row.doc ? [row.doc as unknown as StoredProject] : []))
  }

  /**
   * Changes one cached project in place, doing nothing if it is not there.
   *
   * Read for the `_rev` each time rather than held in memory, for the reason `writeProfile`
   * gives: two tabs writing this cache is ordinary.
   */
  const amend = async (
    projectId: string,
    change: (project: CachedProject) => CachedProject | undefined,
  ): Promise<void> => {
    for (let remaining = WRITE_ATTEMPTS; ; remaining -= 1) {
      let stored: StoredProject | undefined
      try {
        stored = (await database.get(projectCacheId(projectId))) as unknown as StoredProject
      } catch (error) {
        if (isMissing(error)) return
        throw error
      }

      const changed = change(asCachedProject(stored))
      try {
        await database.put({
          ...(changed ?? {}),
          _id: projectCacheId(projectId),
          _rev: stored._rev,
          ...(changed === undefined ? { _deleted: true } : {}),
        } as unknown as PouchDB.Core.PutDocument<object>)
        return
      } catch (error) {
        if (!isConflict(error) || remaining <= 1) throw error
      }
    }
  }

  /**
   * Replaces, changes or deletes one index entry, retrying when another tab wins the revision.
   *
   * Same retry as {@link amend}, over a different key range: `change` receives the stored entry
   * (or `undefined`) and returns what to store, or `undefined` to delete it. Returning the very
   * entry it was given means "leave it": nothing is written, so a conditional change such as
   * {@link LocalCache.claimLocalProject} costs no revision when its condition does not hold.
   * `stillWanted`, when given, is asked just before each put; answering false abandons the write,
   * for a change that depends on state outside the entry (the cached profile).
   */
  const rewriteEntry = async (
    dbName: string,
    change: (stored: LocalProjectEntry | undefined) => LocalProjectEntry | undefined,
    stillWanted: () => Promise<boolean> = async () => true,
  ): Promise<void> => {
    const id = localProjectId(dbName)
    for (let remaining = WRITE_ATTEMPTS; ; remaining -= 1) {
      let stored: (LocalProjectEntry & { _rev: string }) | undefined
      try {
        stored = (await database.get(id)) as unknown as LocalProjectEntry & { _rev: string }
      } catch (error) {
        if (!isMissing(error)) throw error
      }

      const { _id, _rev, ...entry } = (stored ?? {}) as LocalProjectEntry & {
        _id?: string
        _rev?: string
      }
      const given = stored === undefined ? undefined : (entry as LocalProjectEntry)
      const changed = change(given)
      if (changed === given) return
      // Asked on every attempt, as late as it can be: the last moment before the write.
      if (!(await stillWanted())) return
      try {
        await database.put({
          ...(changed ?? {}),
          _id: id,
          ...(stored === undefined ? {} : { _rev: stored._rev }),
          ...(changed === undefined ? { _deleted: true } : {}),
        } as unknown as PouchDB.Core.PutDocument<object>)
        return
      } catch (error) {
        if (!isConflict(error) || remaining <= 1) throw error
      }
    }
  }

  /**
   * One cached document, or `undefined` while nothing has been cached under its id.
   *
   * "Never fetched" is an answer this application acts on rather than a failure. Anything else
   * still throws: a corrupt or inaccessible database is not the same as an empty one.
   */
  const readSingleton = async <T>(id: string): Promise<T | undefined> => {
    try {
      return (await database.get(id)) as unknown as T
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  }

  /**
   * Replaces one cached document wholesale.
   *
   * Read for the `_rev` rather than kept in memory. A cache written from two tabs is ordinary,
   * and a stale `_rev` there is a conflict over a value both tabs agree about.
   */
  const writeSingleton = async (id: string, content: object): Promise<void> => {
    let rev: string | undefined
    try {
      const existing = (await database.get(id)) as unknown as { _rev: string }
      rev = existing._rev
    } catch (error) {
      if (!isMissing(error)) throw error
    }

    await database.put({
      ...content,
      _id: id,
      ...(rev === undefined ? {} : { _rev: rev }),
    } as unknown as PouchDB.Core.PutDocument<object>)
  }

  return {
    async readProfile(): Promise<CachedProfile | undefined> {
      return readSingleton<CachedProfile>(PROFILE_ID)
    },

    async writeProfile(profile: CachedProfile): Promise<void> {
      await writeSingleton(PROFILE_ID, profile)
    },

    async clearProfile(): Promise<void> {
      // A tombstone is fine here, unlike in `clear`: it carries the fixed id, nothing personal.
      const existing = await readSingleton<{ _id: string; _rev: string }>(PROFILE_ID)
      if (existing === undefined) return
      await database.remove(existing._id, existing._rev)
    },

    async readPlanMatrix(): Promise<CachedPlanMatrix | undefined> {
      return readSingleton<CachedPlanMatrix>(PLAN_MATRIX_ID)
    },

    async writePlanMatrix(cached: CachedPlanMatrix): Promise<void> {
      await writeSingleton(PLAN_MATRIX_ID, cached)
    },

    async readBillingOffer(): Promise<CachedBillingOffer | undefined> {
      return readSingleton<CachedBillingOffer>(BILLING_OFFER_ID)
    },

    async writeBillingOffer(cached: CachedBillingOffer): Promise<void> {
      await writeSingleton(BILLING_OFFER_ID, cached)
    },

    async readEscrowKey(): Promise<CachedEscrowKey | undefined> {
      return readSingleton<CachedEscrowKey>(ESCROW_KEY_ID)
    },

    async writeEscrowKey(cached: CachedEscrowKey): Promise<void> {
      await writeSingleton(ESCROW_KEY_ID, cached)
    },

    async readProjects(): Promise<CachedProject[]> {
      return (await storedProjects()).map(asCachedProject)
    },

    async writeProjects(projects: readonly ServerProject[], fetchedAt: string): Promise<void> {
      for (let remaining = WRITE_ATTEMPTS; ; remaining -= 1) {
        const held = new Map(
          (await storedProjects()).map((project) => [project.projectId, project]),
        )

        const writes = projects.map((project) => {
          const existing = held.get(project.projectId)
          held.delete(project.projectId)
          return {
            ...project,
            // The local half, carried across rather than defaulted. A refresh happens on every
            // reconnection, and one that reset this would report every project as not downloaded
            // moments after connectivity returned.
            localState: existing?.localState ?? 'not-downloaded',
            // Cleared, not carried: this project is in the list the server just sent.
            accessRemoved: false,
            fetchedAt,
            _id: projectCacheId(project.projectId),
            ...(existing === undefined ? {} : { _rev: existing._rev }),
          }
        })

        // Whatever the server did not mention. Removed when this device holds nothing of it, and
        // kept with the mark when it does — see `LocalCache.writeProjects`.
        const departed = [...held.values()].map((project) =>
          project.localState === 'downloaded'
            ? { ...project, accessRemoved: true }
            : { _id: project._id, _rev: project._rev, _deleted: true },
        )

        const results = await database.bulkDocs([
          ...writes,
          ...departed,
        ] as unknown as PouchDB.Core.PutDocument<object>[])
        const failures = results.filter(isBulkFailure)
        const conflict = failures.find(isConflict)
        const failure = failures.find((result) => !isConflict(result))
        if (failure !== undefined) throw failure
        if (conflict === undefined) return
        if (remaining <= 1) throw conflict
      }
    },

    async setLocalState(projectId: string, state: ProjectLocalState): Promise<void> {
      await amend(projectId, (project) =>
        state === 'not-downloaded' && project.accessRemoved
          ? undefined
          : { ...project, localState: state },
      )
    },

    async markAccessRemoved(projectId: string): Promise<void> {
      await amend(projectId, (project) => ({ ...project, accessRemoved: true }))
    },

    async readLocalProjects(): Promise<LocalProjectEntry[]> {
      const { rows } = await database.allDocs({
        startkey: LOCAL_PROJECT_PREFIX,
        endkey: `${LOCAL_PROJECT_PREFIX}${HIGHEST_ID_CHARACTER}`,
        include_docs: true,
      })
      return rows.flatMap((row) => {
        if (!row.doc) return []
        const { _id, _rev, ...entry } = row.doc as unknown as LocalProjectEntry & {
          _id: string
          _rev: string
        }
        return [entry as LocalProjectEntry]
      })
    },

    async addLocalProject(entry: LocalProjectEntry): Promise<void> {
      await rewriteEntry(entry.dbName, () => entry)
    },

    async updateLocalProject(dbName, patch): Promise<void> {
      await rewriteEntry(dbName, (stored) => {
        if (stored === undefined) return undefined
        const merged: Record<string, unknown> = { ...stored, ...patch, dbName }
        for (const [key, value] of Object.entries(merged)) {
          if (value === undefined) delete merged[key]
        }
        return merged as unknown as LocalProjectEntry
      })
    },

    async claimLocalProject(dbName: string, account: string): Promise<void> {
      // The profile is asked again right before each write: another tab's sign-in forgets it, or
      // caches the next account's, while a claim begun for the last account is still running.
      const stillThisAccount = async () =>
        (await readSingleton<CachedProfile>(PROFILE_ID))?.sub === account
      await rewriteEntry(
        dbName,
        (stored) =>
          stored === undefined || stored.account !== undefined ? stored : { ...stored, account },
        stillThisAccount,
      )
    },

    async removeLocalProject(dbName: string): Promise<void> {
      await rewriteEntry(dbName, () => undefined)
    },

    async clear(): Promise<void> {
      // `destroy` rather than deleting documents: a deleted document leaves a tombstone that
      // still carries its id, and the point of signing out is that nothing of the previous
      // user remains in this browser.
      await database.destroy()
    },
  }
}
