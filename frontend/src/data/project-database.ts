/**
 * The repositories of one `project_<uuid>` database, and the conflict policy they run under.
 *
 * A project database holds devices, whose rooms are a property of each device (ADR 0021), and
 * layouts (#143, ADR 0023), each a head and a drawing. This is also the one place the merge
 * strategies are wired, to reads and to the change feed alike, so the two cannot disagree.
 *
 * @module
 */

import {
  documentTypeOf,
  type LayoutHead,
  mergeDevice,
  type Revision,
  type StoredDevice,
} from '../domain/index.js'
import {
  type Conflicted,
  type ConflictWatch,
  conflictResolver,
  DEFERRED,
  type MergeStrategy,
  watchConflicts as watchDatabaseConflicts,
} from './conflicts.js'
import {
  isDrawingId,
  keepWinningDrawing,
  type LayoutRepository,
  layoutRepository,
  mergeReadableHeads,
} from './layouts.js'
import {
  anyRevisionCarriesCiphertext,
  type KeyState,
  type KeyStateProvider,
  keyStateOf,
  type Repository,
  repository,
} from './repository.js'
import { readsNewerSchema } from './schema-gate.js'

/** Everything M2 reads and writes in a project database. */
export interface ProjectRepositories {
  readonly devices: Repository<StoredDevice>
  /** Layout heads and drawings (#143). */
  readonly layouts: LayoutRepository
  /**
   * Starts resolving conflicts as replication delivers them.
   *
   * Reads resolve what they touch, which is enough for anything a user is looking at. This is
   * for everything else: ADR 0010 requires resolution on every change event, because a conflict
   * arrives asynchronously by replication, on a device whose user may be doing nothing at all,
   * and `_conflicts` accumulate on every document nobody happens to open.
   *
   * Devices merge with `mergeDevice`, layout heads with `mergeLayoutHead` (over their readable
   * revisions), and a drawing keeps CouchDB's winner. A layout head's deletion also deletes the
   * local drawing: the routine pull leaves drawings on the server, so the drawing's own deletion
   * never arrives, and without this the drawing would stay here with nothing pointing at it.
   *
   * It starts with a sweep of what is already in the database (#457, see `watchConflicts` in
   * `conflicts.ts`): a conflict or a head's deletion that arrived before the watch started, or
   * while the project was locked, is found by the next watch to start. Locked or of a newer
   * schema, the watch writes nothing; that is why the application starts a fresh one when a
   * project's key state changes (`ui/db/project-database.ts`).
   *
   * @param onError called when a resolution fails; unhandled otherwise
   */
  watchConflicts(onError?: (error: unknown) => void): ConflictWatch
}

/** The system clock, as an ISO-8601 UTC string. */
const systemClock = (): string => new Date().toISOString()

/**
 * Builds the repositories for an open project database.
 *
 * @param database an open PouchDB database - this package never opens one, see `repository.ts`
 * @param now the clock; defaults to the system clock, and tests pass their own
 * @param keyState the project's key state (#302), passed to every repository and consulted by
 *   the conflict watch. Omitted means plaintext — see `repository.ts` on the three states.
 */
export function projectRepositories(
  database: PouchDB.Database,
  now: () => string = systemClock,
  keyState?: KeyState | KeyStateProvider,
): ProjectRepositories {
  // One resolver for the database, so a read and the change feed reaching the same conflict at
  // the same moment share one resolution instead of racing to write two.
  // Asked by every operation, and again at every commit point (#373): a marker replication has
  // just delivered stops the next write, merges included.
  const newerSchema = () => readsNewerSchema(database)
  const resolver = conflictResolver(database, async () => !(await newerSchema()))

  const devices = repository<StoredDevice>(
    database,
    'device',
    now,
    (document) => resolver.resolve(document, mergeDevice),
    keyState,
    newerSchema,
  )

  const heads = repository<LayoutHead>(
    database,
    'layout',
    now,
    (document) => resolver.resolve(document, mergeReadableHeads),
    keyState,
    newerSchema,
  )
  const layouts = layoutRepository(database, heads, resolver, now, keyState, newerSchema)

  /**
   * Whether the watch may write now. Locked, it leaves everything alone for the reason the
   * repository's reads do (#302): resolution writes, and the locked contract refuses every
   * write. The conflict keeps replicating untouched and the first unlocked resolver merges it.
   * Of a newer schema, likewise (#373): this build may not know every shape it would be merging.
   */
  const mayWrite = async (): Promise<boolean> =>
    (await keyStateOf(keyState))?.kind !== 'locked' && !(await newerSchema())

  /**
   * Whether a conflict is in the state the read path treats as locked although the project has
   * no key state yet: keyless, with an `enc:` secret on some revision (#333) — device documents
   * that replicated in before their project's key wraps. A merge then would pick scalars by
   * `updatedAt` across ciphertext it cannot read; it waits, and the watch the keys' arrival
   * restarts resolves it.
   */
  const keylessCiphertext = async (document: Conflicted<Revision>): Promise<boolean> =>
    (await keyStateOf(keyState)) === undefined &&
    (await anyRevisionCarriesCiphertext(database, document))

  /**
   * The strategy for a changed document, by id. The change feed reports every document down one
   * channel, so the id is what says which type it is — through `core`'s own prefix table rather
   * than a literal here, because a second copy of "what a device id looks like" is a copy that
   * can drift. A document this application did not write (or no longer writes, like a `room:`
   * document from before ADR 0021) gets none, and is left alone rather than merged by a guess.
   *
   * The casts are the honest shape of a change feed: it yields documents of no particular type,
   * and this is the point at which the id says which one it is.
   */
  const strategyFor = (id: string): MergeStrategy<Revision> | undefined => {
    if (isDrawingId(id)) return keepWinningDrawing
    switch (documentTypeOf(id)) {
      case 'device':
        return mergeDevice as unknown as MergeStrategy<Revision>
      case 'layout':
        return mergeReadableHeads as unknown as MergeStrategy<Revision>
      default:
        return undefined
    }
  }

  return {
    devices,
    layouts,

    watchConflicts(onError?: (error: unknown) => void): ConflictWatch {
      return watchDatabaseConflicts(database, {
        onConflicted: async (document: Conflicted<Revision>) => {
          const merge = strategyFor(document._id)
          // Not ours to merge, ever: handled, so the sweep's checkpoint moves past it.
          if (merge === undefined) return undefined
          if (!(await mayWrite()) || (await keylessCiphertext(document))) return DEFERRED
          return resolver.resolve(document, merge)
        },
        onDeleted: async (id: string) => {
          if (documentTypeOf(id) !== 'layout') return undefined
          if (!(await mayWrite())) return DEFERRED
          return layouts.dropDrawing(id)
        },
        ...(onError === undefined ? {} : { onError }),
      })
    },
  }
}
