#!/usr/bin/env node
/**
 * Measures, against a real CouchDB, which documents the routine pull's selector lets through
 * (#143, spec 2026-11-24 "SVG layouts", *Replication: the routine pull leaves drawings out*).
 *
 * **Why a real server.** PouchDB judges a selector itself when the source is local, so the
 * browser tests between two PouchDB databases prove what the selector *means* to PouchDB, not to
 * CouchDB. And PouchDB's matcher lets a tombstone through `{ type: { $ne: … } }`, so those tests
 * cannot tell an `_id` selector from a `type` selector at all. What decides whether a deleted
 * device comes back is CouchDB's answer to the exact request the replicator sends. That request
 * is pinned in `frontend/test/ui/sync/replication-selector.browser.test.ts` (POST
 * `_changes?filter=_selector` with `{ selector }` in the body); this script sends it.
 *
 * The selector is imported from the application, not copied (lesson L13: a verifier holding a
 * copy of the code under test agrees with its own mistake). Node strips the types.
 *
 * Every candidate's result is asserted, the rejected ones too, so a CouchDB upgrade that changes
 * any answer fails the run rather than passing quietly.
 *
 *   Usage:  COUCHDB_USER=admin COUCHDB_PASSWORD=devonly \
 *             node scripts/measure-drawing-selector.mjs http://127.0.0.1:5984
 *
 * **Loopback only.** It creates and deletes a database, so it refuses any host but `localhost`,
 * `127.0.0.1` and `[::1]`: a development or CI container, never a deployment. The credentials
 * come from the environment rather than the arguments, which `ps` shows to every local user.
 */
import { ROUTINE_PULL_SELECTOR } from '../frontend/src/domain/layouts/drawing-id.ts'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The candidates and what CouchDB must answer for each, as ids that come through the feed.
 *
 * `expected` is the measurement itself, recorded when this was first run (2026-12-18, against
 * CouchDB 3.5.3 in the development image and plain `couchdb:3.5.2`, with the same answers), so a
 * change in CouchDB's behaviour is a failure here.
 */
const CANDIDATES = [
  {
    name: 'the routine pull (the application’s selector)',
    selector: ROUTINE_PULL_SELECTOR,
    expected: ['device:kept', 'device:gone', 'layout:kept', 'layout:gone'],
  },
  {
    name: 'the spec’s field-level $not (which PouchDB refuses)',
    selector: { _id: { $not: { $regex: '^drawing:' } } },
    expected: ['device:kept', 'device:gone', 'layout:kept', 'layout:gone'],
  },
  {
    name: 'by type, $ne (rejected: drops every tombstone)',
    selector: { type: { $ne: 'layoutDrawing' } },
    expected: ['device:kept', 'layout:kept'],
  },
  {
    // `$ne` never matches a missing field, and no document here has a `kind`.
    name: 'the spike’s, by kind (rejected: matches nothing without the field)',
    selector: { kind: { $ne: 'layout' } },
    expected: [],
  },
]

/** What the database holds: one of each kind live, and one of each kind deleted. */
const FIXTURE = [
  { _id: 'device:kept', type: 'device', name: 'Lamp' },
  { _id: 'device:gone', type: 'device', name: 'Sensor' },
  { _id: 'layout:kept', type: 'layout', room: 'Ground Floor' },
  { _id: 'layout:gone', type: 'layout', room: 'Attic' },
  drawing('kept'),
  drawing('gone'),
]
const DELETED = ['device:gone', 'layout:gone', 'drawing:gone']

/** A drawing as ADR 0023 shapes it, with a real attachment so it has bytes to leave behind. */
function drawing(uuid) {
  return {
    _id: `drawing:${uuid}`,
    type: 'layoutDrawing',
    layoutId: `layout:${uuid}`,
    _attachments: {
      'plan.svg': {
        content_type: 'image/svg+xml',
        data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'),
      },
    },
  }
}

/** Fails with a message, never a stack: this is read in a CI log. */
function fail(message) {
  console.error(`::error::${message}`)
  process.exit(1)
}

async function main() {
  const base = process.argv[2]
  if (base === undefined) fail('usage: node scripts/measure-drawing-selector.mjs <couchdb-url>')
  const url = new URL(base)
  if (!LOOPBACK.has(url.hostname)) fail(`refusing ${url.hostname}: loopback CouchDB only`)
  const user = process.env.COUCHDB_USER
  const password = process.env.COUCHDB_PASSWORD
  if (!user || !password) fail('COUCHDB_USER and COUCHDB_PASSWORD must be set')
  const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`

  /** One request to the server, answered as JSON; a non-2xx status fails the run. */
  const couch = async (method, path, body) => {
    const response = await fetch(new URL(path, url), {
      method,
      headers: { authorization, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    })
    const answer = await response.json()
    if (!response.ok) fail(`${method} ${path}: ${response.status} ${JSON.stringify(answer)}`)
    return answer
  }

  const { version } = await couch('GET', '/')
  const db = `mm-selector-measure-${Date.now()}`
  await couch('PUT', `/${db}`)
  let failed = 0
  try {
    const written = await couch('POST', `/${db}/_bulk_docs`, { docs: FIXTURE })
    const revs = new Map(written.map((row) => [row.id, row.rev]))
    for (const id of DELETED)
      await couch('DELETE', `/${db}/${encodeURIComponent(id)}?rev=${revs.get(id)}`)

    console.log(`CouchDB ${version}, POST /_changes?filter=_selector`)
    for (const { name, selector, expected } of CANDIDATES) {
      const { results } = await couch('POST', `/${db}/_changes?filter=_selector`, { selector })
      const seen = results.map((row) => row.id).sort()
      const ok = JSON.stringify(seen) === JSON.stringify([...expected].sort())
      if (!ok) failed += 1
      const shown = results.map((row) => `${row.id}${row.deleted ? ' (deleted)' : ''}`).join(', ')
      console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}\n         ${JSON.stringify(selector)}`)
      console.log(`         through: ${shown || '(nothing)'}`)
      if (!ok) console.log(`         expected: ${[...expected].sort().join(', ')}`)
    }
  } finally {
    await couch('DELETE', `/${db}`)
  }
  if (failed > 0) fail(`${failed} selector(s) did not behave as measured`)
}

await main()
