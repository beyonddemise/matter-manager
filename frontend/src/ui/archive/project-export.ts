/**
 * Exporting a project: this device's copy, as a zip of JSON documents, offered as a download.
 *
 * Reads only the local database, so it works offline and for any role: an export is a backup of
 * what this device holds, not of what the server may have since. The format is
 * `domain/archive/project-archive.ts`; the container `domain/archive/zip.ts`.
 *
 * **Refused for a project locked on this device** (#303; spec, "Locked projects"): the format is
 * plaintext, and a locked read carries no codes, so the archive would be a backup with every
 * commissioning secret missing — one its own import refuses. A password does not change that.
 *
 * **Plans are in the archive** (#463): each layout's head and its plan, never the derived
 * `woven.svg`. Nothing is exported silently incomplete (ADR 0022's rule), so a plan that is not on
 * this device is fetched first, and if it still is not here (offline, or deleted on another
 * device) the export is refused with {@link PlansNotExportableError} rather than written without
 * it. Each plan goes through the plan import checks before it is written (`preparePlan`, lesson
 * L46), so the archive holds only plans its own import accepts; one that fails is refused the
 * same way, as is a head nothing can read. A plan holds no setup codes, so a locked project's
 * plans would be complete; the lock rule above is about its devices, and is asked first.
 *
 * **Optionally sealed with a password** (#307): WinZip AES-256 (AE-2), which 7-Zip, WinZip and
 * macOS's own tools open. The password and the file are all a restore needs, independent of
 * the device key and the server escrow, and nothing recovers a lost password. Without one the
 * archive is plaintext, exactly as before.
 *
 * @module
 */

import { msg } from '@lit/localize'
import {
  type DrawingFetch,
  isLockedDocument,
  type LayoutRepository,
  ProjectLockedError,
} from '../../data/index.js'
import {
  ARCHIVE_LIMITS,
  ARCHIVE_MAX_LAYOUTS,
  type ArchivedLayout,
  projectArchiveEntries,
} from '../../domain/archive/project-archive.js'
import { writeZip, type ZipEntry, ZipError, type ZipLimits } from '../../domain/archive/zip.js'
import { isProjectDocument, PROJECT_DOCUMENT_ID } from '../../domain/documents/project.js'
import { isSafeUuid, type StoredDevice, uuidOf } from '../../domain/index.js'
import { drawingFetch } from '../composition.js'
import { openProject, rawDatabase } from '../db/project-database.js'
import { preparePlan } from '../layouts/import.js'
import { offerDownload } from '../pdf/download.js'
import { streamCodecs } from './codec.js'

/** What an export touches; injectable so a test need not own the browser's databases. */
export interface ExportDependencies {
  readonly devices: (dbName: string) => Promise<readonly StoredDevice[]>
  /** The `project` document's name and client, when the database has one. */
  readonly projectDocument: (
    dbName: string,
  ) => Promise<{ readonly name: string; readonly client?: string } | undefined>
  /** The project's layouts: the heads, the drawings here, and fetching those that are not. */
  readonly layouts: (dbName: string) => Pick<LayoutRepository, 'list' | 'drawing' | 'fetchDrawings'>
  /** Fetches drawings from the server copy; does nothing for a local-only project. */
  readonly fetch: (dbName: string) => DrawingFetch
  /**
   * The limits the archive must keep, the import's ({@link ARCHIVE_LIMITS}) when absent. Only a
   * test passes others: reaching the real ones takes tens of megabytes.
   */
  readonly limits?: ZipLimits
  readonly now: () => Date
  readonly download: (bytes: Uint8Array, filename: string) => void
}

/**
 * Why the plans stop an export. A reason, so the page can translate it.
 *
 * - `notDownloaded`: a plan is not on this device and could not be fetched, usually offline.
 * - `unusable`: a plan cannot be shown here (a head nothing reads, or a plan the import checks
 *   refuse), so the archive could not hold it; the Rooms page offers to delete it.
 * - `tooLarge`: the project fits an archive without its plans, but not with them.
 */
export type PlansNotExportableReason = 'notDownloaded' | 'unusable' | 'tooLarge'

/** Thrown when the plans stop the archive from being whole. Nothing is offered then. */
export class PlansNotExportableError extends Error {
  override readonly name = 'PlansNotExportableError'

  /**
   * @param limitBytes for `tooLarge`, the compressed size the import reads, so the page can name
   *   it without importing this chunk's constants
   */
  constructor(
    readonly reason: PlansNotExportableReason,
    readonly limitBytes?: number,
  ) {
    super(
      reason === 'notDownloaded'
        ? 'A plan of this project is not on this device.'
        : reason === 'unusable'
          ? 'A plan of this project cannot be exported.'
          : 'The plans make the project larger than an import can read.',
    )
  }
}

/** The real databases and the browser's download. */
export const exportDefaults: ExportDependencies = {
  devices: (dbName) => openProject(dbName).devices.list(),
  projectDocument: (dbName) => projectDocumentIn(rawDatabase(dbName)),
  layouts: (dbName) => openProject(dbName).layouts,
  fetch: (dbName) => drawingFetch(dbName),
  now: () => new Date(),
  download: (bytes, filename) => offerDownload(bytes, filename, document, 'application/zip'),
}

/**
 * The database's `project` document, or `undefined` when it has none.
 *
 * Only a 404 means "none". Any other failure is thrown: exporting under the name the page shows
 * would hide that the database could not be read, and label the backup with a stale name.
 */
export async function projectDocumentIn(database: {
  readonly get: (id: string) => Promise<unknown>
}): Promise<{ readonly name: string; readonly client?: string } | undefined> {
  let stored: unknown
  try {
    stored = await database.get(PROJECT_DOCUMENT_ID)
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return undefined
    throw error
  }
  return isProjectDocument(stored) ? stored : undefined
}

/**
 * Whether an archive keeps the limits the reader enforces: files and inflated size before
 * compressing, the file's size after.
 */
function withinLimits(
  entries: readonly ZipEntry[],
  limits: ZipLimits,
  zipped?: Uint8Array,
): boolean {
  const inflated = entries.reduce((sum, entry) => sum + entry.data.length, 0)
  return (
    entries.length <= limits.maxEntries &&
    inflated <= limits.maxInflatedBytes &&
    (zipped === undefined || zipped.length <= limits.maxBytes)
  )
}

/**
 * Why an archive the import would refuse is refused, so the reader knows what to change.
 *
 * The plans are blamed only when the project fits without them: then removing or simplifying a
 * plan is what helps. Otherwise the plain "too large" stands, plans or not. Run only once the
 * archive failed, so the extra zip it may take costs nothing on the way that succeeds.
 *
 * @param withoutPlans the archive's entries with every plan and head left out
 */
async function tooLarge(
  withoutPlans: readonly ZipEntry[],
  limits: ZipLimits,
  plans: number,
  now: Date,
): Promise<Error> {
  const plain = new ZipError('tooLarge', 'The project is larger than an import can read.')
  if (plans === 0 || !withinLimits(withoutPlans, limits)) return plain
  const zipped = await writeZip(withoutPlans, streamCodecs, now)
  return withinLimits(withoutPlans, limits, zipped)
    ? new PlansNotExportableError('tooLarge', limits.maxBytes)
    : plain
}

/**
 * Every layout of the project, each plan through the plan import checks, ready to archive.
 *
 * All or none: a plan left out would make a backup that looks whole and is not.
 *
 * @throws {PlansNotExportableError} for a plan that is not here and cannot be fetched, or that
 *   cannot be shown
 * @throws {ZipError} `tooLarge` past `ARCHIVE_MAX_LAYOUTS`, which the import would refuse
 */
async function archivedLayouts(
  layouts: Pick<LayoutRepository, 'list' | 'drawing' | 'fetchDrawings'>,
  fetch: DrawingFetch,
): Promise<ArchivedLayout[]> {
  const { heads, unreadable } = await layouts.list()
  // The import's cap (L46), counted before any plan is fetched or read.
  if (heads.length + unreadable.length > ARCHIVE_MAX_LAYOUTS) {
    throw new ZipError('tooLarge', `The project has more than ${ARCHIVE_MAX_LAYOUTS} plans.`)
  }
  if (unreadable.length > 0) throw new PlansNotExportableError('unusable')
  // A failed fetch (offline, no answer) leaves the drawings as absent as a fetch that found none.
  const absent = await layouts.fetchDrawings(fetch).catch(() => heads.map((head) => head._id))
  if (absent.length > 0) throw new PlansNotExportableError('notDownloaded')

  const archived: ArchivedLayout[] = []
  // One at a time, as the import reads them: each plan is parsed into a DOM of up to 2 MiB.
  for (const head of heads) {
    const uuid = uuidOf(head._id)
    if (uuid === undefined || !isSafeUuid(uuid)) throw new PlansNotExportableError('unusable')
    const drawing = await layouts.drawing(head._id)
    if (drawing === undefined) throw new PlansNotExportableError('notDownloaded')
    // The import's own checks, on the stored plan (L46). Its sanitised bytes are what is written,
    // and the head is given their size and digest, so the file describes itself.
    const choice = await preparePlan(new Blob([drawing.plan as BlobPart]))
    if (!choice.ok) {
      if (choice.problem.kind === 'viewer-unavailable') {
        throw new Error('The plan checks could not be loaded.')
      }
      throw new PlansNotExportableError('unusable')
    }
    archived.push({
      head: {
        ...head,
        viewBox: choice.plan.viewBox,
        plan: { bytes: choice.plan.bytes.length, digest: choice.plan.digest },
      },
      plan: choice.plan.bytes,
    })
  }
  return archived
}

/**
 * The file name: the project's name made safe for a file system, then the local date.
 *
 * Characters Windows and macOS refuse in a name are replaced, not dropped, so `A/B` stays
 * readable as `A-B`. An empty result falls back to `project`.
 */
export function exportFilename(name: string, now: Date): string {
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
  const safe = name
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
  return `${safe === '' ? 'project' : safe} ${local.toISOString().slice(0, 10)}.zip`
}

/**
 * Exports one project's copy on this device.
 *
 * @param row which database, and the name the page shows (used when the database has no
 *   `project` document, as the first-run catalogue may not)
 * @param password seals the archive with WinZip AES-256; absent (`undefined`), the archive is
 *   plaintext. The strength floor is the dialog's (`ARCHIVE_PASSWORD_MIN_LENGTH`), not enforced
 *   here. The dialog hands over `undefined` when no password is chosen, never `''`.
 * @throws {ProjectLockedError} when the project is locked on this device; nothing is offered
 * @throws {PlansNotExportableError} when a plan could not be in the archive, or the plans make it
 *   larger than the import reads; nothing is offered
 * @throws {ZipError} `tooLarge` when the project is larger than the import reads without plans
 * @throws {RangeError} for an empty password, which cannot protect anything; nothing is offered
 */
export async function exportProject(
  row: { readonly dbName: string; readonly name: string; readonly client?: string },
  deps: ExportDependencies = exportDefaults,
  password?: string,
): Promise<void> {
  const [devices, stored] = await Promise.all([
    deps.devices(row.dbName),
    deps.projectDocument(row.dbName),
  ])
  // Before anything is built, so no partial archive exists even in memory. One locked document
  // is enough: the key state is per project. A locked project with no devices holds no codes
  // to lose and exports as the empty project it is.
  if (devices.some(isLockedDocument)) throw new ProjectLockedError('exporting')
  const layouts = await archivedLayouts(deps.layouts(row.dbName), deps.fetch(row.dbName))
  const now = deps.now()
  const project = stored ?? {
    name: row.name,
    ...(row.client === undefined ? {} : { client: row.client }),
  }
  // Never blank: the import refuses an archive that names no project, and the first-run project
  // has no name until it is given one. The page's own label for it stands in.
  const name =
    [project.name, row.name].map((candidate) => candidate.trim()).find((n) => n !== '') ??
    msg('Unnamed project')
  const archived = { name, ...(project.client === undefined ? {} : { client: project.client }) }
  const entries = projectArchiveEntries(archived, devices, now.toISOString(), layouts)
  const limits = deps.limits ?? ARCHIVE_LIMITS
  /** The reason to refuse, worked out only once the archive is known not to fit. */
  const refusal = () =>
    tooLarge(
      projectArchiveEntries(archived, devices, now.toISOString()),
      limits,
      layouts.length,
      now,
    )
  if (!withinLimits(entries, limits)) throw await refusal()
  // Only an absent password means plain. An empty one goes through and `writeZip` refuses it:
  // a caller that asked for protection never silently gets a plaintext archive.
  const zipped = await writeZip(
    entries,
    streamCodecs,
    now,
    password === undefined ? {} : { password },
  )
  if (!withinLimits(entries, limits, zipped)) throw await refusal()
  deps.download(zipped, exportFilename(name, now))
}
