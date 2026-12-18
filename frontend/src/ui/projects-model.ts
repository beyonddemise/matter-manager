/**
 * What the projects page shows, and what it lets each project do — decided once, here.
 *
 * **Pure: no DOM, no PouchDB, no network.** It joins what this device holds (the local index in
 * `mm-local`), what the server last said (`GET /projects`) and the cached plan into rows, and
 * answers for every row and every combination of plan, session and connection which actions
 * are allowed and, when not, why. The view renders those answers and the actions obey them;
 * neither re-derives a rule, so a rule changes in one place and is tested in one place.
 *
 * **Location is derived, never stored** (spec, "Location and status"):
 *
 * | In the local index | In the server list, not archived | Location |
 * | --- | --- | --- |
 * | yes | no | `local` |
 * | no | yes | `server` |
 * | yes | yes | `synced` |
 *
 * The server list comes in three states: **fresh** (this session's answer), **stale** (the
 * last one heard, cached in `mm-local`, while offline or after a failed request) and
 * **unheard** (`undefined`). A stale list is trusted for facts — counts, roles, archived — so an
 * offline Home account with five server projects cannot create a sixth; it is never trusted for acts:
 * everything that needs the server is refused (`offline`, or `stale` when online). An unheard
 * list is refused the same way: without this session's answer the page cannot see server-only
 * projects, archived state or roles.
 *
 * Readings the table leaves open are decided here:
 *
 * - **A copy of an archived project** (fresh or stale list) — a remnant — reads `local` and
 *   offers "delete local copy" and, to its owner, "put back on the server". The owner's copy stays
 *   editable: removing a project from the server takes it from the collaborators, not from the
 *   owner, whose edits wait on this device. Nothing replicates while it is archived (CouchDB
 *   refuses every write to it), and putting it back sends them. Anyone else's copy opens
 *   read-only: their access went with the archive. Promoting it would mint a second project from
 *   one that was deliberately put away, and renaming it would rename only this copy, since the
 *   name lives on the server, so both wait for putting it back. Putting it back
 *   unarchives that same project instead, which the service allows until it deletes it, 90 days
 *   after the archive; afterwards a fresh list no longer names it, and the copy is an orphan. It
 *   is not counted: the service does not count archived projects — so putting it back needs room
 *   under the limit, as creating does.
 * - **A copy a fresh list no longer names** — an orphan — splits by the role the index entry
 *   explicitly recorded, because the server no longer answers for the project (the
 *   owner-by-default reading of a role-less copy counts, but never detaches). The **recorded
 *   owner's** copy is the last place
 *   data the server deleted still exists, so the shell detaches it ({@link detachableOrphans},
 *   #290): the data moves into a new local-only database and the entry drops its id, making it an
 *   ordinary local project again — editable, renamable, promotable as a *new* server project.
 *   Until that runs it reads read-only here, delete-only, its delete carrying a stronger warning,
 *   since unpushed changes cannot leave — which is also all a **collaborator's** copy (access
 *   revoked, or the project deleted) ever offers. Only a fresh list proves deletion; a stale one
 *   may simply predate the project.
 * - **A promotion that stopped half way** — a local-only database (`project_local…`) whose
 *   entry already records the server's id, because `POST /projects` answered and the data has
 *   not yet reached the server-named copy — reads `local` and stays editable: the data is still
 *   only here. It matches its server project by id, so it is counted once and lists no second
 *   row. It offers promote again, to finish the job (no slot needed: the project exists), and
 *   delete; rename waits, since the name now lives on the server too. It is never an orphan:
 *   its data has never been anywhere else, whatever the list says. Once the server-named copy is
 *   listed too (only the source's destroy failed), the copy alone is the project and the source
 *   is not shown.
 * - **A copy with no server project to compare with** (stale list not naming it, or unheard)
 *   reads `synced`, its last known state, so removing it still demands the push only `synced`
 *   asks for. Its role is the one the index recorded, and **owner** when none was: counting a
 *   project that may be shared can refuse a create that would have fitted, while the opposite
 *   reading could create past the limit.
 * - **A project the read-only grace locked** (#211, #284; `readOnly` in the list, fresh or
 *   stale) keeps its location and is opened non-editable by everyone, since CouchDB refuses
 *   every write to it. It still counts: it is active, and the server counts it. Its owner may
 *   keep it active, or give up a writable project's slot for it while over the limit; both are
 *   the server's to allow ({@link RowActions.keepActive}). Once the grace archives it
 *   (`autoArchived`), a copy here is a remnant like any other, and with no copy the owner still
 *   sees it listed until an upgrade restores it or the server deletes it. Until then it can still
 *   be downloaded, exported or kept (#421). The server keeps an archived database readable to its
 *   participants and still recovers its key, so this is the owner's last way to their codes.
 *
 * - **A plan that does not sync** (Free, and an owner downgraded to it, #398) has every one of its
 *   server projects read-only, so its limit counts only the projects on this device. Each owned
 *   server project may still be downloaded — the copy opens read-only — exported, or **kept**:
 *   detached into an editable local project, which then counts like any other. Keeping past the
 *   limit is allowed, and said beforehand: everything stays usable, only creating is refused.
 *
 * **No tier literal** (ADR 0009): every plan question goes through `domain/plan.ts`.
 *
 * @module
 */

import { isLocalOnlyDatabase, type LocalProjectEntry } from '../data/index.js'
import {
  canOwnAnother,
  emptySlotCount,
  exceedsLimit,
  isLegacyLimit,
  LAYOUTS,
  limitFor,
  lockedSlotCount,
  PLAN_FEATURES,
  type Plan,
  planSyncs,
  plansAbove,
} from '../domain/plan.js'
import type { PendingChange } from './billing.js'
import type { Project } from './projects.js'
import type { SyncableProject } from './sync/manager.js'
import type { SyncState } from './sync/replication.js'

/**
 * A server project, as far as the page needs one: what `GET /projects` answers, less the owner,
 * which nothing here reads. Narrow on purpose, so the last list heard — cached in `mm-local`,
 * which keeps only these fields — is as good an input as a fresh one.
 */
export type ListedProject = Pick<
  Project,
  | 'projectId'
  | 'dbName'
  | 'name'
  | 'client'
  | 'role'
  | 'archived'
  | 'readOnly'
  | 'graceUntil'
  | 'autoArchived'
  | 'deleteAfter'
  | 'keepOnDowngrade'
>

/**
 * Where a project stands in the read-only grace after a downgrade (#211, #284), as the page
 * says it. Absent on a row for everything else, the owner's own archive included.
 *
 * - `read-only`: over the owner's plan limit; writes are refused until the owner upgrades or
 *   keeps it as one of the writable projects. `until` is when the grace ends and the server
 *   archives it, when the server said.
 * - `auto-archived`: the grace ended; the server deletes it at `deleteAfter`, when it said, and
 *   an upgrade brings it back.
 */
export type Lifecycle =
  | { readonly state: 'read-only'; readonly until?: number }
  | { readonly state: 'auto-archived'; readonly deleteAfter?: number }

/**
 * Whether there is a session, and if not, why.
 *
 * `expired` is a session whose refresh was refused (401). It allows exactly what `signed-out`
 * allows; it exists so the view can say "your session has ended" rather than "sign in".
 *
 * `checking` is the moment before the token exchange first answers (or while it cannot be
 * reached at all). It also allows only what `signed-out` allows, but its refusals read as waiting
 * (`stale`, `offline-server`) rather than "sign in": the reader may well be signed in.
 */
export type Session = 'signed-in' | 'signed-out' | 'expired' | 'checking'

/** Where a project lives, as the page labels it. */
export type Location = 'local' | 'server' | 'synced'

/** Why an action is not offered. The view turns each into a sentence. */
export type Refusal =
  /** The action means nothing for this row, e.g. promoting a project already on the server. */
  | 'not-applicable'
  /** It needs the server, and there is no session. */
  | 'signed-out'
  /** It needs the server, and there is no connection: "Needs a connection". */
  | 'offline'
  /**
   * It needs the server, and the server has not just confirmed the list: the page holds only the
   * last one heard, or none at all (the request failed with nothing cached). Without this
   * session's list the page cannot see server-only projects, archived state or roles, so it
   * would offer what the service then refuses. Offline reads `offline` instead.
   */
  | 'stale'
  /** The plan does not put projects on the server (lapsed or free owner). */
  | 'plan'
  /** The account owns more than its limit, so the server would refuse another active project. */
  | 'limit'
  /** The caller's role on a shared project does not allow it. */
  | 'role'
  /** The server has put the project away; only deleting the copy or putting it back is left. */
  | 'read-only'

/** Whether an action is allowed, and why not when it is not. */
export interface Permission<R extends string = Refusal> {
  readonly allowed: boolean
  /** Present exactly when `allowed` is false. */
  readonly reason?: R
  /**
   * Allowed, but the confirmation must say more. `unpushed-may-be-lost`: the copy's project is
   * gone from the server's list, or archived, so changes made here and never pushed go with it.
   * `over-limit`: keeping a project on this device (#398) puts the account over its limit, which
   * leaves everything usable but refuses creating.
   */
  readonly warn?: 'unpushed-may-be-lost' | 'over-limit'
}

/** Every action a row can offer. */
export interface RowActions {
  /** Make it the current project and go to its devices. */
  readonly open: Permission
  /** Change the name or client. */
  readonly rename: Permission
  /** Put a local-only project on the server. Already counted here, but refused over the limit. */
  readonly promote: Permission
  /**
   * Start keeping a local copy of a server-only project. On a plan that does not sync too (#398):
   * the copy opens read-only ({@link Row.editable}), since the server refuses its writes, but the
   * codes are on this device.
   */
  readonly download: Permission
  /** Drop the local copy of a synchronized project, after a push that leaves nothing behind. */
  readonly removeLocal: Permission
  /** Destroy a local database that has nowhere else to go. Confirmed by typing the name. */
  readonly deleteLocal: Permission
  /** Archive the project on the server. */
  readonly removeServer: Permission
  /** Unarchive the project a remnant is a copy of, so it is synchronized again. Owner only. */
  readonly restore: Permission
  /**
   * Save this device's copy as a zip of JSON documents. Any role, offline too: it reads only
   * what is here. A server-only row is downloaded first (#398), so it needs the server.
   */
  readonly export: Permission
  /**
   * Make a read-only project writable again (`PATCH readOnly: false`, #284): the owner choosing
   * it as one of the plan's writable projects. Owner only. Not refused for want of a slot here:
   * the server counts only its own projects, so it alone knows whether one is free, and its
   * `project-limit-reached` is explained on the page as a swap.
   */
  readonly keepActive: Permission
  /**
   * Give up a writable project's slot (`PATCH readOnly: true`), the first half of a swap. Owner
   * only, and only while one of the owner's projects is read-only: that is the server's own word
   * that the owner is over the limit, and within it the server refuses (409).
   */
  readonly makeReadOnly: Permission
  /**
   * Keep on this device (#398): download the project, then detach the copy into an editable
   * local project, the plan's own. For the owner of a server project on a plan that does not sync,
   * whose server projects are all read-only and on their way to deletion. The server project is
   * untouched. `warn: 'over-limit'` when the local projects already fill the limit.
   */
  readonly keep: Permission
  /**
   * Ahead of a scheduled change to a plan that syncs (#397, ADR 0025): choose this active server
   * project as one that stays writable on the day (`PATCH keepOnDowngrade: true`). Owner only.
   * Refused with `limit` once the choices fill the new plan's limit, when the server named it.
   * Not offered at all while the server does not report the field (an older backend).
   */
  readonly chooseWritable: Permission
  /** Withdraw that choice (`PATCH keepOnDowngrade: false`), which always frees a place. */
  readonly unchooseWritable: Permission
  /**
   * Hand the project over to a new owner (#399, `POST /projects/{id}/transfer`): the
   * installer's hand-over. Owner only, for an active project on the server. A plan without
   * transfers (`PLAN_FEATURES`) shows it refused with `plan`, so the reader sees the way to it.
   */
  readonly transfer: Permission
  /**
   * See who the project is shared with and invite somebody (#415, `GET`/`PUT
   * /projects/{id}/members`). The owner or a manager, for an active project on the server;
   * nobody else is offered it, not even locked. The
   * owner's plan limits how many people it may hold; the dialog shows that, not this.
   */
  readonly share: Permission
}

/** One project on the page. */
export interface Row {
  /** Stable across renders: the database name, which is unique per device and per server. */
  readonly key: string
  readonly name: string
  readonly client?: string
  readonly location: Location
  /** Absent while the project exists only on this device. */
  readonly projectId?: string
  readonly dbName: string
  /**
   * The caller's role: the server list's (fresh or stale), else the one the index recorded, else
   * owner. Absent only while the project exists only on this device.
   */
  readonly role?: Project['role']
  /**
   * The role the index entry itself recorded, when it recorded one. {@link role}'s
   * owner-by-default reading is deliberate for counting — it never over-creates — but anything
   * that *grants* on ownership, like detaching an orphan (#290), must tell "recorded owner"
   * from "nobody recorded anything", and asks this instead.
   */
  readonly recordedRole?: Project['role']
  /** Whether the server project has been archived. Its local copy, if any, is read-only. */
  readonly archived: boolean
  /** The live replication state, for projects that have a server side. */
  readonly syncState?: SyncState
  /** Whether opening it allows writes — what `useProjectDatabase(dbName, editable)` is given. */
  readonly editable: boolean
  /** Where it stands in the read-only grace after a downgrade, if it is in it (#211, #284). */
  readonly lifecycle?: Lifecycle
  /** Whether its owner chose to keep it writable when a scheduled downgrade takes effect (#397). */
  readonly keepOnDowngrade: boolean
  /**
   * Whether this is a kept copy still picking up members' changes from its server project
   * (#429, `LocalProjectEntry.keptFrom`): the page says so on the row, until the link ends.
   */
  readonly follows: boolean
  readonly actions: RowActions
}

/** Why a new project cannot be created. */
export type CreateRefusal =
  | 'signed-out'
  | 'limit'
  /** Online and signed in, but the server's list is unheard or stale, so a server create is blind. */
  | 'offline-server'
  /**
   * Signed in, but the account is not settled: its profile is not heard yet, so neither is its
   * plan (it reads as the default, and a Home account's project would be made local-only), or
   * its default project is being made, beside which a Create would make a second.
   */
  | 'account-pending'

/** Everything the page needs. */
export interface ProjectsModel {
  /** The caller's own projects, sorted by name. */
  readonly owned: readonly Row[]
  /** Projects others share with the caller, sorted by name. Never counted. */
  readonly shared: readonly Row[]
  /** The limit in force; `-1` is unlimited. */
  readonly limit: number
  /**
   * What the plan includes today, when the account keeps a higher {@link limit} from before the
   * matrix lowered it (a legacy plan, ADR 0020); `undefined` otherwise. `-1` is unlimited.
   */
  readonly legacyPlanLimit: number | undefined
  /** Owned projects wherever they live, each once; archived and shared ones excluded. */
  readonly ownedCount: number
  /** Whether a downgrade left more projects than the plan allows. */
  readonly overLimit: boolean
  /** How many of the caller's own projects are read-only for the grace (#211, #284). */
  readonly readOnlyCount: number
  /**
   * The earliest grace end among the caller's own read-only projects, in seconds since the epoch:
   * the date the page names. A swap takes the earliest running deadline, so it is the one that
   * matters. `undefined` when none is read-only or the server named no deadline.
   */
  readonly graceUntil: number | undefined
  readonly canCreate: Permission<CreateRefusal>
  /** Where a new project goes: the server when signed in, online and on a plan that syncs. */
  readonly createTarget: 'synced' | 'local'
  /** Which layout the plan sees. */
  readonly layout: (typeof LAYOUTS)[Plan]
  /**
   * The slot list's empty slots, where projects are created: one per project the limit still
   * has room for, one when unlimited, none over the limit. Only the slot layout shows them.
   */
  readonly emptySlots: number
  /**
   * Slots shown locked behind "Upgrade to unlock" (#388): what the next plan up would add, from
   * the published matrix. Only for a plan that does not sync, so Free sees what Home gives; zero
   * when the next plan's limit is unknown, because nothing is guessed (ADR 0020).
   */
  readonly lockedSlots: number
  /** A plan change scheduled for the end of the paid period (#397), and what it does here. */
  readonly pendingChange: PlanChangeAhead | undefined
}

/** A scheduled plan change, in the page's terms (#397, ADR 0025). */
export interface PlanChangeAhead {
  readonly plan: Plan
  /** When, in seconds since the epoch. */
  readonly at: number
  /** `at` is a UTC day, said as that day (see `PendingChange.utcDay`). */
  readonly utcDay?: true
  /** Whether the new plan syncs; if not, every server project becomes read-only. */
  readonly syncs: boolean
  /** How many projects the new plan includes, `-1` unlimited, when GET /plans `limits` says. */
  readonly limit?: number
  /** The caller's own active server projects: the ones the change can make read-only. */
  readonly owned: number
  /** How many of them the owner chose to keep writable (`keepOnDowngrade`). */
  readonly chosen: number
  /** How many become read-only on the day; unknown without {@link limit} on a plan that syncs. */
  readonly readOnlyAfter?: number
}

/** What the model is computed from. */
export interface ProjectsInput {
  /** The local index: every project database this device holds. */
  readonly local: readonly LocalProjectEntry[]
  /**
   * `GET /projects`, archived included — or, with {@link serverStale}, the last list heard (the
   * cached `cache:project:*` data). `undefined` when no list has ever been heard.
   */
  readonly server: readonly ListedProject[] | undefined
  /**
   * Whether `server` is a cached list rather than this session's answer. Its facts (counts, roles,
   * archived) still apply; actions that need the server are refused until a fresh one arrives.
   *
   * **Callers:** a list is fresh only if it was fetched in the current signed-in session, so pass
   * `true` (or no list) whenever the session is `signed-out` or `expired`. The model checks the
   * session before freshness, so a wrong `false` there cannot unlock anything, but it would claim
   * a list nobody is entitled to have just heard.
   */
  readonly serverStale?: boolean
  /** The cached plan; `free` on a device that never signed in. */
  readonly plan: Plan
  /**
   * Signed in with the account not settled: no profile heard yet (`ProjectFacts.accountPending`),
   * so {@link plan} is the default rather than the account's, or its default project (#389)
   * still being made. Nothing is created by hand until it is.
   */
  readonly accountPending?: boolean
  /** The server's `projectLimit`, when heard: the account's own limit (ADR 0020). */
  readonly reportedLimit?: number
  /** The server's `planProjectLimit`, when heard: what the plan includes today. */
  readonly reportedPlanLimit?: number
  /**
   * The profile's `memberLimit` (#415), when heard: people besides the owner each project the
   * account owns may hold; `-1` is unlimited. Says nothing about a project somebody else owns,
   * whose limit is its owner's.
   */
  readonly memberLimit?: number
  /** A plan change scheduled for the end of the paid period (#397), from the cached profile. */
  readonly pendingChange?: PendingChange
  /**
   * The subscription's last payment failed and Stripe is retrying (`past_due`, #429). The plan
   * still holds, but if the payment never goes through the plan ends at once, with no
   * {@link pendingChange} to announce it: the page warns instead.
   */
  readonly paymentDue?: true
  /**
   * The account's plan is an operator's grant (#432): complimentary, or its end scheduled. It is
   * changed by the operator, not bought — Checkout answers 409 — so the page offers no upgrade
   * anywhere: not in the Share dialog at the member limit, not on locked slots.
   */
  readonly complimentary?: true
  /**
   * Each plan's project limit as GET /plans `limits` publishes it (ADR 0020, backend #109), for
   * the plans it states; `-1` is unlimited. Read for the locked slots (#388) and for the counts
   * of a {@link pendingChange} (#397): never an entitlement, never the matrix's display copy.
   */
  readonly planLimits?: Readonly<Partial<Record<Plan, number>>>
  readonly session: Session
  readonly online: boolean
  /** `SyncManager.stateOf`. */
  readonly syncStates: (projectId: string) => SyncState | undefined
}

/**
 * What a row is, before the page's vocabulary is applied. Both `remnant` (a copy whose server
 * project is archived) and `orphan` (a copy a fresh server list no longer names) are shown as
 * `local`, but neither is a local-only project. `promoting` (a local-only database whose
 * promotion stopped half way) is shown as `local` too, and its data is local-only.
 * `grace-archived` is an owned server project the read-only grace archived (#211, #284) with no
 * copy here: shown as `server`, listed so that the owner's project does not vanish from the page
 * unexplained before the server deletes it. It cannot be opened or changed, but it can be
 * downloaded, exported or kept, which reads it (#421).
 */
type Kind =
  'local-only' | 'promoting' | 'remnant' | 'orphan' | 'synced' | 'server' | 'grace-archived'

const LOCATIONS: Readonly<Record<Kind, Location>> = {
  'local-only': 'local',
  promoting: 'local',
  remnant: 'local',
  orphan: 'local',
  synced: 'synced',
  server: 'server',
  'grace-archived': 'server',
}

/** A listed project's place in the read-only grace, if it has one; see {@link Lifecycle}. */
function lifecycleOf(project: ListedProject | undefined): Lifecycle | undefined {
  if (project === undefined) return undefined
  if (project.archived) {
    if (project.autoArchived !== true) return undefined
    return project.deleteAfter === undefined
      ? { state: 'auto-archived' }
      : { state: 'auto-archived', deleteAfter: project.deleteAfter }
  }
  if (project.readOnly !== true) return undefined
  return project.graceUntil === undefined
    ? { state: 'read-only' }
    : { state: 'read-only', until: project.graceUntil }
}

const ALLOWED: Permission<never> = Object.freeze({ allowed: true })

/**
 * The first failed check's reason, or allowed.
 *
 * Checks are listed in the order a user can do something about them — applicability, then
 * session, then connection, then plan, then role — so the reason shown is the one to fix first.
 */
function gate<R extends string>(...checks: readonly (readonly [boolean, R])[]): Permission<R> {
  const failed = checks.find(([passes]) => !passes)
  return failed === undefined ? ALLOWED : { allowed: false, reason: failed[1] }
}

/** One project before the page's vocabulary is applied: where it came from and what it is. */
interface Source {
  readonly entry?: LocalProjectEntry
  readonly project?: ListedProject
  readonly kind: Kind
  /** The caller's role: the server list's, else the index's, else owner; absent if local-only. */
  readonly role?: Project['role']
}

/** Builds the page's model. See the module comment for the rules and the judgment calls. */
export function projectsModel(input: ProjectsInput): ProjectsModel {
  const { plan, online } = input
  const signedIn = input.session === 'signed-in'
  const syncs = planSyncs(plan)
  const stale = input.server !== undefined && input.serverStale === true
  const fresh = input.server !== undefined && !stale

  const sources = join(input.local, input.server, fresh)
  const mine = (source: Source): boolean => source.role === undefined || source.role === 'owner'
  // Remnants and orphans are listed but not counted: the service does not count what it has put
  // away, and what it no longer lists it does not count at all. On a plan that does not sync the
  // limit is about this device's projects alone (#398): the server's are read-only there, every
  // one of them, so they hold no slot that a local project could be refused for.
  const counted: readonly Kind[] = syncs
    ? ['synced', 'server', 'local-only', 'promoting']
    : ['local-only', 'promoting']
  const ownedCount = sources.filter(
    (source) => mine(source) && counted.includes(source.kind),
  ).length
  const limit = limitFor(input.reportedLimit)
  const overLimit = exceedsLimit(ownedCount, limit)
  const legacyPlanLimit = isLegacyLimit(limit, input.reportedPlanLimit)
    ? input.reportedPlanLimit
    : undefined
  // The caller's own read-only projects: the server's word that the owner is over the limit,
  // which "make read-only" needs (the server refuses it within the limit).
  const lockedOwn = sources.filter(
    (source) =>
      mine(source) &&
      source.kind !== 'promoting' &&
      lifecycleOf(source.project)?.state === 'read-only',
  )
  const deadlines = lockedOwn.flatMap((source) =>
    source.project?.graceUntil === undefined ? [] : [source.project.graceUntil],
  )

  // Before a change to a plan that does not sync (#397), keeping one on this device is offered
  // already: the owner can do it while the server project is still theirs to write.
  const keepsLocally =
    !syncs || (input.pendingChange !== undefined && !planSyncs(input.pendingChange.plan))
  // Ahead of a change to a plan that syncs, the owner chooses which projects stay writable.
  const choosing = input.pendingChange !== undefined && planSyncs(input.pendingChange.plan)
  const newLimit =
    input.pendingChange === undefined ? undefined : input.planLimits?.[input.pendingChange.plan]
  // The owner's active projects on the server, each once: by the listed project, not the row's
  // location, so a half-done promotion (a `local` row already matched to its server project)
  // counts, and an orphan (not listed) or a remnant (archived) does not.
  const activeOnServer = sources.flatMap((source) =>
    mine(source) && source.project !== undefined && !source.project.archived
      ? [source.project]
      : [],
  )
  const chosenCount = activeOnServer.filter((project) => project.keepOnDowngrade === true).length

  // Every action that needs the server asks these, in this order. Only a fresh list lets one
  // through: a stale one (offline, or the request failed) is good enough to count against, never
  // to act on, and an unheard one is not even that.
  // While the session is still being checked, "sign in" may be wrong; "waiting" is not.
  const noSession = input.session === 'checking' ? 'stale' : 'signed-out'
  const needsServer = [
    [signedIn, noSession],
    [online, 'offline'],
    [fresh, 'stale'],
  ] as const

  /** Keeping adds a local project: said beforehand when that goes past the limit. */
  const keep = (permission: Permission): Permission =>
    permission.allowed && !canOwnAnother(ownedCount, input.reportedLimit)
      ? { allowed: true, warn: 'over-limit' }
      : permission

  function row({ entry, project, kind, role }: Source): Row {
    const owner = role === undefined || role === 'owner'
    const projectId = project?.projectId ?? entry?.projectId
    // `join` gives every source an entry, a project, or both.
    const dbName = entry?.dbName ?? (project as ListedProject).dbName
    const client = project === undefined ? entry?.client : project.client
    const syncState = projectId === undefined ? undefined : input.syncStates(projectId)
    const manages = owner || role === 'manage'
    const removable =
      kind === 'local-only' || kind === 'promoting' || kind === 'remnant' || kind === 'orphan'
    // A half-done promotion's data is still only here, so the server's lock does not reach it.
    const lifecycle = kind === 'promoting' ? undefined : lifecycleOf(project)
    const readOnly = lifecycle?.state === 'read-only'
    const onServer = kind === 'server' || kind === 'synced'
    // Nothing on this device, and nothing on the server that takes a write: see `Kind`.
    const inert = kind === 'grace-archived'
    // What a read of the server's copy can still do: a live project's, or a grace-archived one's
    // until the server deletes it (#421).
    const readable = kind === 'server' || inert
    const archived = project?.archived ?? false
    const chosen = project?.keepOnDowngrade === true
    // Only a backend that reports the choice can save it (backend PR #111): an older one omits
    // the field, and the page then offers nothing it would refuse or ignore.
    const choosable = choosing && project?.keepOnDowngrade !== undefined
    // Listed and active on the server, whatever the row's location: a half-done promotion's
    // matched project counts among the chosen (`activeOnServer`), so its choice must be
    // changeable too. Only the choice reads this; the other actions keep `onServer`.
    const listedActive = project !== undefined && !project.archived

    return {
      key: dbName,
      name: project?.name ?? (entry as LocalProjectEntry).name,
      ...(client === undefined ? {} : { client }),
      location: LOCATIONS[kind],
      ...(projectId === undefined ? {} : { projectId }),
      dbName,
      ...(role === undefined ? {} : { role }),
      ...(entry?.role === undefined ? {} : { recordedRole: entry.role }),
      archived,
      ...(syncState === undefined ? {} : { syncState }),
      editable: !readOnly && editable(kind, role, owner, syncs),
      ...(lifecycle === undefined ? {} : { lifecycle }),
      keepOnDowngrade: chosen,
      // Only a stamped copy is followed (`keptCopySteps`): an unstamped one would promise
      // changes that never come.
      follows:
        kind === 'local-only' && entry?.keptFrom !== undefined && entry.account !== undefined,
      actions: {
        // A server-only row has nothing on this device, so it cannot be opened without the server.
        open: inert
          ? gate<Refusal>([false, 'not-applicable'])
          : kind === 'server'
            ? gate<Refusal>(...needsServer)
            : ALLOWED,
        rename:
          kind === 'local-only'
            ? ALLOWED
            : kind === 'promoting' || inert
              ? gate<Refusal>([false, 'not-applicable'])
              : kind === 'remnant' && owner
                ? gate<Refusal>([false, 'not-applicable'])
                : kind === 'remnant' || kind === 'orphan'
                  ? gate<Refusal>([false, 'read-only'])
                  : gate<Refusal>(...needsServer, [manages, 'role']),
        // Slot-neutral on this page, but `POST /projects` counts the server's active projects
        // only, so over the limit the server refuses what the page would offer. Finishing a
        // half-done promotion creates nothing, so the limit does not apply to it.
        promote: gate<Refusal>(
          [kind === 'local-only' || kind === 'promoting', 'not-applicable'],
          ...needsServer,
          [syncs, 'plan'],
          [kind === 'promoting' || !overLimit, 'limit'],
        ),
        // Any plan (#398): on one that does not sync the copy opens read-only, and that is the
        // point — the codes are then on this device, whatever happens to the server project.
        download: gate<Refusal>([readable, 'not-applicable'], ...needsServer),
        // Online only: the push that proves nothing is pending needs the server (`pushNow`).
        removeLocal: gate<Refusal>([kind === 'synced', 'not-applicable'], ...needsServer),
        // A remnant warns too: archiving pushes first, but only as best it can, and once the
        // server refuses writes whatever did not get through can only be lost.
        deleteLocal:
          kind === 'orphan' || kind === 'remnant'
            ? { allowed: true, warn: 'unpushed-may-be-lost' }
            : gate<Refusal>([removable, 'not-applicable']),
        removeServer: gate<Refusal>(
          [kind === 'server' || kind === 'synced', 'not-applicable'],
          ...needsServer,
          [owner, 'role'],
        ),
        // Why owner only, though the service lets a manager unarchive too: putting a project
        // back spends a slot of the owner's plan, which is the owner's decision, and the plan
        // and count the page holds are the caller's own — a manager's would answer for the
        // wrong account. Why `not-applicable` rather than `role` for anyone else: a share's
        // remnant offers nothing to ask for. Room is asked as for creating: a remnant is not
        // counted, and putting it back makes it count.
        restore: gate<Refusal>(
          [kind === 'remnant' && owner, 'not-applicable'],
          ...needsServer,
          [syncs, 'plan'],
          [canOwnAnother(ownedCount, input.reportedLimit), 'limit'],
        ),
        // A server-only row is downloaded first (#398, #421), which needs the server.
        export: readable ? gate<Refusal>(...needsServer) : ALLOWED,
        // Owner only, though the service answers a manager too (403 `not-the-owner`): which
        // projects keep the plan's writable slots is the owner's to decide. `not-applicable`
        // rather than `role`, as for putting a project back: a manager has nothing to ask for.
        keepActive: gate<Refusal>(
          [onServer && readOnly && owner, 'not-applicable'],
          ...needsServer,
          [syncs, 'plan'],
        ),
        makeReadOnly: gate<Refusal>(
          [onServer && !readOnly && owner && lockedOwn.length > 0, 'not-applicable'],
          ...needsServer,
        ),
        keep: keep(
          gate<Refusal>(
            [(onServer || inert) && owner && keepsLocally, 'not-applicable'],
            ...needsServer,
          ),
        ),
        chooseWritable: gate<Refusal>(
          [choosable && listedActive && owner && !chosen, 'not-applicable'],
          ...needsServer,
          [newLimit === undefined || canOwnAnother(chosenCount, newLimit), 'limit'],
        ),
        unchooseWritable: gate<Refusal>(
          [choosable && listedActive && owner && chosen, 'not-applicable'],
          ...needsServer,
        ),
        transfer: gate<Refusal>(
          [onServer && owner && !archived, 'not-applicable'],
          ...needsServer,
          [PLAN_FEATURES[plan].transfer, 'plan'],
        ),
        // Not shown to a reader or writer at all: they have nothing to ask for, and a locked
        // item on every shared project would only be noise.
        share: gate<Refusal>([onServer && !archived && manages, 'not-applicable'], ...needsServer),
      },
    }
  }

  const byName = (a: Row, b: Row): number =>
    a.name.localeCompare(b.name) || a.key.localeCompare(b.key)
  const owned = sources.filter(mine).map(row).sort(byName)
  const shared = sources
    .filter((source) => !mine(source))
    .map(row)
    .sort(byName)
  const createTarget = signedIn && online && syncs ? 'synced' : 'local'
  const emptySlots = overLimit ? 0 : emptySlotCount(ownedCount, limit)

  return {
    owned,
    shared,
    limit,
    legacyPlanLimit,
    ownedCount,
    overLimit,
    readOnlyCount: lockedOwn.length,
    graceUntil: deadlines.length === 0 ? undefined : Math.min(...deadlines),
    canCreate: gate<CreateRefusal>(
      [signedIn, input.session === 'checking' ? 'offline-server' : 'signed-out'],
      // The plan decides the kind (local or synchronized), so it must be the account's; and
      // beside its default in the making, a Create would be a second project.
      [input.accountPending !== true, 'account-pending'],
      [canOwnAnother(ownedCount, input.reportedLimit), 'limit'],
      // A server create needs the server to have just answered: an unheard or stale list cannot
      // vouch for the count the service will check.
      [createTarget === 'local' || fresh, 'offline-server'],
    ),
    createTarget,
    layout: LAYOUTS[plan],
    emptySlots,
    lockedSlots: lockedSlotsFor(plan, input.planLimits, ownedCount + emptySlots),
    pendingChange: changeAhead(input.pendingChange, newLimit, activeOnServer),
  }
}

/**
 * What a scheduled plan change does to the caller's own active server projects (#397). The
 * owner's choices decide *which* become read-only, never how many: that is the new limit's.
 *
 * @param onServer the owner's active server projects, each once (see `activeOnServer`)
 */
function changeAhead(
  change: PendingChange | undefined,
  limit: number | undefined,
  onServer: readonly ListedProject[],
): PlanChangeAhead | undefined {
  if (change === undefined) return undefined
  const syncs = planSyncs(change.plan)
  const readOnlyAfter = !syncs
    ? onServer.length
    : limit === undefined
      ? undefined
      : limit < 0
        ? 0
        : Math.max(0, onServer.length - limit)
  return {
    plan: change.plan,
    at: change.at,
    ...(change.utcDay === true ? { utcDay: true as const } : {}),
    syncs,
    ...(limit === undefined ? {} : { limit }),
    owned: onServer.length,
    chosen: onServer.filter((project) => project.keepOnDowngrade === true).length,
    ...(readOnlyAfter === undefined ? {} : { readOnlyAfter }),
  }
}

/**
 * The locked slots for `plan`: the next plan up's limit beyond the `shown` slots, for a plan
 * that does not sync. The next plan is found by order (`plansAbove`), never by name (ADR 0009).
 */
function lockedSlotsFor(
  plan: Plan,
  planLimits: ProjectsInput['planLimits'],
  shown: number,
): number {
  const next = plansAbove(plan)[0]
  if (planSyncs(plan) || next === undefined) return 0
  const upgradeLimit = planLimits?.[next]
  return upgradeLimit === undefined ? 0 : lockedSlotCount(shown, upgradeLimit)
}

/**
 * The projects replication should cover: every row the page shows as synchronized, which is
 * every copy on this device of a server project that is not archived and that a fresh list
 * still names (or that no fresh list has contradicted yet).
 *
 * **Never every server project.** One with no copy here is not downloaded, and handing it to
 * replication would download it — including a copy the reader has just removed. Archived
 * projects, orphans and half-done promotions read `local` and are left out by the same rule.
 */
export function synchronizedProjects(model: ProjectsModel): SyncableProject[] {
  return [...model.owned, ...model.shared].flatMap((row) =>
    row.location === 'synced' && row.projectId !== undefined
      ? [{ projectId: row.projectId, dbName: row.dbName }]
      : [],
  )
}

/**
 * The owner's copies a fresh list proved orphans: what the shell detaches into plain local
 * projects (#290), each by copying its data into a new local-only database and dropping the
 * entry's id, so every existing local-only path (edit, rename, promote, delete) applies to it
 * unchanged.
 *
 * Derived from the rows, like {@link synchronizedProjects}: a copy of a server project
 * (server-named database, an id) shown as `local` and not archived is an orphan and nothing
 * else — a remnant's project is archived, a half-done promotion's database is local-only, and
 * with a stale or unheard list the same copy reads `synced` — so **only a fresh list** ever
 * names one here, which is the issue's gate: a stale list may simply predate the project.
 * Owner only, and only an owner the index entry *recorded* (`recordedRole`, since the server no
 * longer lists the project): a collaborator's orphan is not theirs to keep, and a copy that
 * recorded no role is the owner's only for counting — that safe default must not hand out
 * editability, so such a copy stays a plain orphan, read-only and delete-only.
 */
export function detachableOrphans(model: ProjectsModel): readonly Row[] {
  return model.owned.filter(
    (row) =>
      row.location === 'local' &&
      row.projectId !== undefined &&
      !isLocalOnlyDatabase(row.dbName) &&
      !row.archived &&
      row.recordedRole === 'owner',
  )
}

/**
 * What one kept copy (#429) does with a fresh server list:
 *
 * - `pull`: the server project still takes members' edits; bring them in.
 * - `final`: it no longer does (read-only, archived, or no longer the caller's to own); pull one
 *   last time, and end the link only once that pull wrote everything (`failed === 0`), so a
 *   failure is tried again on the next list rather than leaving edits behind.
 * - `unlink`: the list no longer names it; there is nothing left to read.
 */
export interface KeptCopyStep {
  readonly dbName: string
  readonly step: 'pull' | 'final' | 'unlink'
}

/**
 * The kept copies a fresh server list has a verdict on, and what each does (see
 * {@link KeptCopyStep}).
 *
 * **Only a fresh list may be passed** — the caller's gate, like {@link detachableOrphans}'s: a
 * stale one may predate the project, or still name one archived since, and an `unlink` on that
 * evidence would stop the copy short of edits it should have had. Only the signed-in account's
 * copies: another account's link reads a server project this session may not see.
 *
 * @param entries the local index
 * @param fresh this session's `GET /projects`
 * @param account the signed-in account's `sub`
 */
export function keptCopySteps(
  entries: readonly LocalProjectEntry[],
  fresh: readonly ListedProject[],
  account: string,
): readonly KeptCopyStep[] {
  return entries.flatMap((entry): KeptCopyStep[] => {
    const { keptFrom } = entry
    if (keptFrom === undefined || entry.account !== account) return []
    const project = fresh.find(
      (candidate) =>
        candidate.projectId === keptFrom.projectId || candidate.dbName === keptFrom.dbName,
    )
    if (project === undefined) return [{ dbName: entry.dbName, step: 'unlink' }]
    const closed = project.readOnly === true || project.archived || project.role !== 'owner'
    return [{ dbName: entry.dbName, step: closed ? 'final' : 'pull' }]
  })
}

/**
 * Joins the local index with the server list (fresh, stale or unheard) into sources.
 *
 * A local entry matches its server project by database name or project id. Server projects
 * nothing local matches become `server` rows, unless archived: an archived project with no copy
 * has nothing to open and nothing to remove, so it is not on the page — except an owned one the
 * read-only grace archived (`grace-archived`, #211), which nobody chose to put away.
 */
function join(
  local: readonly LocalProjectEntry[],
  server: readonly ListedProject[] | undefined,
  fresh: boolean,
): Source[] {
  const matched = new Set<ListedProject>()
  const sources: Source[] = finished(local).map((entry) => {
    const project = server?.find(
      (candidate) =>
        candidate.dbName === entry.dbName ||
        (entry.projectId !== undefined && candidate.projectId === entry.projectId),
    )
    if (project !== undefined) matched.add(project)
    const role =
      project?.role ??
      (entry.projectId === undefined || isLocalOnlyDatabase(entry.dbName)
        ? undefined
        : (entry.role ?? 'owner'))
    return {
      entry,
      ...(project === undefined ? {} : { project }),
      kind: kindOf(entry, project, fresh),
      ...(role === undefined ? {} : { role }),
    }
  })
  for (const project of server ?? []) {
    if (matched.has(project)) continue
    if (!project.archived) sources.push({ project, kind: 'server', role: project.role })
    // Except one the grace archived, which is the owner's and was archived by nobody: listed,
    // so the page can say when it is deleted and that an upgrade brings it back.
    else if (project.autoArchived === true && project.role === 'owner') {
      sources.push({ project, kind: 'grace-archived', role: project.role })
    }
  }
  return sources
}

/**
 * The local index without the sources of promotions that finished but for their destroy.
 *
 * A promotion lists the server-named copy, then destroys the source; a destroy that fails leaves
 * both entries carrying the same id. The data is on the server and in the copy, so only the copy
 * is a project here: listing the source too would show the project twice and count it twice.
 * The copy is told apart by its name — a server-named database is never local-only, which is
 * what the server's `dbName` always is — so this holds with or without a server list.
 */
function finished(local: readonly LocalProjectEntry[]): readonly LocalProjectEntry[] {
  const copied = new Set(
    local.flatMap((entry) =>
      entry.projectId !== undefined && !isLocalOnlyDatabase(entry.dbName) ? [entry.projectId] : [],
    ),
  )
  return local.filter(
    (entry) =>
      entry.projectId === undefined ||
      !isLocalOnlyDatabase(entry.dbName) ||
      !copied.has(entry.projectId),
  )
}

/**
 * Which kind a local entry is.
 *
 * Only a **fresh** list proves a copy an orphan: a stale one may predate the project, and
 * deleting on that evidence would destroy data the server would still have taken.
 */
function kindOf(
  entry: LocalProjectEntry,
  project: ListedProject | undefined,
  fresh: boolean,
): Kind {
  // Before the server project: whatever the server says, this data has not left the device.
  if (entry.projectId !== undefined && isLocalOnlyDatabase(entry.dbName)) return 'promoting'
  if (project !== undefined) return project.archived ? 'remnant' : 'synced'
  if (entry.projectId === undefined) return 'local-only'
  return fresh ? 'orphan' : 'synced'
}

/**
 * Whether the project may be written to when opened.
 *
 * Local-only projects always, half-promoted ones included: nothing outside this device judges
 * their data yet. The owner's remnant too: its edits wait on this device until it is put back
 * on the server. Anyone else's remnant, and an orphan, never: their writes have nowhere to go —
 * an owner's orphan is not edited in place but detached ({@link detachableOrphans}), after which
 * it is a local-only project. Otherwise the validator's rule is
 * predicted — readers never write, an owner only on a plan that syncs (the lapsed owner), and a
 * writer or manager always, since the owner's plan, not theirs, is what the project rests on.
 * A project the grace made read-only is never editable, for anyone; the row asks that before
 * this (#211, #284), and a grace-archived one has nothing here to edit.
 */
function editable(kind: Kind, role: Project['role'] | undefined, owner: boolean, syncs: boolean) {
  if (kind === 'local-only' || kind === 'promoting') return true
  if (kind === 'remnant') return owner
  if (kind === 'orphan' || kind === 'grace-archived' || role === 'read') return false
  return owner ? syncs : true
}
