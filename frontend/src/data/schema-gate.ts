/**
 * Reading and writing a project's schema markers (#373). What a marker is, and why one per
 * version, is `domain/documents/schema.ts`; this is the half that touches the database.
 *
 * @module
 */

import { newestSchemaOf, SCHEMA_VERSION, schemaMarker, schemaMarkerRange } from '../domain/index.js'
import { isConflict } from './errors.js'

/**
 * Whether a database holds documents of a schema this build does not understand.
 *
 * Asked afresh on every repository operation rather than remembered: a ranged `_all_docs` over
 * a handful of ids costs next to nothing, and a remembered answer is one that replication can
 * make stale between two writes. Asked per operation, a marker that has just arrived stops the
 * very next write.
 */
export async function readsNewerSchema(database: PouchDB.Database): Promise<boolean> {
  const { rows } = await database.allDocs(schemaMarkerRange())
  return newestSchemaOf(rows.map((row) => row.id)) > SCHEMA_VERSION
}

/**
 * Records that the project now holds documents of `version`, unless it already says so.
 *
 * Written before the document that needs it, so no database this client writes ever holds the
 * document without its marker. That is all it promises: a CouchDB with several shards keeps no
 * global order in its changes feed, so another replica can receive the draft before the marker,
 * and until the marker lands there that build still writes (DATA-MODEL, *`schema:<n>`*). A
 * conflict means another client wrote the same marker first, which is the same record.
 */
export async function recordSchema(database: PouchDB.Database, version: number): Promise<void> {
  if (version <= 1) return
  const marker = schemaMarker(version)
  try {
    await database.get(marker._id)
    return
  } catch (error) {
    if ((error as { status?: unknown }).status !== 404) throw error
  }
  try {
    await database.put(marker)
  } catch (error) {
    if (!isConflict(error)) throw error
  }
}
