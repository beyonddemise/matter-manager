import type { BrowserContext, Route } from '@playwright/test'

/**
 * Just enough CouchDB, behind `/db/**`, for PouchDB to replicate one way and the other: what a
 * journey needs when the project it walks through lives on the server (#398).
 *
 * In memory, one revision per document — the winner the client last sent — because a journey
 * replicates from one browser and never produces a conflict. The endpoints are the ones the
 * PouchDB HTTP adapter calls while replicating: the database info, `_local` checkpoints,
 * `_changes` (normal and longpoll), `_revs_diff`, `_bulk_docs` with `new_edits: false`, and
 * `_bulk_get`. Anything else answers 404, which a replication treats as "not here".
 *
 * A longpoll with nothing new is held for a second before it answers empty, as CouchDB holds it
 * until its timeout: answered at once, live replication would spin on it.
 */
export class FakeCouch {
  private readonly databases = new Map<string, FakeDatabase>()

  /** Routes `/db/**` on the context to this fake. */
  async install(context: BrowserContext): Promise<void> {
    await context.route('**/db/**', (route) => this.handle(route))
  }

  /** The documents a database holds, by id; empty for one nobody wrote to. */
  documents(dbName: string): ReadonlyMap<string, StoredDocument> {
    return this.database(dbName).docs
  }

  private database(name: string): FakeDatabase {
    let database = this.databases.get(name)
    if (database === undefined) {
      database = { docs: new Map(), locals: new Map(), seq: 0 }
      this.databases.set(name, database)
    }
    return database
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
        const have = database.docs.get(id)?.doc._rev
        const lacking = revs.filter((rev) => rev !== have)
        if (lacking.length > 0) missing[id] = { missing: lacking }
      }
      return route.fulfill(json(missing))
    }
    if (path === '_bulk_docs' && method === 'POST') {
      const { docs } = body() as { docs: Record<string, unknown>[] }
      for (const doc of docs) {
        database.seq += 1
        database.docs.set(String(doc._id), { doc, seq: database.seq })
      }
      return route.fulfill(json([], 201))
    }
    if (path === '_bulk_get' && method === 'POST') {
      const { docs } = body() as { docs: { id: string }[] }
      return route.fulfill(
        json({
          results: docs.map(({ id }) => {
            const stored = database.docs.get(id)
            return {
              id,
              docs: [
                stored === undefined
                  ? { error: { id, error: 'not_found', reason: 'missing' } }
                  : { ok: stored.doc },
              ],
            }
          }),
        }),
      )
    }
    if (path === '_ensure_full_commit') return route.fulfill(json({ ok: true }, 201))
    return route.fulfill(json({ error: 'not_found', reason: 'missing' }, 404))
  }

  /** `_changes`, every document's winner once, after `since`; a longpoll waits a little. */
  private async changes(route: Route, database: FakeDatabase, url: URL): Promise<void> {
    const since = Number(url.searchParams.get('since') ?? 0) || 0
    const list = () =>
      [...database.docs.entries()]
        .filter(([, stored]) => stored.seq > since)
        .sort(([, a], [, b]) => a.seq - b.seq)
        .map(([id, stored]) => ({
          seq: String(stored.seq),
          id,
          changes: [{ rev: String(stored.doc._rev) }],
          ...(stored.doc._deleted === true ? { deleted: true } : {}),
        }))
    let results = list()
    if (results.length === 0 && url.searchParams.get('feed') === 'longpoll') {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      results = list()
    }
    const last = results.at(-1)?.seq ?? String(Math.max(since, database.seq))
    await route.fulfill(json({ results, last_seq: last })).catch(() => undefined)
  }
}

/** A document as the client last sent it, with the sequence its write was given. */
interface StoredDocument {
  readonly doc: Record<string, unknown>
  readonly seq: number
}

interface FakeDatabase {
  readonly docs: Map<string, StoredDocument>
  readonly locals: Map<string, Record<string, unknown>>
  seq: number
}

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})
