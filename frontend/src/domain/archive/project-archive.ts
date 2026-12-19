/**
 * A project as a set of JSON files: what an export writes and an import reads back.
 *
 * ```
 * manifest.json          { format, version, exportedAt, devices }
 * project.json           { name, client? }
 * devices/<uuid>.json    one device document each
 * layouts/<uuid>.json    one layout head each (version 3, #463)
 * layouts/<uuid>/plan.svg  that layout's sanitised plan
 * ```
 *
 * A layout's `woven.svg` is never written: it is derived from the plan, the head and the devices,
 * and the import weaves it again. Checking a plan needs the browser's DOM, so this module only
 * pairs each head with its plan and checks the head; `ui/archive` runs the plan import checks.
 *
 * One file per device so a person can open the zip and read, or diff, a single device. The
 * container is `zip.ts`; this module only decides what goes in the files and what comes out.
 *
 * **Importing does not trust the file.** It came from somewhere else and may have been edited,
 * so each device is rebuilt through `planNewDevice` from its setup code - the credential fields
 * are derived again rather than copied, and a payload that disagrees with its manual code is
 * refused - and only the fields a device has are carried over, each checked. Nothing here ever
 * puts a setup code into an error message; the file name says which device it was.
 *
 * @module
 */

import { CATALOG_FIELD_KEYS, isHttpsUrl } from '../catalog/copy.js'
import { DraftError } from '../documents/draft.js'
import { planDraftDevice } from '../documents/draft-device.js'
import { documentTypeOf, isSafeUuid, uuidOf } from '../documents/ids.js'
import { planNewDevice } from '../documents/new-device.js'
import { schemaVersionOf } from '../documents/schema.js'
import type { CatalogSource, DeviceDocument, StoredDevice, Unsaved } from '../documents/types.js'
import { type LayoutHead, readLayoutHead } from '../layouts/head.js'
import { isValidRoomPath, ROOM_PATH_SEPARATOR, roomPathKey, splitRoomPath } from '../rooms/path.js'
import type { Outline, Placement, Remark } from '../sync/merge.js'
import { decodeUtf8, encodeUtf8 } from '../text/utf8.js'
import type { ZipEntry, ZipLimits } from './zip.js'

/** What `manifest.json` says the archive is. Anything else is not one of ours. */
export const ARCHIVE_FORMAT = 'matter-manager-project'

/**
 * The shape this build writes and reads. An archive from a newer build is refused by name
 * rather than imported partially: a field it relies on would silently be dropped.
 */
export const ARCHIVE_VERSION = 3

/**
 * The version an archive is written as: the lowest that can read it.
 *
 * Version 2 added drafts (#358). An archive with none is still a version 1 archive, and is
 * written as one, so an older build can still restore it. An archive with a draft is version 2,
 * so an older build refuses it as newer rather than refusing one draft as "no setup code" or,
 * worse, importing a draft that happens to hold every field as a complete device.
 *
 * Version 3 added plans (#463). A version 2 reader ignores `layouts/`, so an archive with a plan
 * must say 3: an older build then refuses it whole rather than restoring it without its plans.
 */
function versionFor(devices: readonly StoredDevice[], layouts: number): number {
  return Math.max(1, layouts > 0 ? 3 : 1, ...devices.map(schemaVersionOf))
}

/**
 * The most plans an archive may hold. Each one is parsed into a DOM, sanitised and woven on
 * import, so the count bounds the work a 24 MiB zip can ask of a phone: repetitive JSON inflates
 * within {@link ARCHIVE_LIMITS} to hundreds of heads, each placing every device. Fifty is many
 * floors of many buildings; the export refuses past it too, so no backup is unreadable.
 */
export const ARCHIVE_MAX_LAYOUTS = 50

/** The room a device is filed under when the archive gives it none that is usable. */
export const IMPORTED_ROOM = 'Imported'

/**
 * What an import may read. Generous for a house (a few hundred devices make well under 1 MB),
 * and small enough that a hostile file cannot exhaust a phone's memory.
 */
export const ARCHIVE_LIMITS: ZipLimits = {
  // 24 MiB compressed since plans (#463): a plan is up to 2 MiB, and one with raster images in it
  // hardly compresses. Inflated stays at 50 MiB, which is what bounds the memory an import needs.
  maxBytes: 24 * 1024 * 1024,
  maxInflatedBytes: 50 * 1024 * 1024,
  maxEntries: 10_002,
}

/** Why an archive could not be imported. A code, so the interface can translate it. */
export type ArchiveProblem =
  /** No manifest, another format, or no project name. */
  | 'notAProject'
  /** Written by a newer version of the application. */
  | 'newerVersion'
  /** One device does not hold together; {@link ArchiveError.file} says which. */
  | 'badDevice'
  /**
   * One layout does not hold together: a head that does not read, a head and a plan that do not
   * pair up, or a plan the plan import checks refuse. {@link ArchiveError.file} says which.
   */
  | 'badLayout'
  /** More than {@link ARCHIVE_MAX_LAYOUTS} plans. */
  | 'tooManyLayouts'

/** Thrown for an archive that cannot be imported. */
export class ArchiveError extends Error {
  override readonly name = 'ArchiveError'

  constructor(
    readonly problem: ArchiveProblem,
    message: string,
    /** The file inside the archive the problem is in, when it is one file. */
    readonly file?: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/** The project as the archive describes it. */
export interface ArchivedProject {
  readonly name: string
  readonly client?: string
}

/** A layout as the archive holds it: the head and its plan, `woven.svg` never among them. */
export interface ArchivedLayout {
  readonly head: LayoutHead | Unsaved<LayoutHead>
  /** `plan.svg`, as sanitised; the export runs it through the plan import checks first. */
  readonly plan: Uint8Array
}

/** A layout as an import reads it, before its plan is checked. */
export interface ImportedLayout {
  /** Only the fields a head has, each checked by `readLayoutHead`. */
  readonly head: Unsaved<LayoutHead>
  /** `plan.svg` as the file holds it: **not checked yet**, it must pass the plan import checks. */
  readonly plan: Uint8Array
  /** The plan's file in the archive, for a refusal to name. */
  readonly file: string
}

/** What an import produces: everything to write, nothing written. */
export interface ImportedProject {
  readonly project: ArchivedProject
  readonly devices: readonly Unsaved<StoredDevice>[]
  /** How many devices had no usable room and were filed under {@link IMPORTED_ROOM}. */
  readonly refiled: number
  /** The layouts, each head paired with its plan. Empty for a version 1 or 2 archive. */
  readonly layouts: readonly ImportedLayout[]
}

const MANIFEST = 'manifest.json'
const PROJECT = 'project.json'
const DEVICES = 'devices/'
const LAYOUTS = 'layouts/'
const PLAN_FILE = 'plan.svg'
/** `layouts/<id>.json`, a head. The id is checked separately, so a bad one is refused by name. */
const HEAD_ENTRY = /^layouts\/([^/]+)\.json$/
/** `layouts/<id>/plan.svg`, a plan. */
const PLAN_ENTRY = /^layouts\/([^/]+)\/plan\.svg$/

/** The head's file and its plan's, for one layout uuid. */
const headFile = (uuid: string) => `${LAYOUTS}${uuid}.json`
const planFile = (uuid: string) => `${LAYOUTS}${uuid}/${PLAN_FILE}`

/** Replication state and the repository's stamp: not part of a device, so never exported. */
const NOT_EXPORTED = new Set(['_rev', '_conflicts', '_attachments', '_deleted', 'updatedAt'])

const file = (name: string, value: unknown): ZipEntry => ({
  name,
  data: encodeUtf8(`${JSON.stringify(value, null, 2)}\n`),
})

/**
 * One placement with only the fields a placement has: a position or a removal, and its `at`.
 * `readLayoutHead` has already dropped every entry that is neither.
 */
function placementOf(entry: Placement): Placement {
  return entry.removed === true
    ? { removed: true, at: entry.at }
    : { x: entry.x as number, y: entry.y as number, at: entry.at }
}

/** One outline (#464) with only the fields an outline has: a shape path or a removal, and `at`. */
function outlineOf(entry: Outline): Outline {
  return entry.removed === true
    ? { removed: true, at: entry.at }
    : { shape: [...entry.shape], at: entry.at }
}

/**
 * A head with exactly the fields a head has, and its placements likewise.
 *
 * Named field by field rather than spread, both ways: a head is untrusted (any member's client or
 * a direct CouchDB write may have added a field), and a spread would carry whatever that was into
 * a file made to travel, or from a file into the database. No setup code can ride along this way.
 */
function headFields(head: LayoutHead | Unsaved<LayoutHead>): Unsaved<LayoutHead> {
  return {
    _id: head._id,
    type: 'layout',
    room: head.room,
    title: head.title,
    viewBox: [...head.viewBox] as unknown as LayoutHead['viewBox'],
    plan: { bytes: head.plan.bytes, digest: head.plan.digest },
    // `Object.fromEntries`, so a `__proto__` key stays an entry, as the merge keeps it.
    placements: Object.fromEntries(
      Object.entries(head.placements).map(([device, entry]) => [device, placementOf(entry)]),
    ),
    ...(head.outlines === undefined
      ? {}
      : {
          outlines: Object.fromEntries(
            Object.entries(head.outlines).map(([room, entry]) => [room, outlineOf(entry)]),
          ),
        }),
    roomAt: head.roomAt,
    titleAt: head.titleAt,
    createdAt: head.createdAt,
  }
}

/** What of the project an archived head may refer to: its devices, and the rooms they are in. */
interface ArchiveContents {
  /** The uuids of the archive's devices, as placements key them. */
  readonly devices: ReadonlySet<string>
  /**
   * The {@link roomPathKey} of every room the archive's devices and layouts are filed in, and of
   * each room above one: the rooms an outline may name. A set, so asking is one lookup rather
   * than a scan of every filed room for every outline (CodeRabbit on #472).
   */
  readonly held: ReadonlySet<string>
}

/**
 * A head keeping only the placements of devices in the archive, and only the outlines (#464) of
 * rooms in it, both ways.
 *
 * On export, the devices and the heads are separate reads, and sync may add a device and its
 * placement between them; a head also keeps entries for devices not yet replicated here. On
 * import, a placement for a device the archive lacks could never be shown, and an archive could
 * make every head carry thousands. Neither is a reason to refuse: the archive is a projection of
 * the project, and a placement without its device is not part of it.
 *
 * An outline's room is in the archive when a device or a plan of the archive is filed in it or
 * below it: a floor outlined on a site plan exists through the rooms on that floor.
 */
function placedOnly(head: Unsaved<LayoutHead>, contents: ArchiveContents): Unsaved<LayoutHead> {
  const roomHeld = (room: string): boolean => contents.held.has(roomPathKey(room))
  return {
    ...head,
    placements: Object.fromEntries(
      Object.entries(head.placements).filter(([device]) => contents.devices.has(device)),
    ),
    ...(head.outlines === undefined
      ? {}
      : {
          outlines: Object.fromEntries(
            Object.entries(head.outlines).filter(([room]) => roomHeld(room)),
          ),
        }),
  }
}

/**
 * What an archive of these devices and heads holds, for {@link placedOnly}: the devices' uuids,
 * as placements key them, and the rooms the devices and the heads are filed in.
 */
const contentsOf = (
  devices: readonly { readonly _id: string; readonly room?: string }[],
  heads: readonly { readonly room: string }[],
): ArchiveContents => ({
  devices: new Set(devices.map((device) => uuidOf(device._id) ?? device._id)),
  held: new Set(
    [...devices.flatMap((device) => device.room ?? []), ...heads.map((head) => head.room)].flatMap(
      (room) => {
        const segments = splitRoomPath(roomPathKey(room))
        return segments.map((_, i) => segments.slice(0, i + 1).join(ROOM_PATH_SEPARATOR))
      },
    ),
  ),
})

/**
 * The files of an export.
 *
 * @param project the project's name and client
 * @param devices every device, as stored
 * @param exportedAt ISO 8601, recorded in the manifest
 * @param layouts every layout, each plan already through the plan import checks (lesson L46);
 *   each head keeps only the placements of `devices`, and the outlines of rooms the devices and
 *   layouts are filed in ({@link placedOnly})
 * @throws {RangeError} for a head whose uuid is not safe in a path: written, it would name a file
 *   outside `layouts/`, which a zip tool might extract there and the import refuses
 */
export function projectArchiveEntries(
  project: ArchivedProject,
  devices: readonly StoredDevice[],
  exportedAt: string,
  layouts: readonly ArchivedLayout[] = [],
): ZipEntry[] {
  const exported = contentsOf(
    devices,
    layouts.map(({ head }) => head),
  )
  const layoutFiles = layouts.flatMap(({ head, plan }) => {
    const uuid = uuidOf(head._id)
    if (documentTypeOf(head._id) !== 'layout' || uuid === undefined || !isSafeUuid(uuid)) {
      throw new RangeError('A layout id is not safe to name a file with.')
    }
    return [
      file(headFile(uuid), placedOnly(headFields(head), exported)),
      { name: planFile(uuid), data: plan },
    ]
  })
  return [
    file(MANIFEST, {
      format: ARCHIVE_FORMAT,
      version: versionFor(devices, layouts.length),
      exportedAt,
      devices: devices.length,
      ...(layouts.length === 0 ? {} : { layouts: layouts.length }),
    }),
    file(PROJECT, {
      name: project.name,
      ...(project.client === undefined ? {} : { client: project.client }),
    }),
    ...devices.map((device) =>
      file(
        `${DEVICES}${uuidOf(device._id) ?? device._id}.json`,
        Object.fromEntries(Object.entries(device).filter(([key]) => !NOT_EXPORTED.has(key))),
      ),
    ),
    ...layoutFiles,
  ]
}

/** One file parsed as JSON, or `undefined` when it is not JSON at all. */
function parsed(entry: ZipEntry): unknown {
  try {
    return JSON.parse(decodeUtf8(entry.data)) as unknown
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Trimmed text, or `undefined` for anything that is not a non-blank string. */
function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** A timestamp string that parses, or `undefined`. */
function timestamp(value: unknown): string | undefined {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : undefined
}

/** `{ [key]: value }`, or `{}` when there is no value; see `catalog/copy.ts`. */
const present = <V>(key: string, value: V | undefined): Record<string, V> =>
  value === undefined ? {} : { [key]: value }

const CATALOG_SOURCES: ReadonlySet<string> = new Set<CatalogSource>([
  'found',
  'missing',
  'test-vendor',
  'unusable',
])
const LINK_KEYS: ReadonlySet<string> = new Set([
  'productUrl',
  'supportUrl',
  'userManualUrl',
  'commissioningFlowUrl',
])

/**
 * The catalogue block, each field checked, or nothing.
 *
 * All or nothing on the two fields that make it a block: without `catalogCheckedAt` and a known
 * `catalogSource` the rest cannot be told apart from a lookup that never happened, and dropping
 * it lets the backfill ask the catalogue again, which is the honest outcome.
 */
function catalogBlock(value: Record<string, unknown>): Partial<DeviceDocument> {
  const checkedAt = timestamp(value.catalogCheckedAt)
  const source = typeof value.catalogSource === 'string' ? value.catalogSource : undefined
  if (checkedAt === undefined || source === undefined || !CATALOG_SOURCES.has(source)) return {}

  const block: Record<string, unknown> = { catalogCheckedAt: checkedAt, catalogSource: source }
  for (const key of CATALOG_FIELD_KEYS) {
    if (key === 'catalogCheckedAt' || key === 'catalogSource') continue
    const raw = value[key]
    if (key === 'deviceTypeId') {
      if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) block[key] = raw
    } else if (LINK_KEYS.has(key)) {
      // Rendered as a link on the device page, so only `https:`: an imported
      // `javascript:` URL is the classic way to turn a backup into an attack.
      const link = text(raw)
      if (isHttpsUrl(link)) block[key] = link
    } else {
      Object.assign(block, present(key, text(raw)))
    }
  }
  return block as Partial<DeviceDocument>
}

/** Remarks, each with every field it must have; `undefined` if any is malformed. */
function remarksOf(value: unknown): readonly Remark[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const remarks: Remark[] = []
  for (const item of value) {
    if (!isRecord(item)) return undefined
    const { id, text: body, authorSub, authorName, createdAt } = item
    if (
      typeof id !== 'string' ||
      id === '' ||
      typeof body !== 'string' ||
      typeof authorSub !== 'string' ||
      typeof authorName !== 'string' ||
      timestamp(createdAt) === undefined
    ) {
      return undefined
    }
    remarks.push({ id, text: body, authorSub, authorName, createdAt: createdAt as string })
  }
  return remarks
}

/**
 * Rebuilds one device from its file.
 *
 * @returns the device, and whether its room had to be replaced
 * @throws {ArchiveError} `badDevice`, naming the file, when it does not hold together
 */
function readDevice(entry: ZipEntry): {
  readonly device: Unsaved<StoredDevice>
  readonly refiled: boolean
} {
  const refuse = (why: string, cause?: unknown): never => {
    throw new ArchiveError(
      'badDevice',
      `${entry.name}: ${why}`,
      entry.name,
      cause === undefined ? undefined : { cause },
    )
  }

  const value = parsed(entry)
  if (!isRecord(value)) return refuse('not a JSON object.')

  const id = value._id
  const uuid = typeof id === 'string' && documentTypeOf(id) === 'device' ? uuidOf(id) : undefined
  if (uuid === undefined || !isSafeUuid(uuid)) return refuse('not a device id.')

  const addedAt = timestamp(value.addedAt)
  if (addedAt === undefined) return refuse('no valid "added" timestamp.')

  const remarks = remarksOf(value.remarks)
  if (remarks === undefined) return refuse('a remark is malformed.')

  const payload = text(value.payload)
  const manualCode = text(value.manualCode)
  const credential = payload ?? manualCode
  if (value.status !== undefined && value.status !== 'draft') return refuse('an unknown status.')
  // A draft is rebuilt through the draft planner (#358): every value it has checked as a
  // device's would be, nothing required but one value. Its setup code, when it has one, is
  // derived again exactly as a device's is.
  if (value.status === 'draft') {
    let draft: Unsaved<StoredDevice>
    try {
      draft = planDraftDevice(
        {
          credential: credential ?? '',
          name: typeof value.name === 'string' ? value.name : '',
          room: typeof value.room === 'string' ? value.room : '',
          installedAt: typeof value.installedAt === 'string' ? value.installedAt : '',
          ...(typeof value.spot === 'string' ? { spot: value.spot } : {}),
          ...(typeof value.serial === 'string' ? { serial: value.serial } : {}),
        },
        [],
        { uuid: () => uuid, now: () => addedAt },
      )
    } catch (cause) {
      if (cause instanceof DraftError) return refuse(`${cause.field} is not usable.`, cause)
      throw cause
    }
    if (payload !== undefined && manualCode !== undefined && draft.manualCode !== manualCode) {
      return refuse('the payload and the manual code are different codes.')
    }
    // Not disabled: a draft has never been in service.
    // A catalogue block only for a code that names its product: one beside no code, or a short
    // code, would describe a product this draft cannot be shown to be (CodeRabbit on #369).
    const block = draft.vendorId === undefined ? {} : catalogBlock(value)
    return { device: { ...draft, remarks, ...block }, refiled: false }
  }
  if (credential === undefined) return refuse('no setup code.')

  const room =
    typeof value.room === 'string' && isValidRoomPath(value.room) ? value.room : undefined
  const optional = (key: 'spot' | 'serial') =>
    typeof value[key] === 'string' ? { [key]: value[key] as string } : {}

  let planned: Unsaved<DeviceDocument>
  try {
    planned = planNewDevice(
      {
        credential,
        name: typeof value.name === 'string' ? value.name : '',
        room: room ?? IMPORTED_ROOM,
        installedAt: typeof value.installedAt === 'string' ? value.installedAt : '',
        ...optional('spot'),
        ...optional('serial'),
      },
      [],
      { uuid: () => uuid, now: () => addedAt },
    )
  } catch (cause) {
    // A DraftError names the field and never the code; anything else is a bug, not the file.
    if (cause instanceof DraftError) return refuse(`${cause.field} is not usable.`, cause)
    if (cause instanceof Error && cause.name === 'PayloadError') {
      return refuse('the setup code is not valid.', cause)
    }
    throw cause
  }

  // Both present: they must be the same code. A payload edited to match another device while
  // its manual code was not would otherwise import as one device carrying two identities.
  if (payload !== undefined && manualCode !== undefined && planned.manualCode !== manualCode) {
    return refuse('the payload and the manual code are different codes.')
  }

  const disabled = value.disabled === true
  const disabledAt = disabled ? timestamp(value.disabledAt) : undefined
  return {
    device: {
      ...planned,
      disabled,
      ...present('disabledAt', disabledAt),
      remarks,
      ...catalogBlock(value),
    },
    refiled: room === undefined,
  }
}

/**
 * Pairs each head under `layouts/` with its plan, and reads the heads.
 *
 * Only the two shapes the export writes are layout files; anything else under `layouts/` (a
 * `woven.svg` a tool added, a note) is ignored, as a file outside `devices/` is. Within those
 * shapes nothing is let go: an id that is not safe in a path, a head that `readLayoutHead`
 * refuses or whose id is not the one its file name says, and a head or a plan without the other,
 * each refuse the whole archive. A head's revision and stamp are not in the file, and the
 * repository writes its own; the read is given stand-ins so it can check the rest.
 *
 * Placements are kept only for devices the archive holds, outlines only for its rooms
 * ({@link placedOnly}).
 *
 * @param devices the archive's devices
 * @throws {ArchiveError} `badLayout`, naming the file; `tooManyLayouts` past
 *   {@link ARCHIVE_MAX_LAYOUTS}
 */
function readLayouts(
  entries: readonly ZipEntry[],
  devices: readonly Unsaved<StoredDevice>[],
): ImportedLayout[] {
  const refuse = (name: string, why: string): never => {
    throw new ArchiveError('badLayout', `${name}: ${why}`, name)
  }
  const heads = new Map<string, ZipEntry>()
  const plans = new Map<string, ZipEntry>()
  for (const entry of entries) {
    const head = HEAD_ENTRY.exec(entry.name)
    const plan = head === null ? PLAN_ENTRY.exec(entry.name) : null
    const uuid = (head ?? plan)?.[1]
    if (uuid === undefined) continue
    if (!isSafeUuid(uuid)) refuse(entry.name, 'not a layout id.')
    ;(head === null ? plans : heads).set(uuid, entry)
  }
  // Counted before any head is parsed: the bound is on the work, so it comes first.
  if (Math.max(heads.size, plans.size) > ARCHIVE_MAX_LAYOUTS) {
    throw new ArchiveError(
      'tooManyLayouts',
      `The export holds more than ${ARCHIVE_MAX_LAYOUTS} plans.`,
    )
  }

  const read: { head: Unsaved<LayoutHead>; plan: ZipEntry }[] = []
  for (const [uuid, entry] of heads) {
    const plan = plans.get(uuid)
    if (plan === undefined) return refuse(entry.name, 'a plan head without its plan.')
    const value = parsed(entry)
    if (!isRecord(value)) return refuse(entry.name, 'not a JSON object.')
    if (value._id !== `layout:${uuid}`) return refuse(entry.name, 'the id is not its file name.')
    const head = readLayoutHead({ ...value, _rev: '0-archive', updatedAt: 'archive' })
    if (head === undefined) return refuse(entry.name, 'not a usable plan head.')
    read.push({ head: headFields(head), plan })
  }
  for (const [uuid, entry] of plans) {
    if (!heads.has(uuid)) refuse(entry.name, 'a plan without its head.')
  }
  // After every head is read, since a room exists through any plan filed in it, not only its own.
  const contents = contentsOf(
    devices,
    read.map(({ head }) => head),
  )
  return read.map(({ head, plan }) => ({
    head: placedOnly(head, contents),
    plan: plan.data,
    file: plan.name,
  }))
}

/**
 * Reads an archive's files back into a project and the devices to write.
 *
 * Plans and does not write, like the rest of this package: a refusal leaves nothing behind
 * because there is nothing here that could have written anything.
 *
 * @param entries the files, from `readZip`
 * @throws {ArchiveError} for an archive that is not a project, is from a newer version, or holds
 *   a device or a layout that does not hold together - the whole import is refused, never half
 *   of it. A plan's own checks are the caller's (`ui/archive/project-import.ts`).
 */
export function readProjectArchive(entries: readonly ZipEntry[]): ImportedProject {
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  // The export never writes two files with one name (`writeZip` refuses), and zip tools disagree
  // on which of the two is the file: the import could restore one while a person checking the
  // archive with another tool reads the other.
  if (byName.size !== entries.length) {
    throw new ArchiveError('notAProject', 'The export holds two files with the same name.')
  }

  const manifestEntry = byName.get(MANIFEST)
  const manifest = manifestEntry === undefined ? undefined : parsed(manifestEntry)
  if (!isRecord(manifest) || manifest.format !== ARCHIVE_FORMAT) {
    throw new ArchiveError('notAProject', 'This is not a Matter Manager project export.')
  }
  if (typeof manifest.version !== 'number' || manifest.version > ARCHIVE_VERSION) {
    throw new ArchiveError('newerVersion', 'This export was made by a newer version.')
  }

  const projectEntry = byName.get(PROJECT)
  const project = projectEntry === undefined ? undefined : parsed(projectEntry)
  const name = isRecord(project) ? text(project.name) : undefined
  if (!isRecord(project) || name === undefined) {
    throw new ArchiveError('notAProject', 'The export does not name its project.')
  }
  const client = text(project.client)

  const devices: Unsaved<StoredDevice>[] = []
  const seen = new Set<string>()
  let refiled = 0
  for (const entry of entries) {
    if (!entry.name.startsWith(DEVICES) || !entry.name.endsWith('.json')) continue
    const read = readDevice(entry)
    if (seen.has(read.device._id)) {
      throw new ArchiveError(
        'badDevice',
        `${entry.name}: a second device with the same id.`,
        entry.name,
      )
    }
    seen.add(read.device._id)
    devices.push(read.device)
    if (read.refiled) refiled++
  }

  return {
    project: { name, ...(client === undefined ? {} : { client }) },
    devices,
    refiled,
    layouts: readLayouts(entries, devices),
  }
}
