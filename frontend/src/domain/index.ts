/**
 * `@matter-manager/core` - the pure domain layer.
 *
 * Everything exported here is a function over plain data. No I/O, no DOM, no network, no
 * database. That constraint is load-bearing rather than stylistic: this package holds the
 * logic that can actually be wrong, so it has to be exhaustively testable in milliseconds
 * with no setup, and reusable unchanged by the browser app and the API server alike.
 *
 * If something here needs a browser or a database to test, it is two things tangled
 * together - a pure decision and an impure action. Split them and leave only the decision.
 *
 * @module
 */

export {
  CATALOG_FIELD_KEYS,
  CATALOG_MISS_RETRY_MS,
  type CatalogFields,
  type CatalogNames,
  catalogFields,
  catalogNames,
  isHttpsUrl,
  manufacturerName,
  needsCatalogLookup,
  TEST_VENDOR_NAME,
  withCatalogBlock,
} from './catalog/copy.js'
export { testVendorAnswer } from './catalog/test-vendor.js'
export type { CatalogLookup } from './catalog/types.js'
export {
  type BrowseOptions,
  browseDevices,
  type DeviceFacets,
  type DeviceGroup,
  type FacetCount,
  type FacetCounts,
  facetCounts,
  MAKER_LOOKUP_FAILED,
  MAKER_NOT_LISTED,
  MAKER_NOT_LOOKED_UP,
  MAKER_UNKNOWN,
  makerOf,
  PAIRING_FACETS,
  type PairingFacet,
  pairingOf,
} from './documents/browse.js'
export {
  type DeviceFields,
  DRAFT_PROBLEMS,
  type DraftClock,
  DraftError,
  type DraftField,
  type DraftProblem,
} from './documents/draft.js'
export {
  draftFormOf,
  isDraftDevice,
  planDraftDevice,
  planFinishedDevice,
} from './documents/draft-device.js'
export {
  planDeviceEdit,
  setDeviceDisabled,
} from './documents/edit-device.js'
export {
  DOCUMENT_PREFIX,
  type DocumentType,
  documentId,
  documentTypeOf,
  HIGHEST_ID_CHARACTER,
  ID_SEPARATOR,
  idRange,
  isSafeUuid,
  uuidOf,
} from './documents/ids.js'
export {
  ESCROW_KEY_DOCUMENT_ID,
  isProjectKeyDocument,
  PROJECT_KEY_PREFIX,
  type ProjectKeyDocument,
  projectKeyDocumentId,
  projectKeyRange,
} from './documents/keys.js'
// Only the types and the error reach the entry point. `readName`, `matchRoom` and the rest
// are how `planNewDevice` and `planDeviceEdit` agree with each other, not an API for callers:
// a view that validated a name itself would be a second answer to a question `core` already
// answers, which is the whole failure this module was extracted to prevent. The one exception
// is `checkDraftFields`: a stepped form must refuse a step early, and it does so by asking the
// domain (it runs the same readers), not by validating in the view.
export { checkDraftFields, type DeviceDraft, planNewDevice } from './documents/new-device.js'
export {
  isProjectDocument,
  PROJECT_DOCUMENT_ID,
  type ProjectDocument,
} from './documents/project.js'
export {
  addRemark,
  type RemarkAuthor,
  remarksNewestFirst,
} from './documents/remark.js'
export {
  newestSchemaOf,
  SCHEMA_MARKER_PREFIX,
  SCHEMA_VERSION,
  type SchemaMarker,
  schemaMarker,
  schemaMarkerRange,
  schemaVersionOf,
} from './documents/schema.js'
export type {
  CatalogSource,
  DeviceDiscovery,
  DeviceDocument,
  DraftDeviceDocument,
  StoredDevice,
  Unsaved,
} from './documents/types.js'
export {
  DRAWING_ID_PREFIX,
  type DrawingDocument,
  drawingIdOf,
  PLAN_ATTACHMENT,
  WOVEN_ATTACHMENT,
} from './layouts/drawing.js'
export {
  type LayoutHead,
  type PlanSummary,
  readLayoutHead,
  type ViewBox,
} from './layouts/head.js'
export {
  type LayoutDevices,
  layoutDevices,
  layoutsPlacing,
  type MarkerOffset,
  markerOffset,
  type PlacedDevice,
  type WovenPlacement,
  wovenPlacements,
} from './layouts/markers.js'
export { type NewLayout, type NewLayoutProblem, planNewLayout } from './layouts/new-layout.js'
export {
  isShapePath,
  liveOutlines,
  type OutlineChange,
  outlinesAfter,
  type RoomOutline,
  type ShapePath,
} from './layouts/outlines.js'
export {
  nudged,
  type PlacingChange,
  type PlanPosition,
  placementsAfter,
  planCentre,
  planPercent,
  pointOnPlan,
} from './layouts/placing.js'
export { type WovenDevice, wovenDeviceOf } from './layouts/woven-device.js'
export { BASE38_ALPHABET, Base38Error, decodeBase38, encodeBase38 } from './matter/base38.js'
export { type DeviceCredential, readCredential } from './matter/credential.js'
export {
  deriveManualCode,
  type ManualCode,
  type ManualCodeInput,
  parseManualCode,
} from './matter/manual-code.js'
export {
  FORBIDDEN_PASSCODES,
  isValidPasscode,
  MAX_PASSCODE,
  MIN_PASSCODE,
  type PasscodeProblem,
  passcodeProblem,
} from './matter/passcode.js'
export {
  type CustomFlow,
  type DiscoveryCapabilities,
  decodePayload,
  encodePayload,
  type OnboardingPayload,
  PAYLOAD_PREFIX,
  PAYLOAD_PROBLEMS,
  PayloadError,
  type PayloadProblem,
} from './matter/payload.js'
export { isVerhoeffValid, VerhoeffError, verhoeffCheckDigit } from './matter/verhoeff.js'
export {
  AVERY_5160,
  AVERY_L7160,
  AVERY_L7163,
  BROTHER_DK11209,
  FIRST_LABEL,
  isSingleLabel,
  LABEL_ROLLS,
  LABEL_SAFE_INSET,
  LABEL_SHEETS,
  LABEL_STOCKS,
  type LabelPage,
  type LabelStart,
  type LabelStock,
  type LabelSubject,
  layoutLabels,
  MM,
  type PlacedLabel,
  TAPE_24MM,
} from './pdf/labels.js'
export {
  A4,
  type Block,
  type EntryBlock,
  entriesOf,
  type HeadingBlock,
  layoutInventory,
  type Page,
  type PageGeometry,
} from './pdf/layout.js'
export {
  countSelected,
  type ExportSelection,
  selectForExport,
} from './pdf/selection.js'
export {
  allowsMore,
  canOwnAnother,
  isLegacyLimit,
  isPlan,
  isWaitlistPlan,
  LAYOUTS,
  limitFor,
  PLAN_FEATURES,
  PLANS,
  type Plan,
  type PlanFeatures,
  planOf,
  planSyncs,
  plansAbove,
  SYNCED_PLANS,
  showsUpgrade,
  UNHEARD_PROJECT_LIMIT,
  withinLimit,
} from './plan.js'
export type { ProjectRole } from './role.js'
export { type Room, renameRoom, renameRoomLayouts, roomsOf } from './rooms/list.js'
export {
  compareRoomPaths,
  isSameRoom,
  isValidRoomPath,
  isWithinRoom,
  normaliseRoomPath,
  ROOM_PATH_CRUMB,
  ROOM_PATH_SEPARATOR,
  RoomPathError,
  type RoomPathProblem,
  renameRoomPath,
  roomPathBreadcrumb,
  roomPathKey,
  roomPathProblem,
  splitRoomPath,
} from './rooms/path.js'
export {
  type CatalogBearing,
  compareRevisions,
  type LayoutRevision,
  latestRevision,
  mergeDevice,
  mergeLayoutHead,
  mergeRemarks,
  type Outline,
  type Placement,
  type Remark,
  type RemarkBearing,
  type Revision,
} from './sync/merge.js'
export { foldForComparison } from './text/fold.js'
