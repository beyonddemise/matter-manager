/**
 * The layout drawing, `drawing:<uuid>` (#143, ADR 0023): the half of a layout that holds the
 * pictures, fetched on demand.
 *
 * A layout is two documents sharing a uuid. The head (`layouts/head.ts`) replicates everywhere;
 * the drawing holds `plan.svg` and `woven.svg` as attachments and is left out of the routine
 * pull, so a phone that never opens a plan never downloads one.
 *
 * **Not a `DocumentType`.** No list reads drawings: a drawing is only ever reached from its
 * head, by id. Keeping it out of `DOCUMENT_PREFIX` also keeps it out of every per-type rule
 * keyed on that table (the conflict watcher's device strategy, the archive's document check),
 * like the key wraps and schema markers.
 *
 * @module
 */

import { DOCUMENT_PREFIX, documentTypeOf } from '../documents/ids.js'
import type { Revision } from '../sync/merge.js'

/**
 * The id prefix of a layout's drawing, separator included.
 *
 * The one place it is spelled: the routine pull's selector (`ui/sync/replication.ts`) names it
 * to leave drawings on the server, and the data layer derives each drawing's id from it.
 */
export const DRAWING_ID_PREFIX = 'drawing:'

/** The attachment names a drawing holds. */
export const PLAN_ATTACHMENT = 'plan.svg'
/** See {@link PLAN_ATTACHMENT}. */
export const WOVEN_ATTACHMENT = 'woven.svg'

/**
 * A drawing's body as stored, without its attachments.
 *
 * `updatedAt` beyond the spec's example: every document this application writes carries it, it
 * says when `woven.svg` was last regenerated, and it lets the conflict resolver, which orders
 * revisions by it, take a drawing like any other document.
 */
export interface DrawingDocument extends Revision {
  readonly type: 'layoutDrawing'
  /** The head this drawing belongs to, `layout:<uuid>`. */
  readonly layoutId: string
  /** The hash of everything `woven.svg` was generated from; see the spec, *Who writes what*. */
  readonly wovenFrom: string
}

/**
 * The id of a layout head's drawing: the same uuid under {@link DRAWING_ID_PREFIX}.
 *
 * @param layoutId the head's id, `layout:<uuid>`
 * @throws {RangeError} If the id is not a layout head's. Deriving a drawing id from anything
 *   else would name a document that is not a drawing, and the callers fetch and delete by it.
 */
export function drawingIdOf(layoutId: string): string {
  if (documentTypeOf(layoutId) !== 'layout') {
    throw new RangeError(`${JSON.stringify(layoutId)} is not a layout head's id.`)
  }
  return `${DRAWING_ID_PREFIX}${layoutId.slice(DOCUMENT_PREFIX.layout.length)}`
}
