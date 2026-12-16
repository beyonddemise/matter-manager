/**
 * Which document shapes a project holds, and which this build understands (#373).
 *
 * A build knows only the shapes that existed when it was built, and replication delivers
 * whatever a newer client wrote. A build that met a shape it did not know would read it as one
 * it did, and then write: a merge that keeps the wrong revision, an export that throws. So every
 * client that writes a newer shape first records it with a **schema marker**, and every build
 * that finds a marker above {@link SCHEMA_VERSION} stops writing to that project.
 *
 * **One document per version, `schema:<n>`**, rather than a counter on one document. Two
 * clients raising one counter would conflict, and CouchDB's winner could be the lower one. Ids
 * that only accumulate cannot conflict in any way that matters (both sides write the same
 * content), and the project's schema is simply the highest id present. The marker is not the
 * `project` document because only the service may write that one.
 *
 * The numbering is the project archive's (`archive/project-archive.ts`): 1 is devices as they
 * have always been, 2 adds drafts (#358). The marker for 1 is never written, since its absence
 * means the same thing.
 *
 * Like the key wraps, the markers live outside every repository's prefix range and are not a
 * `DocumentType`: no list reads them and no export carries them.
 *
 * @module
 */

/** The highest schema this build reads and writes. */
export const SCHEMA_VERSION = 2

/** The id prefix of every schema marker, separator included. */
export const SCHEMA_MARKER_PREFIX = 'schema:'

/** A schema marker: the record that some client has written documents of `version`. */
export interface SchemaMarker {
  readonly _id: `${typeof SCHEMA_MARKER_PREFIX}${number}`
  readonly type: 'schema'
  readonly version: number
}

/** The marker for a version, ready to write. */
export function schemaMarker(version: number): SchemaMarker {
  return { _id: `${SCHEMA_MARKER_PREFIX}${version}`, type: 'schema', version }
}

/** The `_all_docs` range that holds every schema marker and nothing else. */
export function schemaMarkerRange(): { startkey: string; endkey: string } {
  return { startkey: SCHEMA_MARKER_PREFIX, endkey: `${SCHEMA_MARKER_PREFIX}￰` }
}

/**
 * The project's schema, from the ids of its markers: the highest version named, or 1.
 *
 * An id under the prefix that is not a whole positive number is read as newer than any build,
 * not skipped. Some client wrote it on purpose, and a build that cannot say what it means is
 * exactly the build that must not write.
 */
export function newestSchemaOf(markerIds: readonly string[]): number {
  let newest = 1
  for (const id of markerIds) {
    if (!id.startsWith(SCHEMA_MARKER_PREFIX)) continue
    const text = id.slice(SCHEMA_MARKER_PREFIX.length)
    const version = /^[1-9]\d*$/.test(text) ? Number(text) : Number.POSITIVE_INFINITY
    newest = Math.max(newest, version)
  }
  return newest
}

/**
 * The schema a document needs: 2 for a draft device (#358), 1 for everything else.
 *
 * The one answer to "does this need a newer build?", shared by the marker a save writes and by
 * the version an archive is written as.
 */
export function schemaVersionOf(document: object): number {
  return (document as { status?: unknown }).status === 'draft' ? 2 : 1
}
