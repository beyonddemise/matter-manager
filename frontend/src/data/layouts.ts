/**
 * Reading and writing layouts (#143, ADR 0023): the head, the drawing, and keeping the two in
 * step.
 *
 * A layout is two documents sharing a uuid. `layout:<uuid>`, the head, replicates like a device
 * and goes through an ordinary {@link repository}. `drawing:<uuid>` holds `plan.svg` and
 * `woven.svg` as attachments and is left out of the routine pull, so this module reads and writes
 * it directly, and fetches it on demand through a {@link DrawingFetch} the caller supplies: this
 * package opens no connection, for the reason `repository.ts` gives.
 *
 * Two orders keep the pair consistent. **An import writes the drawing, then the head**, and
 * deletes the drawing again if the head fails, so no drawing exists without a head. **A deletion
 * deletes the drawing, then the head**, so a head never points at a drawing that was meant to go.
 * A device that never fetched the drawing fetches it first, so the deletion reaches the server's
 * copy too; when it cannot, the deletion is refused rather than leaving that copy stranded.
 *
 * One gap is not closed yet: a head deleted on another device leaves this device's drawing in
 * place. The conflict watch (`project-database.ts`) deletes it when that deletion arrives, but
 * only once something starts the watch, and nothing in the application does yet (#457).
 *
 * Nothing here is secret (ADR 0022): a head and a drawing hold room names, a title, positions
 * and the plan. The writes are refused in a locked project all the same, as every write is.
 *
 * @module
 */

import {
  DRAWING_ID_PREFIX,
  type DrawingDocument,
  documentTypeOf,
  drawingIdOf,
  type LayoutHead,
  mergeLayoutHead,
  PLAN_ATTACHMENT,
  readLayoutHead,
  type Unsaved,
  WOVEN_ATTACHMENT,
} from '../domain/index.js'
import type { Conflicted, ConflictResolver } from './conflicts.js'
import {
  type KeyState,
  type KeyStateProvider,
  keyStateOf,
  ProjectLockedError,
  ProjectNeedsUpdateError,
  type Repository,
  type SchemaGate,
} from './repository.js'

/** What an import stores in the drawing, and what a save regenerates. */
export interface DrawingContent {
  /** `plan.svg`, sanitised at import; never rewritten. */
  readonly plan: Uint8Array
  /** `woven.svg`, generated from the plan and the head. */
  readonly woven: Uint8Array
  /** The hash of what `woven` was generated from. */
  readonly wovenFrom: string
}

/** A drawing as read: its body, and both attachments as bytes. */
export interface StoredDrawing extends DrawingDocument {
  readonly plan: Uint8Array
  /** `undefined` if a client stored none; a missing woven copy is regenerated, never data lost. */
  readonly woven: Uint8Array | undefined
}

/** A head {@link readLayoutHead} refused: listed as "This plan cannot be shown", with Delete. */
export interface UnreadableLayout {
  readonly _id: string
  readonly _rev: string
}

/** Every layout of a project, the readable apart from the rest. */
export interface LayoutListing {
  readonly heads: readonly LayoutHead[]
  readonly unreadable: readonly UnreadableLayout[]
}

/**
 * Pulls exactly these documents from the server into the local database, resolving once they are
 * stored: `pullOnce` with `docIds` in the application (`ui/composition.ts`). Rejects when it
 * cannot reach the server, or could not store what it pulled.
 */
export type DrawingFetch = (docIds: readonly string[]) => Promise<void>

/**
 * Whether a layout's drawing can be shown.
 *
 * - `local`: here, fetched now or before.
 * - `unavailable`: not here, and the fetch failed. Usually offline: "The plan downloads the next
 *   time this device is online."
 * - `missing`: not here, and the server had none: deleted on another device. "The drawing of
 *   this plan was deleted on another device", with Delete.
 * - `incomplete`: here, even after a fetch, but without `plan.svg`: written so by some client,
 *   and nothing can show it. Offered for Delete like `missing`.
 */
export type DrawingAvailability =
  | { readonly kind: 'local'; readonly drawing: StoredDrawing }
  | { readonly kind: 'unavailable'; readonly error: unknown }
  | { readonly kind: 'missing' }
  | { readonly kind: 'incomplete' }

/**
 * What a deletion did: `removed`, or `unavailable` when the drawing had to be fetched first and
 * could not be (usually offline). Nothing was written then; the reader tries again online.
 */
export type LayoutRemoval =
  { readonly kind: 'removed' } | { readonly kind: 'unavailable'; readonly error: unknown }

/** Reading and writing a project's layouts. */
export interface LayoutRepository {
  /** Every layout head, in id order. */
  list(): Promise<LayoutListing>
  /** The readable head with this id, or `undefined` when there is none or it is unreadable. */
  get(id: string): Promise<LayoutHead | undefined>
  /** Writes a head (placements, or a rename's `room` and `roomAt`), stamping `updatedAt`. */
  save(head: Unsaved<LayoutHead>): Promise<LayoutHead>
  /**
   * Imports a layout: the drawing, then the head. If the head fails, the drawing is deleted
   * again and the head's error is raised.
   */
  create(head: Unsaved<LayoutHead>, content: DrawingContent): Promise<LayoutHead>
  /** The local drawing of a layout, or `undefined` when it is not on this device. Never fetches. */
  drawing(layoutId: string): Promise<StoredDrawing | undefined>
  /** The drawing of a layout, fetched by id when it is not here yet. */
  openDrawing(layoutId: string, fetch: DrawingFetch): Promise<DrawingAvailability>
  /**
   * Fetches, in one pull, every readable layout's drawing that is not here yet: "Download plans
   * for offline use". Answers the layouts whose drawings are still not here afterwards.
   */
  fetchDrawings(fetch: DrawingFetch): Promise<readonly string[]>
  /** Replaces `woven.svg` and `wovenFrom`, leaving `plan.svg` as stored. */
  saveWoven(drawing: StoredDrawing, woven: Uint8Array, wovenFrom: string): Promise<StoredDrawing>
  /**
   * Deletes a layout: its drawing (every revision of it), then its head.
   *
   * The drawing is fetched first, with `fetch`, even when a copy is here, because the routine
   * pull never brings one: a revision missing here, or newer on the server, would outlive its
   * head with nothing able to reach it. If the fetch fails, nothing is written and the answer is
   * `unavailable`. If the server has no drawing either, the head alone is deleted.
   */
  remove(layout: UnreadableLayout, fetch: DrawingFetch): Promise<LayoutRemoval>
  /**
   * Deletes the local drawing of a head that was deleted elsewhere, for the conflict watch.
   * Nothing when there is none, and nothing when the head is live again by the time of the write
   * (another device's revision of it came back): that layout still needs its drawing.
   */
  dropDrawing(layoutId: string): Promise<void>
}

/** The MIME type of both attachments. */
const SVG = 'image/svg+xml'

/**
 * How many times a drawing's deletion re-reads and deletes again after a revision arrived on
 * top. Bounded, as the conflict resolver's retries are, so a persistent writer is an error, not
 * a spin.
 */
const DELETE_ATTEMPTS = 3

/**
 * Bytes as base64, the form PouchDB takes attachment data in on every adapter. `btoa` over a
 * binary string, built in chunks so a 2 MiB plan does not overflow the argument list.
 */
function toBase64(data: Uint8Array): string {
  let binary = ''
  for (let start = 0; start < data.length; start += 0x8000) {
    binary += String.fromCharCode(...data.subarray(start, start + 0x8000))
  }
  return btoa(binary)
}

/** The reverse of {@link toBase64}: what `get(…, { attachments: true })` answers. */
function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0))
}

/** PouchDB reports a missing document with `status: 404`. */
function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
  )
}

/** A drawing as `get(…, { attachments: true })` answers it. */
type DrawingRead = DrawingDocument & {
  readonly _attachments?: Readonly<Record<string, { readonly data?: string }>>
}

/**
 * Merges conflicting revisions of a head, the ones {@link readLayoutHead} accepts.
 *
 * The strategy is `mergeLayoutHead`, but the revisions are untrusted (any member's client, or a
 * direct CouchDB write), and the merge assumes their shape: a revision with no `placements` map
 * would throw inside it. So each is read first, and only the readable ones merge. When none is,
 * the winner is kept as it is, still unreadable; nothing is invented. The resolver writes the
 * result onto the winning branch, so a merge taken from a readable loser replaces a broken
 * winner, which is a repair worth having.
 */
export function mergeReadableHeads(winner: LayoutHead, losers: readonly LayoutHead[]): LayoutHead {
  const readable = [winner, ...losers].flatMap((revision) => readLayoutHead(revision) ?? [])
  const [first, ...rest] = readable
  return first === undefined ? winner : mergeLayoutHead(first, rest)
}

/**
 * A conflict between two drawings has nothing to merge: `plan.svg` is immutable and `woven.svg`
 * derived. CouchDB's winner is kept, and the resolver deletes the losers. A stale `woven.svg` is
 * regenerated the next time a writer opens the layout, as any stale one is.
 */
export const keepWinningDrawing = <T>(winner: T): T => winner

/**
 * Builds the layout repository of one project database. Built by `projectRepositories`, which
 * supplies the head repository and the gates every other write in the project goes through.
 *
 * @param database the open project database
 * @param heads the `layout` repository, resolving with {@link mergeReadableHeads}
 * @param resolver the database's one conflict resolver, shared with every other repository
 * @param now the clock, for a drawing's `updatedAt`
 * @param keyState the project's key state: every write is refused while it is locked
 * @param newerSchema whether the project holds a newer schema: every write is refused then too
 */
export function layoutRepository(
  database: PouchDB.Database,
  heads: Repository<LayoutHead>,
  resolver: ConflictResolver,
  now: () => string,
  keyState: KeyState | KeyStateProvider | undefined,
  newerSchema: SchemaGate,
): LayoutRepository {
  /**
   * Refuses a write the project's state forbids, before it starts. The drawing does not go
   * through `repository`, so it asks the same two questions `repository`'s writes ask, in the
   * same order: a project both newer and locked says "update", not "wait for the key".
   */
  const refuseIfBarred = async (operation: string): Promise<void> => {
    if (await newerSchema()) throw new ProjectNeedsUpdateError(operation)
    if ((await keyStateOf(keyState))?.kind === 'locked') throw new ProjectLockedError(operation)
  }

  /** Whether reads may resolve, which writes: neither locked nor of a newer schema. */
  const mayResolve = async (): Promise<boolean> =>
    !(await newerSchema()) && (await keyStateOf(keyState))?.kind !== 'locked'

  /** The stored drawing, conflicts annotated, or `undefined` when there is none. */
  const readDrawing = async (id: string): Promise<Conflicted<DrawingRead> | undefined> => {
    try {
      return (await database.get(id, {
        attachments: true,
        conflicts: true,
      })) as unknown as Conflicted<DrawingRead>
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  }

  /** The bytes of one attachment of a drawing read with `attachments: true`. */
  const attachment = (read: DrawingRead, name: string): Uint8Array | undefined => {
    const data = read._attachments?.[name]?.data
    return data === undefined ? undefined : fromBase64(data)
  }

  /**
   * A drawing as callers see it: the body without attachments, and the two SVGs as bytes. Or
   * `undefined` when it has no `plan.svg`: a drawing any member's client may have written so, and
   * one nothing can show or weave from, so it is not counted as here.
   */
  const asStored = (read: DrawingRead): StoredDrawing | undefined => {
    const plan = attachment(read, PLAN_ATTACHMENT)
    if (plan === undefined) return undefined
    const { _attachments, _conflicts, ...body } = read as Conflicted<DrawingRead>
    return { ...body, plan, woven: attachment(read, WOVEN_ATTACHMENT) }
  }

  /** The attachment map PouchDB writes, from bytes. */
  const svg = (data: Uint8Array) => ({ content_type: SVG, data: toBase64(data) })

  const drawing = async (layoutId: string): Promise<StoredDrawing | undefined> => {
    const read = await readDrawing(drawingIdOf(layoutId))
    if (read === undefined) return undefined
    // Resolved like any read, so a conflict fetched with the drawing does not wait for the watch.
    // Not when locked or newer, because resolution writes; the winner is answered meanwhile.
    if ((read._conflicts ?? []).length === 0 || !(await mayResolve())) return asStored(read)
    await resolver.resolve(read, keepWinningDrawing)
    // Read again for the attachments: the resolver answers the body it was given, and this keeps
    // what is returned exactly what is stored.
    const settled = await readDrawing(read._id)
    return settled === undefined ? undefined : asStored(settled)
  }

  /** Whether a drawing is in this database, read without its attachments (up to 4 MiB). */
  const hasDrawing = async (id: string): Promise<boolean> => {
    try {
      await database.get(id)
      return true
    } catch (error) {
      if (isMissing(error)) return false
      throw error
    }
  }

  /** The live revisions of a document, `[]` when there is none or it is deleted. */
  const liveRevisions = async (id: string): Promise<string[]> => {
    try {
      const current = (await database.get(id, { conflicts: true })) as Conflicted<DrawingDocument>
      return [current._rev, ...(current._conflicts ?? [])]
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
  }

  /**
   * Deletes every revision of a drawing, so no losing branch is left to become the winner.
   *
   * Read, delete, read again, up to {@link DELETE_ATTEMPTS} times. A tombstone answered with
   * `conflict` means the revision is no longer a leaf: deleted by somebody else, or written on
   * top of since the read, and only a fresh read tells which. Revisions that keep arriving end
   * in an error rather than a deletion reported as done with a live drawing left behind.
   *
   * The write gate is asked right before each write, after the read's wait, so a lock or a newer
   * build's marker arriving meanwhile refuses the deletion before anything is written.
   *
   * @param keepIfHeadLive for the clean-up after a head's deletion arrived: the head is asked
   *   again, right before the write, and a head live again (another device's revision of it came
   *   back) keeps its drawing
   */
  const deleteDrawing = async (layoutId: string, keepIfHeadLive = false): Promise<void> => {
    const id = drawingIdOf(layoutId)
    for (let attempt = 0; ; attempt += 1) {
      const revisions = await liveRevisions(id)
      if (revisions.length === 0) return
      if (attempt === DELETE_ATTEMPTS) {
        throw new Error(
          `The drawing ${JSON.stringify(id)} is still live; it changed while deleted.`,
        )
      }
      await refuseIfBarred('deleting a plan')
      if (keepIfHeadLive && (await liveRevisions(layoutId)).length > 0) return
      const results = await database.bulkDocs(
        revisions.map((rev) => ({ _id: id, _rev: rev, _deleted: true })),
      )
      const failures = results.filter(
        (result) => 'error' in result && (result as { name?: string }).name !== 'conflict',
      )
      if (failures.length > 0) {
        throw new AggregateError(failures, `The drawing ${JSON.stringify(id)} was not deleted.`)
      }
    }
  }

  const list = async (): Promise<LayoutListing> => {
    const readable: LayoutHead[] = []
    const unreadable: UnreadableLayout[] = []
    for (const head of await heads.list()) {
      const read = readLayoutHead(head)
      if (read === undefined) unreadable.push({ _id: head._id, _rev: head._rev })
      else readable.push(read)
    }
    return { heads: readable, unreadable }
  }

  return {
    list,

    async get(id: string): Promise<LayoutHead | undefined> {
      // Before the read, not after: the read resolves conflicts with the head merge, which on a
      // conflicted device would keep its winner and delete every other revision.
      if (documentTypeOf(id) !== 'layout') return undefined
      const head = await heads.get(id)
      return head === undefined ? undefined : readLayoutHead(head)
    },

    save(head: Unsaved<LayoutHead>): Promise<LayoutHead> {
      return heads.save(head)
    },

    async create(head: Unsaved<LayoutHead>, content: DrawingContent): Promise<LayoutHead> {
      // First, so a locked or newer project writes nothing at all rather than a drawing it then
      // has to take back. The head's own save asks again, at its commit point.
      await refuseIfBarred('adding a plan')
      const id = drawingIdOf(head._id)
      const body: Omit<DrawingDocument, '_rev'> = {
        _id: id,
        type: 'layoutDrawing',
        layoutId: head._id,
        wovenFrom: content.wovenFrom,
        updatedAt: now(),
      }
      const { rev } = await database.put({
        ...body,
        _attachments: {
          [PLAN_ATTACHMENT]: svg(content.plan),
          [WOVEN_ATTACHMENT]: svg(content.woven),
        },
      } as unknown as PouchDB.Core.PutDocument<object>)
      try {
        return await heads.save(head)
      } catch (error) {
        // All or nothing (the archive import's rule): no drawing may exist without its head.
        // A failed rollback leaves an unreachable drawing, which costs storage and nothing else;
        // the head's error is the one the reader needs, so it is the one raised.
        await database.remove(id, rev).catch(() => undefined)
        throw error
      }
    },

    drawing,

    async openDrawing(layoutId: string, fetch: DrawingFetch): Promise<DrawingAvailability> {
      // Not refreshed when it is here: `plan.svg` never changes and the view never renders the
      // woven copy, so a fetch would buy nothing (spec, *Fetching a drawing on demand*).
      const local = await drawing(layoutId)
      if (local !== undefined) return { kind: 'local', drawing: local }
      try {
        await fetch([drawingIdOf(layoutId)])
      } catch (error) {
        return { kind: 'unavailable', error }
      }
      // Checked again after the fetch: the server's revision may complete one that had no plan.
      const fetched = await drawing(layoutId)
      if (fetched !== undefined) return { kind: 'local', drawing: fetched }
      return (await hasDrawing(drawingIdOf(layoutId)))
        ? { kind: 'incomplete' }
        : { kind: 'missing' }
    },

    async fetchDrawings(fetch: DrawingFetch): Promise<readonly string[]> {
      const { heads: readable } = await list()
      /**
       * The layouts with no usable drawing here: never fetched, deleted, or without `plan.svg`.
       * Read with the bodies, whose attachments are stubs, so no SVG is loaded to answer.
       */
      const absent = async (): Promise<string[]> => {
        if (readable.length === 0) return []
        const { rows } = await database.allDocs({
          keys: readable.map((head) => drawingIdOf(head._id)),
          include_docs: true,
        })
        // One row per key, in key order. A key with no document answers `error: 'not_found'`; a
        // deleted one has no `doc`.
        return readable.flatMap((head, index) => {
          const row = rows[index]
          const doc = row !== undefined && !('error' in row) ? row.doc : undefined
          const attachments = (doc as { _attachments?: Record<string, unknown> } | undefined)
            ?._attachments
          return attachments?.[PLAN_ATTACHMENT] === undefined ? [head._id] : []
        })
      }
      const missing = await absent()
      if (missing.length === 0) return []
      await fetch(missing.map(drawingIdOf))
      return absent()
    },

    async saveWoven(
      current: StoredDrawing,
      woven: Uint8Array,
      wovenFrom: string,
    ): Promise<StoredDrawing> {
      await refuseIfBarred('saving the plan')
      const { plan: _plan, woven: _woven, ...body } = current
      const updated: DrawingDocument = { ...body, wovenFrom, updatedAt: now() }
      // The plan as a stub: PouchDB keeps the stored attachment for a stub, so the immutable
      // plan is never written again, only referenced. Its digest is what it already has.
      const stored = (await database.get(current._id)) as unknown as {
        _attachments: Record<string, unknown>
      }
      // Asked again after the read's wait, so a marker or a lock that arrived meanwhile refuses.
      await refuseIfBarred('saving the plan')
      const { rev } = await database.put({
        ...updated,
        _attachments: {
          [PLAN_ATTACHMENT]: stored._attachments[PLAN_ATTACHMENT],
          [WOVEN_ATTACHMENT]: svg(woven),
        },
      } as unknown as PouchDB.Core.PutDocument<object>)
      return { ...updated, _rev: rev, plan: current.plan, woven }
    },

    async remove(layout: UnreadableLayout, fetch: DrawingFetch): Promise<LayoutRemoval> {
      await refuseIfBarred('deleting a plan')
      // Fetched every time, not only when absent: the routine pull never brings drawings, so a
      // copy here may be behind the server's, and deleting only the revisions here would leave
      // the server's newer one live. After the fetch, every revision is here to delete. A
      // local-only project's fetch has no server to ask and answers at once.
      try {
        await fetch([drawingIdOf(layout._id)])
      } catch (error) {
        return { kind: 'unavailable', error }
      }
      // The drawing first: if the head went first and the drawing then failed, the drawing would
      // be unreachable here, and on every replica that has it. Still absent after the fetch means
      // the server has none either, and the head alone is what is left to delete.
      await deleteDrawing(layout._id)
      await refuseIfBarred('deleting a plan')
      await database.remove(layout._id, layout._rev)
      return { kind: 'removed' }
    },

    dropDrawing: (layoutId: string) => deleteDrawing(layoutId, true),
  }
}

/** Whether an id is a drawing's, for the conflict watch's dispatch. */
export function isDrawingId(id: string): boolean {
  return id.startsWith(DRAWING_ID_PREFIX)
}
