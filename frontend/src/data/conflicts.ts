/**
 * Finding conflicts, applying the merge, and removing what lost (ADR 0010).
 *
 * The decision of *how* two conflicting revisions combine lives in `core` — pure functions over
 * plain data, so that every replica computes the same answer independently. This module is the
 * other half: the impure part that reads the losing revisions out of the database, hands them
 * to that decision, writes the result and deletes the branches that lost.
 *
 * The split is the point. CouchDB detects conflicts and picks a winner, but it does not merge:
 * the losing revision stays in the tree where nothing surfaces it, so a remark somebody wrote
 * offline **disappears from the interface without any error anywhere**. Nobody notices, so
 * nobody reports it. Everything here exists to close that gap.
 *
 * @module
 */

import type { Revision } from '../domain/index.js'
import { isConflict } from './errors.js'

/**
 * A document as read with `conflicts: true`.
 *
 * `_conflicts` is an annotation the database adds at read time, not a field of the document.
 * Writing one back is a `doc_validation` failure — so it is stripped before anything is
 * returned or stored, and that is the reason {@link ConflictResolver.resolve} is on the path of
 * every read rather than only of conflicted ones.
 */
export type Conflicted<T> = T & { readonly _conflicts?: readonly string[] }

/**
 * How one document type's conflicting revisions combine into the one to keep.
 *
 * `core`'s `mergeDevice` has this shape. A strategy may be asynchronous, so one that needs a
 * query to decide can still be plugged in.
 */
export type MergeStrategy<T extends Revision> = (winner: T, losers: readonly T[]) => T | Promise<T>

/** Resolves conflicts against one database. */
export interface ConflictResolver {
  /**
   * The document to show, with its conflicts merged away.
   *
   * A document with no conflicts is returned unchanged apart from the stripped annotation, and
   * nothing is written — so this is safe to call on every read.
   */
  resolve<T extends Revision>(document: Conflicted<T>, merge: MergeStrategy<T>): Promise<T>
}

/**
 * How many times a resolution will re-read and try again after losing a race.
 *
 * A 409 here means somebody wrote the document between the read and the merge — the user
 * editing it, or another resolver. Retrying is right, but retrying forever would turn a
 * persistent disagreement into a spin, so it is bounded and the last failure is raised.
 */
const RESOLUTION_ATTEMPTS = 3

/** PouchDB reports a missing document with `status: 404`. */
function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
  )
}

/** The document without the read-time annotation. */
function withoutConflicts<T>(document: Conflicted<T>): T {
  const { _conflicts, ...rest } = document as Conflicted<T> & { _conflicts?: unknown }
  return rest as T
}

/**
 * A canonical string for a document's content, ignoring `_rev`.
 *
 * Used only to answer "would writing this change anything". Keys are sorted because two
 * documents that differ in key order are the same document, and a comparison that said
 * otherwise would write a new revision on every read of a resolved conflict.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== '_rev' && key !== '_conflicts')
      // No equal case: the keys of one object are unique, so a comparator arm for "the same
      // key twice" would be a branch nothing could ever take.
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
      .join(',')}}`
  }
  // `String` rather than a fallback for `undefined`: every value here came out of the database
  // or is on its way in, so it survived JSON, so it is not `undefined`.
  return String(JSON.stringify(value))
}

/** Whether two documents say the same thing, whatever revision each one is. */
function sameContent(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right)
}

/** A row `bulkDocs` reports as a failure. */
function bulkFailure(result: unknown): { readonly name?: string } | undefined {
  return typeof result === 'object' && result !== null && 'error' in result
    ? (result as { readonly name?: string })
    : undefined
}

/**
 * Builds a resolver for one open database.
 *
 * One per database rather than one per repository, because the resolutions of a document must
 * not race each other: a read and the change feed can both reach the same conflict at the same
 * moment, and two resolvers would each merge, each write, and one would lose to the other for
 * no reason. The in-flight resolution is shared instead.
 *
 * @param mayWrite asked immediately before each of the two writes, the merge and the prune
 *   (#373): a project of a newer schema must not be merged by a build that may not know every
 *   shape it holds. Refused before the merge, the winner is answered unresolved; refused between
 *   the two, the merged document stands and the stale branches wait for the next resolver.
 */
export function conflictResolver(
  database: PouchDB.Database,
  mayWrite: () => Promise<boolean> = async () => true,
): ConflictResolver {
  /**
   * Resolutions currently running, by document id.
   *
   * Forgotten on failure as well as success, so a transient error is retried by the next
   * caller rather than remembered as the answer.
   */
  const inFlight = new Map<string, Promise<unknown>>()

  /** Reads every losing revision. They are addressed by revision, so no conflict is lost. */
  const losingRevisions = async <T>(id: string, revisions: readonly string[]): Promise<T[]> =>
    Promise.all(revisions.map(async (rev) => (await database.get(id, { rev })) as unknown as T))

  /**
   * Deletes the branches that lost.
   *
   * A `conflict` here means somebody else already deleted this revision, which is the outcome
   * being asked for; anything else is a real failure and is raised, because a prune that
   * silently did nothing leaves `_conflicts` growing forever and every read paying for it.
   */
  const prune = async (id: string, revisions: readonly string[]): Promise<void> => {
    const results = await database.bulkDocs(
      revisions.map((rev) => ({ _id: id, _rev: rev, _deleted: true })),
    )
    const failures = results
      .map(bulkFailure)
      .filter((failure) => failure !== undefined && failure.name !== 'conflict')

    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Losing revisions of ${JSON.stringify(id)} could not be removed.`,
      )
    }
  }

  /** One attempt: read the losers, merge, write, prune. */
  const attempt = async <T extends Revision>(
    document: Conflicted<T>,
    merge: MergeStrategy<T>,
  ): Promise<T> => {
    const revisions = document._conflicts ?? []
    const winner = withoutConflicts(document)
    if (revisions.length === 0) return winner

    const losers = await losingRevisions<T>(document._id, revisions)
    const merged = withoutConflicts(await merge(winner, losers))

    let current = winner
    if (!(await mayWrite())) return winner
    if (!sameContent(merged, winner)) {
      // Written onto the **winning** branch, whichever revision the merge happened to take its
      // scalars from. The losing branches are about to be deleted, and a merge written onto one
      // of them would be deleted along with it.
      const { rev } = await database.put({ ...merged, _rev: winner._rev })
      current = { ...merged, _rev: rev }
    }

    // Second, never first. Between these two writes the merged document already exists, so an
    // interruption leaves a resolved document with a stale conflict on it — which the next read
    // fixes. The other order has a window where the only copy of somebody's remark is a
    // revision that has just been deleted.
    if (!(await mayWrite())) return current
    await prune(document._id, revisions)
    return current
  }

  /** Re-reads after losing a race, so the retry merges what is actually there now. */
  const reread = async <T extends Revision>(
    document: Conflicted<T>,
  ): Promise<Conflicted<T> | undefined> => {
    try {
      return (await database.get(document._id, { conflicts: true })) as unknown as Conflicted<T>
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  }

  const run = async <T extends Revision>(
    document: Conflicted<T>,
    merge: MergeStrategy<T>,
  ): Promise<T> => {
    let subject = document
    // Unbounded in form, bounded in fact: every path out of the body returns or throws, and the
    // last attempt rethrows. Written this way rather than as a counted loop with a trailing
    // `throw` after it, because that trailing line is unreachable — and an unreachable line is
    // one no test can ever justify.
    for (let remaining = RESOLUTION_ATTEMPTS; ; remaining -= 1) {
      try {
        return await attempt(subject, merge)
      } catch (error) {
        if (!isConflict(error) || remaining <= 1) throw error
        const fresh = await reread(subject)
        // Deleted while we were merging. There is nothing left to resolve, and writing the
        // merge back would resurrect a document somebody removed.
        if (fresh === undefined) return withoutConflicts(subject)
        subject = fresh
      }
    }
  }

  return {
    async resolve<T extends Revision>(
      document: Conflicted<T>,
      merge: MergeStrategy<T>,
    ): Promise<T> {
      // The cheap path, and the common one: no conflict, no write, no bookkeeping.
      if ((document._conflicts ?? []).length === 0) return withoutConflicts(document)

      const running = inFlight.get(document._id)
      if (running !== undefined) return running as Promise<T>

      const resolution = run(document, merge).finally(() => {
        inFlight.delete(document._id)
      })
      inFlight.set(document._id, resolution)
      return resolution
    },
  }
}

/** A running watch. */
export interface ConflictWatch {
  /** Stops it. Safe to call more than once. */
  cancel(): void
}

/** What a watch reports. */
export interface WatchOptions {
  /** Called for each changed document that has conflicts. */
  readonly onConflicted: (document: Conflicted<Revision>) => Promise<unknown>
  /**
   * Called for each document whose deletion arrives (the winning revision deleted), by id. A
   * layout head's deletion is how a drawing, which the routine pull leaves on the server, learns
   * it has nothing left pointing at it (#143).
   */
  readonly onDeleted?: (id: string) => Promise<unknown>
  /** Called when a resolution fails, or the feed does. Unhandled otherwise. */
  readonly onError?: (error: unknown) => void
}

/**
 * How many changes one page of the start-up sweep reads.
 *
 * The sweep reads revision ids only, never bodies, so a page is small; paging at all is so that
 * a large project is walked in bounded steps a cancel can stop between, rather than in one
 * answer the size of the database.
 */
const SWEEP_BATCH = 100

/**
 * Resolves conflicts as replication delivers them, after one sweep of what is already there.
 *
 * ADR 0010: conflict resolution must run on **every** change event, not only on user-visible
 * edits. A conflict is created by replication, asynchronously, long after the write that caused
 * it — often on a device whose user is doing nothing at all. Resolving only on read would leave
 * the merge undone until somebody happened to open that device, and leave `_conflicts`
 * accumulating in the meantime.
 *
 * **The sweep (#457).** A live feed only reports what arrives while it runs, so what replicated
 * in while the app was closed, while another project was open, or while this one was locked
 * would never be looked at again: a conflict left for a read that may never come, and a deleted
 * layout head whose drawing (megabytes of SVG) stays behind for good. So the watch first walks
 * the change log from the beginning, {@link SWEEP_BATCH} changes at a time, with
 * `style: 'all_docs'` and **without bodies**: every leaf revision of every document is listed,
 * so a document with one leaf is passed over for the cost of its id, and only one with several
 * is read (with `conflicts: true`) and offered. A deleted winner is offered to `onDeleted`. The
 * documents are handled one at a time, awaited, so the sweep never runs more than one
 * resolution at once beside the user's own work. The live feed then starts from the sequence the
 * sweep ended on, so nothing written in between is missed and nothing swept is offered twice
 * by the feed.
 *
 * Resolution is idempotent, which is what makes a sweep on every start safe: a document already
 * merged has one leaf and is not offered, and one merged by somebody else meanwhile reads back
 * unconflicted and writes nothing.
 *
 * It does **not** reach a deletion that lost. A deleted leaf loses to a live one whatever its
 * generation, and a deleted losing branch is reported in neither `_conflicts` nor the change
 * feed — CouchDB puts those in `_deleted_conflicts`, which PouchDB does not implement, and only
 * `get(id, { open_revs: 'all' })` can see one at the cost of a second read per document. So
 * "deleted here, edited there" always resolves as *the edit survives*, which loses the deletion
 * and loses nothing anybody wrote. (The sweep's `all_docs` does list such a leaf; the read with
 * `conflicts: true` then finds nothing to offer, and the document is passed over.)
 *
 * Every failure, of the sweep, the feed or one resolution, goes to `onError`; one document's
 * failure does not stop the sweep, and nothing is left as an unhandled rejection.
 */
export function watchConflicts(database: PouchDB.Database, options: WatchOptions): ConflictWatch {
  let cancelled = false
  let feed: PouchDB.Core.Changes<object> | undefined

  const report = (error: unknown): void => {
    options.onError?.(error)
  }

  /** Hands one change to its callback. */
  const dispatch = async (id: string, deleted: boolean, document?: Conflicted<Revision>) => {
    if (deleted) {
      // A deleted winner carries no conflicts worth resolving (see above), so this is the whole
      // of what a deletion is reported for.
      await options.onDeleted?.(id)
      return
    }
    if (document === undefined || (document._conflicts ?? []).length === 0) return
    await options.onConflicted(document)
  }

  /** Runs one document's work to the end: a failure is reported, never raised. */
  const settle = async (work: () => Promise<unknown>): Promise<void> => {
    try {
      await work()
    } catch (error) {
      report(error)
    }
  }

  /** The document with its conflicts, or `undefined` when it went away since it was listed. */
  const conflicted = async (id: string): Promise<Conflicted<Revision> | undefined> => {
    try {
      return (await database.get(id, { conflicts: true })) as unknown as Conflicted<Revision>
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  }

  /** Walks the change log once; answers the sequence the live feed starts from. */
  const sweep = async (): Promise<string | number> => {
    let since: string | number = 0
    for (;;) {
      const page: PouchDB.Core.ChangesResponse<object> = await database.changes({
        since,
        limit: SWEEP_BATCH,
        style: 'all_docs',
      })
      for (const change of page.results) {
        if (cancelled) return since
        // One leaf is no conflict, and costs nothing more than its id. Several are read, as
        // a deleted leaf beside a live one is listed too and only the read can tell.
        if (change.deleted === true) await settle(() => dispatch(change.id, true))
        else if (change.changes.length > 1) {
          await settle(async () => dispatch(change.id, false, await conflicted(change.id)))
        }
      }
      since = page.last_seq
      if (page.results.length < SWEEP_BATCH) return since
    }
  }

  const listen = (since: string | number): void => {
    feed = database.changes({ live: true, since, include_docs: true, conflicts: true })
    feed.on('change', (change) => {
      void settle(() =>
        dispatch(
          change.id,
          change.deleted === true,
          change.doc as unknown as Conflicted<Revision> | undefined,
        ),
      )
    })
    feed.on('error', report)
  }

  void sweep()
    .then((since) => {
      if (!cancelled) listen(since)
    })
    .catch(report)

  return {
    // PouchDB tolerates a feed being cancelled twice — asserted in `conflict-resolver.test.ts`,
    // since a page teardown and a sign-out can both do it. The flag stops a sweep still running
    // at its next document, and stops the feed from being opened at all if the sweep has not
    // finished yet.
    cancel: () => {
      cancelled = true
      feed?.cancel()
    },
  }
}
