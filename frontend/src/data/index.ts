/**
 * `@matter-manager/data` - persistence over PouchDB.
 *
 * This package **constructs no database and imports no PouchDB implementation.** It is handed
 * an open database and works against it. The reason is concrete: `pouchdb-browser`, the
 * allowlisted runtime build, references `self` at module scope and cannot be imported in Node,
 * so code that depended on it could only ever be tested in a browser. Inverting the dependency
 * keeps these tests in Node, in milliseconds, like `core`'s.
 *
 * Merge *logic* is not here. Deciding how two conflicting remark arrays combine is a pure
 * function over plain data and lives in `core`. This package finds the conflicts and applies
 * that decision — see `conflicts.ts` — but it does not make it.
 *
 * @module
 */

export {
  type Conflicted,
  type ConflictResolver,
  type ConflictWatch,
  conflictResolver,
  type MergeStrategy,
  type WatchOptions,
  watchConflicts,
} from './conflicts.js'
export { isConflict } from './errors.js'
export type {
  DrawingAvailability,
  DrawingContent,
  DrawingFetch,
  LayoutListing,
  LayoutRepository,
  StoredDrawing,
  UnreadableLayout,
} from './layouts.js'
export {
  BILLING_OFFER_ID,
  type CachedBillingOffer,
  type CachedEscrowKey,
  type CachedPlanMatrix,
  type CachedProfile,
  type CachedProject,
  ESCROW_KEY_ID,
  isLocalOnlyDatabase,
  type LocalCache,
  type LocalProjectEntry,
  localCache,
  PLAN_MATRIX_ID,
  PROFILE_ID,
  type ProjectLocalState,
  type ServerProject,
} from './local-cache.js'
export { type ProjectRepositories, projectRepositories } from './project-database.js'
export {
  type FieldCipher,
  isLockedDocument,
  type KeyState,
  type KeyStateProvider,
  type LockedDocument,
  ProjectLockedError,
  ProjectNeedsUpdateError,
  type Repository,
  repository,
  type SchemaGate,
  StaleLockedDocumentError,
} from './repository.js'
export { readsNewerSchema, recordSchema } from './schema-gate.js'
