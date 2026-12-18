/**
 * Creating and listing projects — the one place this application needs a network.
 *
 * Everything else here works offline, because everything else is written to a local database
 * first. Creating a project cannot be: it means creating a CouchDB database, writing its
 * `_security` and installing its access rules, all of which need admin credentials the browser
 * does not and must not have (ADR 0003).
 *
 * **Nothing is queued.** A "create project" waiting to run when the network returns would be a
 * project the user believes exists: they would name it, put devices in it, and find later that
 * neither the project nor the devices were ever real. Refusing immediately is the honest
 * answer, and it is the whole of the second scenario in M5-1.
 *
 * Failures are reported as **reasons, not messages**. The message is the view's business, so
 * that it is translated — see issue #75, which is what happens when a domain module writes
 * English into an interface that is sometimes German.
 *
 * @module
 */

/**
 * A project DEK wrapped for the escrow public key, as `POST /projects` carries it (#305): the
 * `kid` and `wrapped` of the source database's `key:escrow` document, verbatim.
 */
export interface EscrowWrap {
  /** The escrow kid the wrap was made for, from `GET /escrowkey`. */
  readonly kid: string
  /** base64, the RSA-OAEP-256 wrap of the project DEK. */
  readonly wrapped: string
}

/** What the caller wants to create. */
export interface NewProject {
  readonly name: string
  /** Who the project is for. Optional, as the contract has it. */
  readonly client?: string
  /**
   * The escrow wrap the server test-unwraps before creating anything (spec decision 10). The
   * server stores nothing from it: the same wrap reaches the new database by replication, as
   * `key:escrow`. Promoting always sends one (`project-actions.ts`).
   *
   * Optional in the type because the contract makes it so — it is required only on a
   * deployment with escrow configured, and ignored elsewhere.
   */
  readonly escrowWrap?: EscrowWrap
}

/**
 * What the caller wants to change. Every field is optional and independent, but at least one
 * must be present — the contract declares `minProperties: 1`, so an empty patch is a 400.
 */
export interface ProjectPatch {
  readonly name?: string
  /** `null` clears the client; absent leaves it alone. There is no third spelling. */
  readonly client?: string | null
  /** Absent leaves the state alone: archiving and unarchiving are both explicit. */
  readonly archived?: boolean
  /**
   * The owner's choice during the read-only grace (#211, #284): `false` keeps the project
   * writable, taking one of the plan's writable slots; `true` gives its slot up, which the
   * server allows only while the owner is over the limit. Owner only, and never in one body
   * with `archived` (the contract answers that with a 400).
   */
  readonly readOnly?: boolean
  /**
   * The owner's choice ahead of a scheduled downgrade (#397): `true` keeps the project among
   * those that stay writable, `false` withdraws the choice. Owner only, on any plan or state;
   * anybody else is refused `403 not-the-owner`.
   */
  readonly keepOnDowngrade?: boolean
}

/** A project, as `GET /projects` and `POST /projects` both return it. */
export interface Project {
  readonly projectId: string
  readonly dbName: string
  readonly name: string
  /** Who the project is for, when it was given one. */
  readonly client?: string
  readonly role: 'owner' | 'manage' | 'write' | 'read'
  readonly owner: { readonly ownerType: 'user' | 'org'; readonly ownerId: string }
  /**
   * Whether the project has been put away (#55).
   *
   * Required, as the contract declares it, even though the stored field is optional: the API
   * answers the question for every project, so nothing here has to read an absence as a `false`.
   * Archived projects are still listed - a client that could not see what it had put away could
   * not bring it back.
   */
  readonly archived: boolean
  /**
   * When it was put away, in seconds since the epoch, as the contract declares. Absent while
   * active.
   */
  readonly archivedAt?: number
  /**
   * Over its owner's plan limit after a downgrade (#211, #284): listed, readable and syncing,
   * and CouchDB refuses every write to it, for every participant. Never `true` on an archived
   * project.
   *
   * Required by the contract, optional here: a list cached by an older build, or answered by an
   * API older than #57, lacks it, and absent reads as writable. {@link readLifecycle} always
   * fills it in for what this client parses.
   */
  readonly readOnly?: boolean
  /** When the read-only grace ends, in seconds since the epoch. Present only while `readOnly`. */
  readonly graceUntil?: number
  /**
   * Archived because its read-only grace ended, rather than by a person: an upgrade brings it
   * back, which it never does for an archive somebody chose. Only ever `true` on an archived
   * project; optional for the reason {@link readOnly} is.
   */
  readonly autoArchived?: boolean
  /**
   * When the server may hard-delete the archived project, in seconds since the epoch
   * (`archivedAt` plus 90 days). Present only while archived.
   */
  readonly deleteAfter?: number
  /**
   * The owner chose to keep it writable when a scheduled downgrade takes effect (#397, ADR
   * 0025); the server then takes chosen projects first. Required in the contract (backend PR
   * #111) and sent to every participant, but absent from an older backend: its presence is how
   * the page knows the choice can be made at all, so absent stays absent, never `false`.
   */
  readonly keepOnDowngrade?: boolean
}

/** The read-only grace lifecycle fields of a {@link Project}, as {@link readLifecycle} reads them. */
export type Lifecycle = Pick<Project, 'readOnly' | 'graceUntil' | 'autoArchived' | 'deleteAfter'>

/** A deadline as the contract writes one: whole seconds since the epoch, after it began. */
function isEpochSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * The read-only grace lifecycle of a project as the contract allows it to be, whatever the body
 * said (#211, #284).
 *
 * Read defensively, because a wrong answer here is a page that invites writes the server refuses,
 * or tells a reader a project is deleted on a date nobody set. A flag that is not exactly `true`
 * reads as `false`, so an older API or cache reads as writable, which is what it was. A deadline
 * that is not whole positive seconds is dropped, and the page then says what it can without a
 * date. The pairings the contract fixes are enforced too: `readOnly` and `graceUntil` only on an
 * active project, `autoArchived` and `deleteAfter` only on an archived one.
 *
 * @param raw a project as the server or the cache gave it, possibly from another build
 */
export function readLifecycle(raw: {
  readonly archived?: unknown
  readonly readOnly?: unknown
  readonly graceUntil?: unknown
  readonly autoArchived?: unknown
  readonly deleteAfter?: unknown
}): Required<Pick<Lifecycle, 'readOnly' | 'autoArchived'>> & Lifecycle {
  const archived = raw.archived === true
  const readOnly = !archived && raw.readOnly === true
  const autoArchived = archived && raw.autoArchived === true
  return {
    readOnly,
    autoArchived,
    ...(readOnly && isEpochSeconds(raw.graceUntil) ? { graceUntil: raw.graceUntil } : {}),
    ...(archived && isEpochSeconds(raw.deleteAfter) ? { deleteAfter: raw.deleteAfter } : {}),
  }
}

/**
 * A project from the API, its lifecycle read by {@link readLifecycle} and its downgrade choice
 * by {@link readKeepOnDowngrade}; nothing else changed.
 */
function parsed(raw: Project): Project {
  const {
    readOnly: _r,
    graceUntil: _g,
    autoArchived: _a,
    deleteAfter: _d,
    keepOnDowngrade: _k,
    ...rest
  } = raw
  return { ...rest, ...readLifecycle(raw), ...readKeepOnDowngrade(raw) }
}

/**
 * The owner's choice to keep a project writable after a scheduled downgrade (#397): kept when
 * it is a boolean, dropped otherwise. An older backend, or a list cached from one, sends none,
 * and the page then offers no choice it could not save (the deploy-order rule: the frontend
 * ships before backend PR #111).
 */
export function readKeepOnDowngrade(raw: { readonly keepOnDowngrade?: unknown }): {
  readonly keepOnDowngrade?: boolean
} {
  return typeof raw.keepOnDowngrade === 'boolean' ? { keepOnDowngrade: raw.keepOnDowngrade } : {}
}

/** Why creating a project did not work. The view turns each of these into a sentence. */
export type CreateFailure =
  /** The browser is certain there is no network. Nothing was attempted. */
  | 'offline'
  /** The request went out and did not arrive, or the answer never came. */
  | 'unreachable'
  /** Not signed in, or the token has expired. */
  | 'not-signed-in'
  /** The plan does not include this (ADR 0009), and the server named no more specific reason. */
  | 'not-entitled'
  /** The owner's plan has no synchronized projects (`403`, reason `plan-no-sync`). */
  | 'plan-no-sync'
  /** The owner's plan has no room for another active project (`403`, `project-limit-reached`). */
  | 'project-limit-reached'
  /** The caller's role may not change settings (`403`, `not-a-manager`): ask the owner. */
  | 'not-a-manager'
  /** The server would not accept the request — a name too long, say. */
  | 'refused'
  /**
   * Somebody else changed the same thing at the same time, and the server gave up after its own
   * retries (`409`): nothing was written, and trying again is right.
   */
  | 'conflict'
  /** Something went wrong at the other end. */
  | 'failed'
  /**
   * The server has no escrow key (`GET /escrowkey` answers 404: the feature is off there), so
   * no escrow wrap can be made and the project would land on the server unrecoverable. Nothing
   * was sent (#305).
   */
  | 'escrow-unavailable'

/** Creating a project did not work, and nothing was created. */
export class ProjectCreationError extends Error {
  override readonly name = 'ProjectCreationError'
  readonly reason: CreateFailure

  constructor(reason: CreateFailure) {
    super(`A project could not be created: ${reason}.`)
    this.reason = reason
  }
}

/** Why changing a project did not work: everything creating can fail with, and a 404. */
export type UpdateFailure =
  | CreateFailure
  /** No such project, or the caller is not a participant — the API answers both the same. */
  | 'not-found'
  /**
   * `readOnly` was sent by somebody other than the owner (`403`, `not-the-owner`): which projects
   * keep the plan's writable slots is the owner's choice (#284).
   */
  | 'not-the-owner'
  /**
   * A transfer offer from an owner whose plan does not include handing projects over (`403`,
   * `plan-no-transfer`, #399): upgrading is the way. A pending offer stays acceptable.
   * TODO(contract mirror): `openapi.yaml` gains `PlanHasNoTransfer` when it is next copied
   * from the backend; backend PR #107 declared it.
   */
  | 'plan-no-transfer'
  /**
   * An invitation to a project already holding as many people besides its owner as the owner's
   * plan allows (`403`, `member-limit-reached`, #415). Role changes are never refused for it.
   */
  | 'member-limit-reached'

/** A role somebody besides the owner can be given (`PUT /projects/{id}/members`). */
export type MemberRole = 'manage' | 'write' | 'read'

/** One person on a project, as `GET /projects/{projectId}/members` lists them. */
export interface Member {
  readonly sub: string
  /** Empty when the server could not look the address up. */
  readonly email: string
  readonly displayName?: string
  readonly role: MemberRole | 'owner'
}

/** What inviting somebody, or changing their role, sends. */
export interface MemberChange {
  /** They must already have an account: this deployment sends no invitation mail. */
  readonly email: string
  readonly role: MemberRole
}

const MEMBER_ROLES: readonly Member['role'][] = ['owner', 'manage', 'write', 'read']

/** Whether one entry of the members list has the shape the page reads; others are dropped. */
function isMember(value: unknown): value is Member {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.sub === 'string' &&
    typeof entry.email === 'string' &&
    (entry.displayName === undefined || typeof entry.displayName === 'string') &&
    MEMBER_ROLES.includes(entry.role as Member['role'])
  )
}

/**
 * A project somebody offers the signed-in user (#419, `GET /transfers`). It waits for an answer:
 * accepting makes them its owner, declining drops it.
 */
export interface TransferOffer {
  readonly projectId: string
  readonly projectName: string
  /** What the current owner keeps once it is accepted: read access, or nothing. */
  readonly retainAccess: 'read' | 'none'
  /** When the offer lapses, ISO-8601. */
  readonly expiresAt: string
}

/** Whether one entry of the offers list has the shape the page reads; others are dropped. */
function isTransferOffer(value: unknown): value is TransferOffer {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.projectId === 'string' &&
    typeof entry.projectName === 'string' &&
    (entry.retainAccess === 'read' || entry.retainAccess === 'none') &&
    typeof entry.expiresAt === 'string'
  )
}

/** What offering a project to a new owner sends (`POST /projects/{projectId}/transfer`). */
export interface OfferTransferRequest {
  /** Whom it is offered to: they accept by signing in with this address. */
  readonly toEmail: string
  /** `read` to keep read access once they accept; absent to leave entirely. */
  readonly retainAccess?: 'read'
}

/** Changing a project did not work, and nothing was changed. */
export class ProjectUpdateError extends Error {
  override readonly name = 'ProjectUpdateError'
  readonly reason: UpdateFailure

  constructor(reason: UpdateFailure) {
    super(`A project could not be changed: ${reason}.`)
    this.reason = reason
  }
}

/** How projects are reached. Injected so a view can be tested without a server. */
export interface ProjectsApi {
  list(): Promise<readonly Project[]>
  create(request: NewProject): Promise<Project>
  /** Changes a project's name, client, archived or read-only state; returns it as it now stands. */
  update(projectId: string, patch: ProjectPatch): Promise<Project>
  /**
   * Offers the project to a new owner (#399). Ownership moves only when they accept.
   * Optional, so a fake that never hands anything over needs no stub.
   */
  offerTransfer?(projectId: string, offer: OfferTransferRequest): Promise<void>
  /** Lists who is on the project, the owner included (#415). Optional, like `offerTransfer`. */
  listMembers?(projectId: string): Promise<readonly Member[]>
  /** Adds somebody to the project, or changes their role (#415). Optional, like `offerTransfer`. */
  setMember?(projectId: string, change: MemberChange): Promise<void>
  /** Lists the projects offered to the signed-in user (#419). Optional, like `offerTransfer`. */
  listTransfers?(): Promise<readonly TransferOffer[]>
  /** Accepts an offer: the project becomes the caller's (#419). Optional, like `offerTransfer`. */
  acceptTransfer?(projectId: string): Promise<void>
  /** Declines an offer (#419). Optional, like `offerTransfer`. */
  declineTransfer?(projectId: string): Promise<void>
}

/** What `createProject` needs besides the API. */
export interface CreateDependencies {
  readonly api: ProjectsApi
  /**
   * Whether the browser believes it has a network.
   *
   * Trusted only when it says **no**. `navigator.onLine` is false only when the browser is
   * certain there is no network at all, and true for a café network nobody has paid for — see
   * `connectivity.ts`. So a `false` here short-circuits, and a `true` means "worth trying",
   * not "this will work".
   */
  readonly online: () => boolean
}

/** The 403 reasons the contract pins, which a client branches on. */
const FORBIDDEN_REASONS: readonly UpdateFailure[] = [
  'plan-no-sync',
  'project-limit-reached',
  'not-a-manager',
  'not-the-owner',
  'plan-no-transfer',
  'member-limit-reached',
]

/**
 * Maps a refused response onto a reason.
 *
 * A 403 is read for its body's `reason`, because "upgrade", "make room" and "ask the owner" are
 * different next steps. A body that is missing, is not JSON or names a reason this client does
 * not know falls back to `not-entitled` rather than throwing: the status alone was the answer
 * before the reasons existed, and a newer server must not turn a refusal into a crash.
 */
async function reasonFor(response: Response): Promise<UpdateFailure> {
  const { status } = response
  if (status === 401) return 'not-signed-in'
  if (status === 403) {
    const body = (await response.json().catch(() => undefined)) as { reason?: unknown } | undefined
    return FORBIDDEN_REASONS.find((known) => known === body?.reason) ?? 'not-entitled'
  }
  if (status === 404) return 'not-found'
  if (status === 409) return 'conflict'
  if (status >= 400 && status < 500) return 'refused'
  return 'failed'
}

/**
 * Creating has no 404 of its own, so a stray one is a plain refusal there; the narrower type
 * keeps `not-found` out of what the page has to handle for creation.
 */
async function creationReasonFor(response: Response): Promise<CreateFailure> {
  const reason = await reasonFor(response)
  // `not-the-owner` answers only a patch's `readOnly`, `plan-no-transfer` only a transfer
  // offer, `member-limit-reached` only an invitation; on a create each is a reason this client
  // does not know there, read as the status.
  return reason === 'not-found' || reason === 'conflict'
    ? 'refused'
    : reason === 'not-the-owner' ||
        reason === 'plan-no-transfer' ||
        reason === 'member-limit-reached'
      ? 'not-entitled'
      : reason
}

/**
 * The API client.
 *
 * The access token goes in an `Authorization` header, which is what the contract declares and
 * what the API's `auth/bearer.ts` reads. There is no cookie that authenticates these routes:
 * the only one the API sets after sign-in is the handoff, which authorises a single
 * `POST /auth/token` and nothing else.
 */
export function projectsApi(
  baseUrl: string,
  token: () => string | undefined,
  fetchImpl: typeof fetch = fetch,
): ProjectsApi {
  const base = baseUrl.replace(/\/+$/, '')

  const headers = (): Record<string, string> => {
    const held = token()
    return {
      accept: 'application/json',
      ...(held === undefined ? {} : { authorization: `Bearer ${held}` }),
    }
  }

  return {
    async list(): Promise<readonly Project[]> {
      const response = await fetchImpl(`${base}/projects`, { headers: headers() })
      if (!response.ok) throw new ProjectCreationError(await creationReasonFor(response))
      const body: unknown = await response.json()
      // Not a list is a server fault, not an empty list: read as empty, it would prove every
      // copy here an orphan (`projects-model.ts`).
      if (!Array.isArray(body)) throw new ProjectCreationError('failed')
      return (body as Project[]).map(parsed)
    },

    async create(request: NewProject): Promise<Project> {
      const response = await fetchImpl(`${base}/projects`, {
        method: 'POST',
        headers: { ...headers(), 'content-type': 'application/json' },
        body: JSON.stringify(request),
      })
      if (!response.ok) throw new ProjectCreationError(await creationReasonFor(response))
      return parsed((await response.json()) as Project)
    },

    async update(projectId: string, patch: ProjectPatch): Promise<Project> {
      const response = await fetchImpl(`${base}/projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        headers: { ...headers(), 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!response.ok) throw new ProjectUpdateError(await reasonFor(response))
      return parsed((await response.json()) as Project)
    },
    async offerTransfer(projectId: string, offer: OfferTransferRequest): Promise<void> {
      const response = await fetchImpl(
        `${base}/projects/${encodeURIComponent(projectId)}/transfer`,
        {
          method: 'POST',
          headers: { ...headers(), 'content-type': 'application/json' },
          body: JSON.stringify(offer),
        },
      )
      if (!response.ok) throw new ProjectUpdateError(await reasonFor(response))
    },
    async listMembers(projectId: string): Promise<readonly Member[]> {
      const response = await fetchImpl(
        `${base}/projects/${encodeURIComponent(projectId)}/members`,
        { headers: headers() },
      )
      if (!response.ok) throw new ProjectUpdateError(await reasonFor(response))
      const body: unknown = await response.json().catch(() => undefined)
      if (!Array.isArray(body)) throw new ProjectUpdateError('failed')
      return body.filter(isMember)
    },
    async setMember(projectId: string, change: MemberChange): Promise<void> {
      const response = await fetchImpl(
        `${base}/projects/${encodeURIComponent(projectId)}/members`,
        {
          method: 'PUT',
          headers: { ...headers(), 'content-type': 'application/json' },
          body: JSON.stringify(change),
        },
      )
      if (!response.ok) throw new ProjectUpdateError(await reasonFor(response))
    },
    async listTransfers(): Promise<readonly TransferOffer[]> {
      const response = await fetchImpl(`${base}/transfers`, { headers: headers() })
      if (!response.ok) throw new ProjectUpdateError(await reasonFor(response))
      const body: unknown = await response.json().catch(() => undefined)
      if (!Array.isArray(body)) throw new ProjectUpdateError('failed')
      return body.filter(isTransferOffer)
    },
    async acceptTransfer(projectId: string): Promise<void> {
      const response = await fetchImpl(`${base}/transfers/${encodeURIComponent(projectId)}`, {
        method: 'POST',
        headers: headers(),
      })
      if (!response.ok) throw new ProjectUpdateError(await reasonFor(response))
    },
    async declineTransfer(projectId: string): Promise<void> {
      const response = await fetchImpl(`${base}/transfers/${encodeURIComponent(projectId)}`, {
        method: 'DELETE',
        headers: headers(),
      })
      if (!response.ok) throw new ProjectUpdateError(await reasonFor(response))
    },
  }
}

/**
 * Runs one optional API call once: offline sends nothing, an API without the call is `failed`,
 * and a failed `fetch` is `unreachable`. What the server refused keeps its reason.
 *
 * @param call the call, or `undefined` when the API does not have it
 * @throws {ProjectUpdateError} with a reason the interface can turn into a sentence
 */
async function attempt<T>(
  deps: CreateDependencies,
  call: ((api: ProjectsApi) => Promise<T>) | undefined,
): Promise<T> {
  if (!deps.online()) throw new ProjectUpdateError('offline')
  if (call === undefined) throw new ProjectUpdateError('failed')
  try {
    return await call(deps.api)
  } catch (error) {
    if (error instanceof ProjectUpdateError) throw error
    // A `TypeError` from `fetch`: see `createProject` on why this is not `offline`.
    throw new ProjectUpdateError('unreachable')
  }
}

/**
 * Offers a project to a new owner (#399), or says why it could not: the same one attempt and
 * the same reasons as {@link updateProject}, plus `plan-no-transfer` below Pro.
 *
 * @throws {ProjectUpdateError} with a reason the interface can turn into a sentence
 */
export function offerTransfer(
  deps: CreateDependencies,
  projectId: string,
  offer: OfferTransferRequest,
): Promise<void> {
  const send = deps.api.offerTransfer
  return attempt(deps, send && ((api) => send.call(api, projectId, offer)))
}

/**
 * Lists who is on a project (#415), the owner included, in one attempt like
 * {@link offerTransfer}.
 *
 * @throws {ProjectUpdateError} with a reason the interface can turn into a sentence
 */
export function listMembers(
  deps: CreateDependencies,
  projectId: string,
): Promise<readonly Member[]> {
  const list = deps.api.listMembers
  return attempt(deps, list && ((api) => list.call(api, projectId)))
}

/**
 * Invites somebody to a project, or changes their role (#415), in one attempt like
 * {@link offerTransfer}. Refused with `member-limit-reached` when the owner's plan has no room
 * for another person, and with `not-found` when no account uses the address (this deployment
 * sends no invitation mail) or the project is gone.
 *
 * @throws {ProjectUpdateError} with a reason the interface can turn into a sentence
 */
export function setMember(
  deps: CreateDependencies,
  projectId: string,
  change: MemberChange,
): Promise<void> {
  const set = deps.api.setMember
  return attempt(deps, set && ((api) => set.call(api, projectId, change)))
}

/**
 * Lists the projects offered to the signed-in user (#419), in one attempt like
 * {@link offerTransfer}.
 *
 * @throws {ProjectUpdateError} with a reason the interface can turn into a sentence
 */
export function listTransfers(deps: CreateDependencies): Promise<readonly TransferOffer[]> {
  const list = deps.api.listTransfers
  return attempt(deps, list && ((api) => list.call(api)))
}

/**
 * Accepts an offer (#419): the project becomes the caller's. Refused by the caller's own plan
 * with `plan-no-sync` or `project-limit-reached`, and the offer then stays open to accept later.
 *
 * @throws {ProjectUpdateError} with a reason the interface can turn into a sentence
 */
export function acceptTransfer(deps: CreateDependencies, projectId: string): Promise<void> {
  const accept = deps.api.acceptTransfer
  return attempt(deps, accept && ((api) => accept.call(api, projectId)))
}

/**
 * Declines an offer (#419). `not-found` when it was already answered, withdrawn or lapsed.
 *
 * @throws {ProjectUpdateError} with a reason the interface can turn into a sentence
 */
export function declineTransfer(deps: CreateDependencies, projectId: string): Promise<void> {
  const decline = deps.api.declineTransfer
  return attempt(deps, decline && ((api) => decline.call(api, projectId)))
}

/**
 * Creates a project, or says why it could not.
 *
 * **It never queues and never retries.** A retry is indistinguishable to the user from a
 * success that has not appeared yet, and a queue is worse: it is a project they believe exists.
 * One attempt, one answer.
 *
 * @throws {ProjectCreationError} with a reason the interface can turn into a sentence
 */
export async function createProject(
  deps: CreateDependencies,
  request: NewProject,
): Promise<Project> {
  // The one thing `navigator.onLine` can be trusted for. Nothing is sent, so there is nothing
  // in flight to wonder about afterwards.
  if (!deps.online()) throw new ProjectCreationError('offline')

  try {
    return await deps.api.create(request)
  } catch (error) {
    if (error instanceof ProjectCreationError) throw error
    // A `TypeError` from `fetch` — DNS, a dropped connection, a captive portal. The browser
    // thought there was a network and there was not, which is a different sentence from
    // "you are offline" because the user may well believe they are online, and be right about
    // the wifi and wrong about the internet.
    throw new ProjectCreationError('unreachable')
  }
}

/**
 * Changes a project's name, client or archived state, or says why it could not.
 *
 * The same discipline as {@link createProject}: one attempt, never queued, offline refused
 * before anything is sent. A rename waiting for the network would be a name the user sees on
 * one device and nobody else ever does.
 *
 * @throws {ProjectUpdateError} with a reason the interface can turn into a sentence
 */
export async function updateProject(
  deps: CreateDependencies,
  projectId: string,
  patch: ProjectPatch,
): Promise<Project> {
  // `refused`, because that is what the server would answer: the contract declares
  // `minProperties: 1`, so an empty patch is a 400. Known here, so not worth a round trip.
  if (Object.keys(patch).length === 0) throw new ProjectUpdateError('refused')
  if (!deps.online()) throw new ProjectUpdateError('offline')

  try {
    return await deps.api.update(projectId, patch)
  } catch (error) {
    if (error instanceof ProjectUpdateError) throw error
    // A `TypeError` from `fetch`: see `createProject` on why this is not `offline`.
    throw new ProjectUpdateError('unreachable')
  }
}
