import type { BrowserContext, Route } from '@playwright/test'

/**
 * Just enough CouchDB, behind `/db/**`, for PouchDB to replicate one way and the other: what a
 * journey needs when the project it walks through lives on the server (#398), and what two
 * browsers need to meet there (#148).
 *
 * In memory, with a revision tree per document, because two browsers that edit the same device
 * offline produce a conflict, and the server's part in that is to keep **both** branches and
 * hand each browser the other's (ADR 0010). So it stores every revision it is sent, keeps the
 * leaves, and answers the way CouchDB does: `_changes` lists every leaf with `style=all_docs`,
 * `_bulk_get` answers the revision asked for, and the winner is CouchDB's — a live leaf over a
 * deleted one, then the longer branch, then the greater revision id. It never merges: that is
 * the client's job, and the point of the journey.
 *
 * The endpoints are the ones the PouchDB HTTP adapter calls while replicating: the database
 * info, `_local` checkpoints, `_changes` (normal and longpoll), `_revs_diff`, `_bulk_docs` with
 * `new_edits: false`, and `_bulk_get`. Anything else answers 404, which a replication treats as
 * "not here".
 *
 * A longpoll with nothing new is held for a second before it answers empty, as CouchDB holds it
 * until its timeout: answered at once, live replication would spin on it.
 *
 * One instance installed on several contexts is one server they all reach.
 */
export class FakeCouch {
  private readonly databases = new Map<string, FakeDatabase>()

  /** Routes `/db/**` on the context to this fake. */
  async install(context: BrowserContext): Promise<void> {
    await context.route('**/db/**', (route) => this.handle(route))
  }

  /** The winning revision of every document a database holds, by id; empty for one nobody wrote to. */
  documents(dbName: string): ReadonlyMap<string, StoredDocument> {
    const winners = new Map<string, StoredDocument>()
    for (const [id, tree] of this.database(dbName).docs) {
      winners.set(id, { doc: winnerOf(tree), seq: tree.seq })
    }
    return winners
  }

  /**
   * The live leaves of one document: one when it has no conflict, more while it has. What a
   * CouchDB `_conflicts` would list, plus the winner; deleted leaves are not counted.
   */
  liveLeaves(dbName: string, id: string): number {
    const tree = this.database(dbName).docs.get(id)
    if (tree === undefined) return 0
    return [...tree.leaves].filter((rev) => tree.bodies.get(rev)?._deleted !== true).length
  }

  /**
   * Writes a new document as the server itself would — the escrow re-wrap the backend puts into
   * a project database. Generation 1, so only for an id nobody has written yet.
   */
  create(dbName: string, doc: Record<string, unknown> & { _id: string }): void {
    const hash = Math.random().toString(16).slice(2).padEnd(32, '0')
    this.store(this.database(dbName), {
      ...doc,
      _rev: `1-${hash}`,
      _revisions: { start: 1, ids: [hash] },
    })
  }

  private database(name: string): FakeDatabase {
    let database = this.databases.get(name)
    if (database === undefined) {
      database = { docs: new Map(), locals: new Map(), seq: 0 }
      this.databases.set(name, database)
    }
    return database
  }

  /**
   * Adds one revision as `new_edits: false` does: its ancestors stop being leaves, and a branch
   * that does not descend from a leaf stays beside it — which is what a conflict is.
   */
  private store(database: FakeDatabase, doc: Record<string, unknown>): void {
    const id = String(doc._id)
    const rev = String(doc._rev)
    let tree = database.docs.get(id)
    if (tree === undefined) {
      tree = { bodies: new Map(), known: new Set(), leaves: new Set(), seq: 0 }
      database.docs.set(id, tree)
    }
    if (tree.bodies.has(rev)) return
    const ancestry = ancestryOf(doc)
    for (const ancestor of ancestry) {
      tree.known.add(ancestor)
      if (ancestor !== rev) tree.leaves.delete(ancestor)
    }
    tree.bodies.set(rev, doc)
    tree.leaves.add(rev)
    database.seq += 1
    tree.seq = database.seq
  }

  private async handle(route: Route): Promise<void> {
    const request = route.request()
    const url = new URL(request.url())
    // `/db/<name>/<rest>`: the same-origin proxy's path, which the app addresses.
    const [, , name, ...rest] = url.pathname.split('/')
    // The server root, which PouchDB reads for the server's version.
    if (name === undefined || name === '') {
      return route.fulfill(json({ couchdb: 'Welcome', version: '3.5.0' }))
    }
    const database = this.database(decodeURIComponent(name))
    const path = rest.map(decodeURIComponent).join('/')
    const method = request.method()
    const body = (): Record<string, unknown> => (request.postDataJSON() ?? {}) as never

    if (path === '' && (method === 'GET' || method === 'PUT')) {
      return route.fulfill(
        json({ db_name: name, doc_count: database.docs.size, update_seq: String(database.seq) }),
      )
    }
    if (path.startsWith('_local/')) {
      const id = path.slice('_local/'.length)
      if (method === 'PUT') {
        database.locals.set(id, { ...body(), _id: `_local/${id}` })
        return route.fulfill(json({ ok: true, id: `_local/${id}`, rev: '0-1' }, 201))
      }
      const stored = database.locals.get(id)
      return route.fulfill(
        stored === undefined ? json({ error: 'not_found', reason: 'missing' }, 404) : json(stored),
      )
    }
    if (path === '_changes') return this.changes(route, database, url)
    if (path === '_revs_diff' && method === 'POST') {
      const asked = body() as Record<string, string[]>
      const missing: Record<string, { missing: string[] }> = {}
      for (const [id, revs] of Object.entries(asked)) {
        const known = database.docs.get(id)?.known
        const lacking = revs.filter((rev) => known?.has(rev) !== true)
        if (lacking.length > 0) missing[id] = { missing: lacking }
      }
      return route.fulfill(json(missing))
    }
    if (path === '_bulk_docs' && method === 'POST') {
      const { docs } = body() as { docs: Record<string, unknown>[] }
      for (const doc of docs) this.store(database, doc)
      return route.fulfill(json([], 201))
    }
    if (path === '_bulk_get' && method === 'POST') {
      const { docs } = body() as { docs: { id: string; rev?: string }[] }
      return route.fulfill(
        json({
          results: docs.map(({ id, rev }) => {
            const tree = database.docs.get(id)
            const found =
              tree === undefined
                ? undefined
                : rev === undefined
                  ? winnerOf(tree)
                  : tree.bodies.get(rev)
            return {
              id,
              docs: [
                found === undefined
                  ? { error: { id, rev, error: 'not_found', reason: 'missing' } }
                  : { ok: found },
              ],
            }
          }),
        }),
      )
    }
    if (path === '_ensure_full_commit') return route.fulfill(json({ ok: true }, 201))
    return route.fulfill(json({ error: 'not_found', reason: 'missing' }, 404))
  }

  /**
   * `_changes` after `since`, each document once at its latest sequence: the winner's revision,
   * or every leaf with `style=all_docs` — how a replication learns of the other branch.
   * A longpoll waits a little.
   */
  private async changes(route: Route, database: FakeDatabase, url: URL): Promise<void> {
    const since = Number(url.searchParams.get('since') ?? 0) || 0
    const allLeaves = url.searchParams.get('style') === 'all_docs'
    const list = () =>
      [...database.docs.entries()]
        .filter(([, tree]) => tree.seq > since)
        .sort(([, a], [, b]) => a.seq - b.seq)
        .map(([id, tree]) => {
          const winner = winnerOf(tree)
          const revs = allLeaves ? [...tree.leaves] : [String(winner._rev)]
          return {
            seq: String(tree.seq),
            id,
            changes: revs.map((rev) => ({ rev })),
            ...(winner._deleted === true ? { deleted: true } : {}),
          }
        })
    let results = list()
    if (results.length === 0 && url.searchParams.get('feed') === 'longpoll') {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      results = list()
    }
    const last = results.at(-1)?.seq ?? String(Math.max(since, database.seq))
    await route.fulfill(json({ results, last_seq: last })).catch(() => undefined)
  }
}

/** A document's winning revision, with the sequence of the document's latest write. */
interface StoredDocument {
  readonly doc: Record<string, unknown>
  readonly seq: number
}

/** Every revision of one document the server was sent, and which of them are leaves. */
interface RevisionTree {
  /** Each stored revision's body, by revision id. */
  readonly bodies: Map<string, Record<string, unknown>>
  /** Every revision id this server knows of, ancestors included: what `_revs_diff` reads. */
  readonly known: Set<string>
  /** The revisions nothing stored descends from. More than one live leaf is a conflict. */
  readonly leaves: Set<string>
  seq: number
}

interface FakeDatabase {
  readonly docs: Map<string, RevisionTree>
  readonly locals: Map<string, Record<string, unknown>>
  seq: number
}

/** A revision and its ancestors, newest first, from the `_revisions` replication sends. */
function ancestryOf(doc: Record<string, unknown>): string[] {
  const revisions = doc._revisions as { start: number; ids: string[] } | undefined
  if (revisions === undefined) return [String(doc._rev)]
  return revisions.ids.map((hash, index) => `${revisions.start - index}-${hash}`)
}

/**
 * CouchDB's deterministic winner: a live leaf beats a deleted one, then the higher generation,
 * then the greater revision hash. Every replica picks the same one, so it never needs telling.
 */
function winnerOf(tree: RevisionTree): Record<string, unknown> {
  const rank = (rev: string) => {
    const [generation, hash] = rev.split('-')
    return { live: tree.bodies.get(rev)?._deleted !== true, generation: Number(generation), hash }
  }
  const [winner] = [...tree.leaves].sort((a, b) => {
    const x = rank(a)
    const y = rank(b)
    if (x.live !== y.live) return x.live ? -1 : 1
    if (x.generation !== y.generation) return y.generation - x.generation
    return x.hash < y.hash ? 1 : x.hash > y.hash ? -1 : 0
  })
  return tree.bodies.get(winner as string) as Record<string, unknown>
}

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})
