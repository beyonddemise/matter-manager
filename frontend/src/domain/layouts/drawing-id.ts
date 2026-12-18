/**
 * The layout drawing's id prefix, and the routine pull's selector built from it (#143, ADR 0023).
 *
 * **This module imports nothing, and must stay that way.** `scripts/measure-drawing-selector.mjs`
 * imports it under Node's type stripping to send the application's own selector to a real
 * CouchDB (lesson L13: a verifier holding a copy proves the copy). Type stripping does not map
 * a `.js` import to its `.ts` source, so a single import here breaks that measurement in CI.
 *
 * @module
 */

/**
 * The id prefix of a layout's drawing, separator included.
 *
 * The one place it is spelled: {@link ROUTINE_PULL_SELECTOR} names it to leave drawings on the
 * server, and the data layer derives each drawing's id from it (`drawing.ts`).
 */
export const DRAWING_ID_PREFIX = 'drawing:'

/**
 * Which documents the routine pull takes: everything except a layout drawing.
 *
 * A Mango selector, so that **CouchDB** applies it (`_changes?filter=_selector`) and a drawing,
 * up to 2 MiB of SVG twice over, never crosses the wire. A function filter would not do: PouchDB
 * reads the feed with whole documents and judges them in the browser, after the bytes arrived
 * (spike #155).
 *
 * **It names the id, not the type.** A deletion is `{ _id, _rev, _deleted }` with no `type`, so
 * a selector on `type` risks filtering out every tombstone, device deletions included, and a
 * deleted device would come back unnoticed. The `_id` is the one field a tombstone always has.
 *
 * **`$not` wraps the field, not the operator.** The field-level `{ _id: { $not: { $regex } } }` is
 * valid for CouchDB, but PouchDB's own matcher refuses it (`bad_request`), and PouchDB is what
 * judges a local source. The top-level form means the same to both.
 *
 * Bandwidth, not a security boundary (ADR 0003): a member who can read the database can read the
 * drawings, and fetches one by id when a layout is opened (`pullOnce` with `docIds`).
 */
export const ROUTINE_PULL_SELECTOR = {
  $not: { _id: { $regex: `^${DRAWING_ID_PREFIX}` } },
} as const
