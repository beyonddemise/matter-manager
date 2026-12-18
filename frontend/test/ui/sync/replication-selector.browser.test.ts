import PouchDB from 'pouchdb-browser'
import { afterEach, describe, expect, it } from 'vitest'
import {
  pullOnce,
  ROUTINE_PULL_SELECTOR,
  replicateProject,
  type SyncHandle,
} from '../../../src/ui/sync/replication.js'

/**
 * The routine pull leaves layout drawings out (#143, spec 2026-11-24 "SVG layouts", ADR 0023).
 *
 * Two halves, because each proves something the other cannot:
 *
 * - **Between two real PouchDB databases**, what arrives: devices, layout heads and deletions do,
 *   a `drawing:` document does not, and one fetched by id does. PouchDB applies a selector to a
 *   *local* source itself, so these say the selector means what it should, not where it runs.
 * - **Against a recording HTTP server**, what is asked for: the pull's `_changes` request carries
 *   `filter=_selector` and the selector in its body, so CouchDB does the filtering and an
 *   excluded drawing never crosses the wire. A function filter would pass these outcome tests
 *   just as well while downloading every plan, which is exactly what the selector is for.
 */

let counter = 0
const opened: PouchDB.Database[] = []
const running: SyncHandle[] = []

/** A fresh database, destroyed after the test. */
function database(): PouchDB.Database {
  counter += 1
  const db = new PouchDB(`selector-test-${counter}`)
  opened.push(db)
  return db
}

/** Starts a replication that is stopped after the test whatever the test does. */
function start(...args: Parameters<typeof replicateProject>): SyncHandle {
  const handle = replicateProject(...args)
  running.push(handle)
  return handle
}

/** Waits for a condition, or gives up. Replication is asynchronous in a way no promise exposes. */
async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** Whether a document is present (and not deleted). */
const has = (db: PouchDB.Database, id: string) => async () =>
  await db
    .get(id)
    .then(() => true)
    .catch(() => false)

const device = (id: string) => ({ _id: id, type: 'device', name: id })
const head = (uuid: string) => ({ _id: `layout:${uuid}`, type: 'layout', room: 'Ground Floor' })
/** A hand-made drawing: the shape PR 4 will write, with a real attachment so bytes are at stake. */
const drawing = (uuid: string) => ({
  _id: `drawing:${uuid}`,
  type: 'layoutDrawing',
  layoutId: `layout:${uuid}`,
  _attachments: {
    'plan.svg': {
      content_type: 'image/svg+xml',
      data: btoa('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    },
  },
})

afterEach(async () => {
  for (const handle of running.splice(0)) handle.cancel()
  for (const db of opened.splice(0)) await db.destroy().catch(() => undefined)
})

describe('the live sync leaves drawings on the server', () => {
  it('brings down devices and layout heads, and not a drawing', async () => {
    const local = database()
    const remote = database()
    // The drawing is written first so that, by the time the later documents have arrived, the
    // pull has certainly walked past it: its absence is then a decision, not a lag.
    await remote.bulkDocs([drawing('d1'), head('d1'), device('device:lamp')])

    start(local as never, remote)

    await until(has(local, 'device:lamp'), 'the device to arrive')
    expect(await has(local, 'layout:d1')()).toBe(true)
    expect(await has(local, 'drawing:d1')()).toBe(false)
  })

  it('brings down a device’s deletion', async () => {
    // The case a `type`-based selector would get wrong: a tombstone carries no `type`.
    const local = database()
    const remote = database()
    const { rev } = await remote.put(device('device:lamp'))
    start(local as never, remote)
    await until(has(local, 'device:lamp'), 'the device to arrive')

    await remote.remove('device:lamp', rev)

    await until(async () => !(await has(local, 'device:lamp')()), 'the deletion to arrive')
  })

  it('brings down a layout head’s deletion', async () => {
    const local = database()
    const remote = database()
    const { rev } = await remote.put(head('h1'))
    start(local as never, remote)
    await until(has(local, 'layout:h1'), 'the head to arrive')

    await remote.remove('layout:h1', rev)

    await until(async () => !(await has(local, 'layout:h1')()), 'the deletion to arrive')
  })

  it('still sends a drawing written here to the server', async () => {
    // The push stays unfiltered: a writer's new or regenerated drawing must reach the server.
    const local = database()
    const remote = database()
    await local.put(drawing('d2'))

    start(local as never, remote)

    await until(has(remote, 'drawing:d2'), 'the drawing to reach the server')
  })
})

describe('a one-shot pull', () => {
  it('leaves drawings out when it is a routine pull', async () => {
    // Refresh and key recovery use this; neither is a reason to download every plan.
    const local = database()
    const remote = database()
    await remote.bulkDocs([drawing('d1'), head('d1'), device('device:lamp')])

    const result = await pullOnce(local as never, remote)

    expect([...result.docIds].sort()).toEqual(['device:lamp', 'layout:d1'])
    expect(await has(local, 'drawing:d1')()).toBe(false)
  })

  it('fetches exactly the drawings it is asked for, attachments included', async () => {
    // Opening a layout: `doc_ids`, the on-demand fetch.
    const local = database()
    const remote = database()
    await remote.bulkDocs([drawing('d1'), drawing('d2'), head('d1'), device('device:lamp')])

    const result = await pullOnce(local as never, remote, { docIds: ['drawing:d1'] })

    expect(result.docIds).toEqual(['drawing:d1'])
    const fetched = await local.get('drawing:d1', { attachments: true })
    expect(fetched._attachments?.['plan.svg']).toMatchObject({ content_type: 'image/svg+xml' })
    expect(await has(local, 'drawing:d2')()).toBe(false)
    expect(await has(local, 'device:lamp')()).toBe(false)
  })
})

/** One request the recording server saw. */
interface Seen {
  readonly method: string
  readonly url: URL
  readonly body: unknown
}

/**
 * Just enough of a CouchDB, as a `fetch` handed to PouchDB's HTTP adapter, to get a replication
 * as far as asking for the changes feed, and a record of every request it was sent.
 *
 * An empty database: the changes feed answers nothing new (a longpoll after a short wait, as
 * CouchDB holds one), everything else it does not know answers 404, which a replication reads as
 * "no checkpoint yet".
 */
function recordingServer(): { readonly db: PouchDB.Database; readonly seen: Seen[] } {
  const seen: Seen[] = []
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    seen.push({ method, url, body })
    if (url.pathname === '/project/_changes') {
      if (url.searchParams.get('feed') === 'longpoll')
        await new Promise((resolve) => setTimeout(resolve, 100))
      return reply({ results: [], last_seq: '0' })
    }
    if (url.pathname === '/')
      return reply({ couchdb: 'Welcome', uuid: 'recording', version: '3.5.2' })
    if (url.pathname === '/project/' || url.pathname === '/project')
      return reply({ db_name: 'project', doc_count: 0, update_seq: '0' })
    return reply({ error: 'not_found', reason: 'missing' }, 404)
  }
  const db = new PouchDB('http://couch.invalid/project', { skip_setup: true, fetch } as never)
  return { db, seen }
}

/** The changes-feed requests a recording server saw. */
const changesRequests = (seen: readonly Seen[]) =>
  seen.filter((request) => request.url.pathname.endsWith('/_changes'))

describe('the filtering happens on the server', () => {
  it('asks CouchDB for the live pull’s changes through `_selector`, with the selector in the body', async () => {
    const local = database()
    const server = recordingServer()

    start(local as never, server.db)

    await until(() => changesRequests(server.seen).length > 0, 'the pull to read the changes feed')
    const [request] = changesRequests(server.seen)
    expect(request?.method).toBe('POST')
    expect(request?.url.searchParams.get('filter')).toBe('_selector')
    expect(request?.body).toEqual({ selector: ROUTINE_PULL_SELECTOR })
    // A function filter makes PouchDB read the feed with whole documents and judge them here.
    expect(request?.url.searchParams.get('include_docs')).not.toBe('true')
  })

  it('asks CouchDB for a routine one-shot pull’s changes through `_selector`', async () => {
    const local = database()
    const server = recordingServer()

    await pullOnce(local as never, server.db)

    const [request] = changesRequests(server.seen)
    expect(request?.url.searchParams.get('filter')).toBe('_selector')
    expect(request?.body).toEqual({ selector: ROUTINE_PULL_SELECTOR })
  })

  it('asks CouchDB for an on-demand pull by `_doc_ids`, naming only the drawing', async () => {
    const local = database()
    const server = recordingServer()

    await pullOnce(local as never, server.db, { docIds: ['drawing:d1'] })

    const [request] = changesRequests(server.seen)
    expect(request?.url.searchParams.get('filter')).toBe('_doc_ids')
    expect(request?.body).toEqual({ doc_ids: ['drawing:d1'] })
  })
})
