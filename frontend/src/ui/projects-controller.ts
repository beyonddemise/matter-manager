/**
 * The shell's projects: what the projects page is computed from, which project is open, and what
 * replicates — kept apart from the shell, which only renders it and says when the session changes.
 *
 * It reads the local index, the server list (this session's, or the last one heard, C-R5) and the
 * cached plan into {@link ProjectsController.facts}; builds the page's `ProjectsInput` from them;
 * and after every read **applies** them: the current project is resolved and opened, and
 * replication is handed the copies on this device. Replication itself — the manager, its states
 * and the per-session guard — lives here too, because applying is what drives it.
 *
 * While a project action runs (`project-busy.ts`) the facts are still read but nothing is
 * applied: the action has switched the project and handed replication a list of its own, and an
 * apply in the middle would undo both. A read that began before an action and ends after it is
 * dropped whole, since it may hold the facts the action changed. When the last action finishes,
 * everything is read and applied again.
 *
 * @module
 */

import type { ReactiveController, ReactiveControllerHost } from 'lit'
import { isLocalOnlyDatabase } from '../data/index.js'
import { DEFAULT_PLAN, type Plan } from '../domain/plan.js'
import { isComplimentary, planChangeOf } from './account-state.js'
import { paymentDueOf } from './billing.js'
import { projectSync, projects, provisioningEscrowKey, pullServerChanges } from './composition.js'
import {
  PROJECT_CHANGED,
  PROJECT_DATA_CHANGED,
  readCurrentProjectId,
  resolveCurrentProject,
  writeCurrentProjectId,
} from './current-project.js'
import {
  currentProjectDatabaseName,
  projectReadable,
  useProjectDatabase,
} from './db/project-database.js'
import {
  defaultProjectGiven,
  defaultProjectName,
  defaultProjectTarget,
  rememberDefaultProject,
} from './default-project.js'
import {
  adoptLegacyCatalogue,
  claimUnstampedProjects,
  createLocalProject,
  detachServerCopy,
  type KeptCopyPull,
  type LocalProjectDependencies,
  localProjectDefaults,
  pullKeptChanges,
  unlinkKeptCopy,
} from './local-projects.js'
import { CreatedLocallyError, projectActions } from './project-actions.js'
import {
  beginProjectAction,
  onProjectActionsIdle,
  projectActionEpoch,
  projectActionRunning,
} from './project-busy.js'
import { fetchProjectList, type ProjectFacts, readProjectFacts } from './project-inputs.js'
import type { NewProject, Project } from './projects.js'
import {
  detachableOrphans,
  keptCopySteps,
  type ProjectsInput,
  projectsModel,
  type Row,
  synchronizedProjects,
} from './projects-model.js'
import type { SessionState } from './session.js'
import { type CurrentSync, syncStatusOf } from './shell-status.js'
import type { SyncManager } from './sync/manager.js'
import type { SyncState } from './sync/replication.js'

/** What the controller reads from the shell it serves. */
export interface ProjectsHost extends ReactiveControllerHost {
  /** What the browser believes about the session; `undefined` until the first answer. */
  readonly session: SessionState | undefined
  /** What the browser last said about the network. */
  readonly online: boolean
  /**
   * Whether startup has opened the application (ADR 0024). Until it has, the browser may be
   * about to sign in, so nothing is made for anybody: no empty catalogue adopted, no default
   * project. `undefined`, in a host without startup, counts as open.
   */
  readonly startupOpen?: boolean
  /**
   * Each plan's project limit as `GET /plans` serves it (backend #101), for the locked slots
   * (#388); `undefined` until the cache or the server has answered.
   */
  readonly planLimits?: Readonly<Partial<Record<Plan, number>>> | undefined
  /** `GET /projects`; injected by tests. */
  readonly listProjects?: () => Promise<readonly Project[]>
  /**
   * A kept copy's read-only pull from its server project (#429); injected by tests,
   * `pullServerChanges` otherwise.
   */
  readonly pullKept?: KeptCopyPull
  /** Builds the replication manager; injected by tests. */
  readonly makeSync?: (
    onState: (id: string, state: SyncState) => void,
    onIncoming: (id: string) => void,
  ) => SyncManager
  /** The local index and databases; injected by tests. */
  readonly projectStore?: LocalProjectDependencies
  /** How long signing out waits for each push; injected by tests, 30 s otherwise. */
  readonly signOutPushTimeoutMs?: number | undefined
  /** Where the default project (#389) is remembered as given; `localStorage` otherwise. */
  readonly defaultProjectStorage?: (() => Pick<Storage, 'getItem' | 'setItem'>) | undefined
  /**
   * Creates a synchronized project; the real project actions otherwise. Injected by tests, which
   * are handed the refresh the actions would call.
   */
  readonly createSynced?:
    | ((input: ProjectsInput, request: NewProject, refresh: () => Promise<void>) => Promise<void>)
    | undefined
}

/** What signing out found before destroying anything; see {@link ProjectsController.unpushedCopies}. */
export interface SignOutCheck {
  /** The copies that may hold changes the server lacks, in page order. */
  readonly names: readonly string[]
  /** Whether the index could not be read, so what would be destroyed is unknown. */
  readonly unreadable: boolean
}

/**
 * How long signing out waits for each copy's push. Shorter than an action's: the reader is
 * waiting on a dialog, and a push that has not finished by then is reported as not pushed, which
 * only asks them once more — it never destroys anything unasked.
 */
const SIGN_OUT_PUSH_TIMEOUT_MS = 30_000

/** What the page reads before the first read: a device holding nothing yet. */
const NO_FACTS: ProjectFacts = {
  local: [],
  server: undefined,
  serverStale: true,
  plan: DEFAULT_PLAN,
  accountPending: false,
}

/** See the module comment. */
export class ProjectsController implements ReactiveController {
  private readonly host: ProjectsHost

  /** The facts last read; `undefined` until the first read. */
  facts: ProjectFacts | undefined

  /** One replication per project while signed in; `undefined` otherwise. */
  sync: SyncManager | undefined

  /** Each project's last reported state, for the page's rows and the status bar. */
  private readonly states = new Map<string, SyncState>()

  /**
   * Projects the server has refused, shown as `denied` whatever they report next (ruling C-R12).
   *
   * Live sync keeps running after a refusal — pulls are still valid — so the next `active` or
   * `idle` would otherwise replace the refusal on the page while the server still refuses every
   * write: the display would lie. Only a successful push (the server took everything) or the
   * project leaving the replicated set clears it.
   */
  private readonly denied = new Set<string>()

  /** This session's `GET /projects`, if it answered. Dropped whenever the session ends. */
  private fresh: readonly Project[] | undefined

  /**
   * The project-action epoch when {@link fresh} was asked for. A list asked for before an action
   * cannot name what the action put on the server — a project just created, whose copy is now
   * indexed — so it proves no copy an orphan once an action has run since ({@link detachOrphans}).
   */
  private freshEpoch = -1

  /**
   * Copies whose detach failed under the current fresh list ({@link detachOrphans}). Skipped
   * until that list is replaced or dropped — a detach ends like any action, and the idle refresh
   * that follows re-reads the index, where a failed orphan still sits: retrying it there would
   * loop on every idle transition. Cleared beside every assignment of {@link fresh}.
   */
  private readonly detachFailed = new Set<string>()

  /**
   * The default project (#389) being made, if one is: a re-read does not start a second, and a
   * sign-out waits for it ({@link defaultProjectSettled}).
   */
  private makingDefault: Promise<void> | undefined

  /**
   * Whether the default project failed under the current fresh list. Not retried until the
   * next one, as {@link detachFailed}: a creation ends like any action, and a retry on the idle
   * refresh that follows would schedule the next, for ever, while the failure lasts.
   */
  private defaultFailed = false

  /**
   * The fresh list the kept copies last followed ({@link followKeptCopies}): each list is acted on
   * once, however many reads carry it — the idle refreshes, and the refresh an unlink asks for.
   */
  private keptFollowedFor: readonly Project[] | undefined

  /** Whether a {@link followKeptCopies} pass is running; a second never starts beside it. */
  private followingKept = false

  /**
   * The newest fresh list that arrived while a {@link followKeptCopies} pass ran, followed once
   * that pass ends: skipping it outright could miss the final pull of a project that has just
   * turned read-only, until some later list happened to come.
   */
  private keptWaiting:
    | { generation: number; fresh: readonly Project[]; freshAsked: number; account: string }
    | undefined

  /** The tail of the read queue. */
  private reading: Promise<void> = Promise.resolve()

  /**
   * Counts sessions, so work started under one cannot land under the next. The same guard
   * `theme.ts` uses for stylesheet loads and `device.ts` for saves: ending a session increments
   * it, so everything started before is answered by nobody.
   */
  private sessionGeneration = 0

  private stopListeningForIdle: (() => void) | undefined

  constructor(host: ProjectsHost) {
    this.host = host
    host.addController(this)
  }

  hostConnected(): void {
    window.addEventListener(PROJECT_CHANGED, this.onProjectChanged)
    // What an action skipped applying, applied once it is done — from a fresh read, because the
    // action has changed the index since the last one.
    this.stopListeningForIdle = onProjectActionsIdle(() => void this.refresh(false))
    // The index, the remembered list and the cached plan, and the first-run catalogue adopted:
    // none of it waits for the session, so the page is right offline from the first render.
    // A store that cannot open (IndexedDB unusable) leaves the page with no projects, like any
    // failed read; it must not surface as an unhandled rejection.
    void this.refresh(false).catch(() => undefined)
  }

  hostDisconnected(): void {
    window.removeEventListener(PROJECT_CHANGED, this.onProjectChanged)
    // A replication left running against a detached shell is a request nobody will read.
    this.end()
    this.stopListeningForIdle?.()
    this.stopListeningForIdle = undefined
  }

  /** Whether `generation` (from {@link generation}) is still the current session's. */
  isCurrent(generation: number): boolean {
    return generation === this.sessionGeneration
  }

  /** The current session's generation, for work that outlives a call. */
  get generation(): number {
    return this.sessionGeneration
  }

  /**
   * Starts this session's replication and fetches the list.
   *
   * The manager is built at once, before the list arrives: the projects page needs it to push
   * and hold while promoting and removing, and what it replicates comes from the index, which is
   * already here. A list that cannot be fetched is not reported: the remembered one stands in,
   * and "Sync pending" in the status bar is what replication resuming later looks like.
   */
  start(): void {
    const generation = this.sessionGeneration
    const manager = (this.host.makeSync ?? projectSync)(
      (projectId, state) => {
        if (generation !== this.sessionGeneration) return
        this.states.set(projectId, state)
        if (state === 'denied') this.denied.add(projectId)
        this.stateChanged()
      },
      (projectId) => {
        if (generation !== this.sessionGeneration) return
        if (projectId === this.openProjectId()) announceDataChanged()
      },
    )
    this.sync = {
      ...manager,
      // The one proof that a refusal is over: the server took everything this copy had.
      pushNow: async (projectId, options) => {
        await manager.pushNow(projectId, options)
        if (generation !== this.sessionGeneration || !this.denied.delete(projectId)) return
        this.stateChanged()
      },
    }
    void this.refresh(true)
  }

  /**
   * The server id of the open project, or `undefined` for one with no server copy.
   *
   * By database name, the one thing the open project is always known by, as
   * {@link recomputeCurrent} finds it.
   */
  private openProjectId(): string | undefined {
    if (this.facts === undefined) return undefined
    const dbName = currentProjectDatabaseName()
    const model = projectsModel(this.input())
    return [...model.owned, ...model.shared].find((row) => row.dbName === dbName)?.projectId
  }

  /**
   * The header's Refresh: the project list fetched again, the open project pulled once, and the
   * views told to re-read.
   *
   * Every step is best effort. Offline, or for a local-only project, there is nothing to fetch
   * or pull, and the re-read alone still shows what this device holds. A failed pull is not
   * reported here: the status bar already says when the project is not syncing, and a Refresh
   * that threw would leave the button spinning.
   */
  async refreshNow(): Promise<void> {
    await this.refresh(true).catch(() => undefined)
    const projectId = this.openProjectId()
    const sync = this.sync
    if (
      projectId !== undefined &&
      sync !== undefined &&
      this.host.online &&
      sync.running().includes(projectId)
    ) {
      await sync.pullNow(projectId).catch(() => undefined)
    }
    announceDataChanged()
  }

  /** What the page shows for one project: a refusal outranks whatever it reported since. */
  private shownState(projectId: string): SyncState | undefined {
    return this.denied.has(projectId) ? 'denied' : this.states.get(projectId)
  }

  /**
   * Asks for a render. Every state change asks: the page shows each row's state, and the status
   * bar the open project's.
   */
  private stateChanged(): void {
    this.recomputeCurrent()
    this.host.requestUpdate()
  }

  /** The open project's sync status, as last computed; see {@link currentSync}. */
  private current: CurrentSync | undefined

  /**
   * Where the open project's changes stand, for the status bar; `undefined` until the projects
   * have first been read.
   *
   * Cached rather than computed per render: it needs the page's whole model, and the shell
   * renders on every keystroke in a dialog. Recomputed when anything it reads changes — a read,
   * a replication state, the session ending, another project being opened.
   */
  currentSync(): CurrentSync | undefined {
    return this.current
  }

  /**
   * Found by database name, the one thing the open project is always known by. A database the
   * index does not list (the first-run catalogue before it is adopted) is local: nothing
   * replicates a database that is not listed.
   */
  private recomputeCurrent(): void {
    if (this.facts === undefined) {
      this.current = undefined
      return
    }
    const dbName = currentProjectDatabaseName()
    const model = projectsModel(this.input())
    const row = [...model.owned, ...model.shared].find((r) => r.dbName === dbName)
    this.current =
      row === undefined
        ? { status: 'local', name: '' }
        : { status: syncStatusOf(row, this.host.session === 'signed-in'), name: row.name }
  }

  /** Another project was opened: the status bar reports the open project. */
  private readonly onProjectChanged = (): void => {
    this.stateChanged()
  }

  /**
   * Ends this session's replication: stopped, its states and its list forgotten.
   *
   * The generation moves first, so a startup or a fetch still in flight cannot finish into the
   * session that has just ended. Callers re-read with {@link refresh} once the session has
   * changed.
   */
  end(): void {
    this.sessionGeneration += 1
    this.sync?.stopAll()
    this.sync = undefined
    this.states.clear()
    this.denied.clear()
    this.fresh = undefined
    this.detachFailed.clear()
    this.stateChanged()
  }

  /**
   * Pushes every synchronized copy once, for signing out, and names every copy that may hold
   * changes the server lacks (rulings C-R10, C-R16).
   *
   * Signing out destroys every copy of a server project on this device, so a change that never
   * left one goes with it. Two kinds are named:
   *
   * - **Synchronized copies** whose push failed, timed out, or could not be tried (offline, no
   *   replication). Each is pushed with `pushNow`, which resolves only when the server holds
   *   everything; all at once, every failure collected.
   * - **Copies of archived projects, and copies a fresh list no longer names.** They cannot be
   *   pushed — the server refuses every write to an archived project, and one no longer listed
   *   is not the caller's to write — yet may hold edits made before another device archived it
   *   or access was revoked. Named without trying.
   *
   * The index is **read afresh** rather than taken from the last applied facts: a copy indexed
   * since then (a download in another tab) would otherwise be destroyed unnamed. An index that
   * cannot be read is reported as `unreadable`: what would be destroyed is then unknown, which
   * must be asked about rather than assumed empty.
   */
  async unpushedCopies(): Promise<SignOutCheck> {
    let local: ProjectsInput['local']
    try {
      local = await this.store().cache().readLocalProjects()
    } catch {
      return { names: [], unreadable: true }
    }
    const model = projectsModel({ ...this.input(), local })
    const rows = [...model.owned, ...model.shared]
    const synced = rows.filter(
      (row): row is Row & { projectId: string } =>
        row.location === 'synced' && row.projectId !== undefined,
    )
    // Server-named copies the page shows as `local`: remnants and orphans. A half-done
    // promotion's source is local-only by name, and kept unless the reader asked.
    const unpushable = rows.filter(
      (row) =>
        row.location === 'local' && row.projectId !== undefined && !isLocalOnlyDatabase(row.dbName),
    )
    const { sync } = this
    let failed: readonly Row[] = synced
    if (synced.length > 0 && this.host.online && sync !== undefined) {
      const timeout = this.host.signOutPushTimeoutMs ?? SIGN_OUT_PUSH_TIMEOUT_MS
      const outcomes = await Promise.allSettled(
        synced.map((row) => sync.pushNow(row.projectId, { signal: AbortSignal.timeout(timeout) })),
      )
      failed = synced.filter((_, index) => outcomes[index]?.status !== 'fulfilled')
    }
    const named = new Set<Row>([...failed, ...unpushable])
    return { names: rows.filter((row) => named.has(row)).map((row) => row.name), unreadable: false }
  }

  /**
   * The projects page's input, from the facts last read and what the shell knows now.
   *
   * A list is fresh only within the signed-in session that fetched it, so any other session
   * marks it stale whatever the facts say. Before the session's first answer the page is told
   * `checking`, not `signed-out`: the reader may well be signed in, and "Sign in" would be wrong.
   */
  input(): ProjectsInput {
    const facts = this.facts ?? NO_FACTS
    // The account's scheduled change, a complimentary plan's end included (#432); the
    // subscription's own only from a backend that sends no account state.
    const change = planChangeOf(facts.accountState, facts.billing)
    // `offline-held` is the shell's "a token is stored, the server unreachable" (#215): for
    // this page it is the same unknown as before the first answer, so it reads as `checking`.
    const believed = this.host.session
    const session = believed === undefined || believed === 'offline-held' ? 'checking' : believed
    return {
      local: facts.local,
      server: facts.server,
      serverStale: facts.serverStale || session !== 'signed-in',
      plan: facts.plan,
      // The default in the making counts as unsettled too: see `ProjectsInput.accountPending`.
      ...(facts.accountPending || this.makingDefault !== undefined ? { accountPending: true } : {}),
      ...(facts.reportedLimit === undefined ? {} : { reportedLimit: facts.reportedLimit }),
      ...(facts.reportedPlanLimit === undefined
        ? {}
        : { reportedPlanLimit: facts.reportedPlanLimit }),
      ...(facts.memberLimit === undefined ? {} : { memberLimit: facts.memberLimit }),
      ...(change === undefined ? {} : { pendingChange: change }),
      ...(paymentDueOf(facts.billing) ? { paymentDue: true as const } : {}),
      ...(isComplimentary(facts.accountState) ? { complimentary: true as const } : {}),
      session,
      online: this.host.online,
      ...(this.host.planLimits === undefined ? {} : { planLimits: this.host.planLimits }),
      syncStates: (projectId) => this.shownState(projectId),
    }
  }

  /**
   * Reads the projects again and applies them.
   *
   * The fetch runs outside the queue and the read inside it. Reads are local and quick, so
   * queueing them keeps two refreshes from interleaving (the first-run adoption above all); a
   * fetch can take as long as the network likes, and queued it would hold up every later
   * refresh — the one after a sign-out included — behind a request nobody is waiting for.
   *
   * @param fetchList whether to ask the server for the list first (only signed in and online)
   */
  async refresh(fetchList: boolean): Promise<void> {
    const generation = this.sessionGeneration
    if (fetchList && this.host.session === 'signed-in' && this.host.online) {
      const asked = projectActionEpoch()
      const listed = await fetchProjectList(
        this.host.listProjects ?? (() => projects().list()),
        this.store().cache(),
      )
      // A list asked for by a session that has since ended belongs to nobody.
      if (generation !== this.sessionGeneration) return
      // A failed fetch drops the fresh list: the remembered one stands in, stale (C-R5).
      this.fresh = listed
      this.freshEpoch = asked
      // A new list — or none — is a new verdict on every orphan: failed detaches may try again.
      this.detachFailed.clear()
      // And on whether the account still needs its default project.
      this.defaultFailed = false
    }
    const read = this.reading.then(() => this.read())
    this.reading = read.catch(() => undefined)
    await read
  }

  /** One queued read: adopt on a first run, read the facts, apply them. */
  private async read(): Promise<void> {
    const generation = this.sessionGeneration
    // Captured before anything is read: an action that begins or ends while this read runs may
    // have changed what it read, and the idle refresh queued behind it brings the facts that
    // count.
    const epoch = projectActionEpoch()
    const store = this.store()
    // The stored token, not `host.session`: that is unknown until the refresher answers (and
    // through an offline start), and an early read must not filter by a stale profile. An
    // `expired` session keeps its token: still that person's device, still their view.
    // A check that fails is unknown, not signed out: see the adoption below.
    const checked = await store.signedIn().catch(() => undefined)
    const signedIn = checked === true
    // Ruling C-R7: a device that has never known a project adopts its catalogue, even empty, so
    // it has one project to open, under the default name (#389). Signed in, only one holding
    // data is adopted: an empty one is left for the account's default project, which waits for
    // the server list (`makeDefaultProject`). A no-op anywhere else. A failure leaves the page
    // offering to create a project instead, which loses nothing.
    // Before startup has decided, the browser may be about to sign in: the empty catalogue
    // waits too, and the shell reads again once startup opens.
    const open = this.host.startupOpen !== false
    // Only a confirmed signed-out browser adopts an empty one: unknown may be a signed-in Pro
    // account, which would get a project before its server list is known.
    await adoptLegacyCatalogue(defaultProjectName(), store, {
      adoptEmpty: checked === false && open,
    }).catch(() => undefined)
    // What was made while nobody was signed in becomes the first signed-in account's, so the
    // next account on this browser does not see it (#391). After adoption, which may just have
    // indexed the catalogue unstamped; before the facts, so this read already lists it as
    // claimed. A no-op until the profile says whose session this is. A failure leaves the
    // entries unstamped, and the next read tries again.
    if (signedIn) await claimUnstampedProjects(store).catch(() => undefined)
    const fresh = this.host.session === 'signed-in' ? this.fresh : undefined
    // Its epoch with it: a newer list landing while this reads must not vouch for this one.
    const freshAsked = this.freshEpoch
    // `checked`, not `signedIn`: a check that failed is unknown, and the facts read it as
    // pending, never as signed out (#391), so the stored choice is not overwritten.
    const facts = await readProjectFacts(store.cache(), fresh, checked)
    if (generation !== this.sessionGeneration) return
    // Read across an action: possibly from before it, so neither shown nor applied. Applying it
    // after the action let go would undo the action — resurrect a removed copy's replication,
    // reopen a database it left.
    if (epoch !== projectActionEpoch()) return
    this.facts = facts
    this.stateChanged()
    // Not awaited: making it re-reads through this queue, which this read is still holding.
    void this.makeDefaultProject(facts, fresh, signedIn, generation)
    // A fresh list may have just proved an owner's copy an orphan; detaching it changes the
    // index, so these facts are then already out of date and the idle refresh applies their
    // successor instead.
    if (await this.detachOrphans(generation, freshAsked)) return
    // Not awaited: pulls take as long as the network does, and the page needs nothing from them.
    void this.followKeptCopies(generation, fresh, freshAsked, facts.account)
    this.apply()
  }

  /**
   * Brings members' changes into the copies Free-bound owners kept while their server projects
   * were still writable (#429), and ends each link once its server project stops taking edits.
   * What each copy does is {@link keptCopySteps}'s call; the pull itself, read-only towards the
   * server and safe against a delete, is {@link pullKeptChanges}'s.
   *
   * Under the same gates as {@link detachOrphans}: a fresh list only — one exists only signed in
   * and online — asked for after the last action began or ended, and never while an action runs.
   * A stale list never unlinks anything. Once per fresh list, one pass at a time, and abandoned
   * when the session ends. The action registry is not held: a pull only adds documents to a
   * local project, which nothing the page shows depends on, and holding it for a slow network
   * would hold every click.
   *
   * Every failure is swallowed: the copy stays linked and the next fresh list tries again, so
   * nothing is said on the page about a background read that did not get through. After any
   * unlink the index has changed, so the projects are read again.
   */
  private async followKeptCopies(
    generation: number,
    fresh: readonly Project[] | undefined,
    freshAsked: number,
    account: string | undefined,
  ): Promise<void> {
    if (fresh === undefined || account === undefined) return
    if (fresh === this.keptFollowedFor) return
    if (this.followingKept) {
      this.keptWaiting = { generation, fresh, freshAsked, account }
      return
    }
    if (projectActionRunning() || freshAsked !== projectActionEpoch()) return
    const steps = keptCopySteps((this.facts ?? NO_FACTS).local, fresh, account)
    this.keptFollowedFor = fresh
    if (steps.length === 0) return
    const store = this.store()
    const pull = this.host.pullKept ?? pullServerChanges
    this.followingKept = true
    let unlinked = false
    try {
      for (const { dbName, step } of steps) {
        // An action begun meanwhile (a promotion, a delete) owns the index until it ends; its
        // own refresh brings the next list, and this one may no longer be true.
        if (generation !== this.sessionGeneration || projectActionRunning()) return
        try {
          if (step === 'unlink') {
            await unlinkKeptCopy(dbName, store)
            unlinked = true
            continue
          }
          const outcome = await pullKeptChanges(dbName, pull, store)
          // A final pull that wrote everything ends the link; so does finding nothing left to
          // follow. A copy whose key is not open here stays linked: escrow recovery may yet open
          // it, and its last pull is still owed.
          const done = outcome === undefined || (outcome !== 'locked' && outcome.failed === 0)
          if (step === 'final' && done) {
            if (generation !== this.sessionGeneration) return
            await unlinkKeptCopy(dbName, store)
            unlinked = true
          }
        } catch {
          // Still linked: the next fresh list tries again.
        }
      }
    } finally {
      this.followingKept = false
      const waiting = this.keptWaiting
      this.keptWaiting = undefined
      // Its own gates apply as it runs: the session, an action, the list's epoch.
      if (waiting !== undefined) {
        void this.followKeptCopies(
          waiting.generation,
          waiting.fresh,
          waiting.freshAsked,
          waiting.account,
        )
      }
    }
    if (unlinked && generation === this.sessionGeneration) {
      await this.refresh(false).catch(() => undefined)
    }
  }

  /**
   * Detaches every owner's copy a fresh list proved an orphan (#290): the server hard-deleted
   * the project, so this copy is the last place its data exists, and the only fate left for it
   * is "local". Automatic rather than an action to click, because there is nothing to decide —
   * the server already decided — and until it runs the owner's own data sits read-only.
   *
   * The work (copy before destroy, verified, under the exclusive Web Lock) is
   * {@link detachServerCopy}'s; here it is held like any project action, with the copy's
   * replication suspended, so a refresh in the middle can neither reopen the database being
   * emptied nor hand replication a list of its own. When the orphan is the open project, the
   * views move onto the finished copy just before the source is destroyed — same data, and
   * editable again. A detach that fails leaves the orphan as it was, read-only and delete-only,
   * and is recorded in {@link detachFailed}, so it is tried once per fresh list rather than on
   * every idle refresh — which a failed detach itself triggers, by ending like any action.
   *
   * @param generation the session the read belongs to; a detach stops once it has ended
   * @param freshAsked the {@link freshEpoch} of the list the read classified with — captured
   *   with that list, as a newer one may land meanwhile
   * @returns whether the index changed — here, or in another tab this one yielded to
   */
  private async detachOrphans(generation: number, freshAsked: number): Promise<boolean> {
    // Only a list asked for after the last action began or ended proves anything: see
    // `freshEpoch`. The action's own refresh fetches the next one. And nothing while an action
    // holds the shell, as `apply` waits: a list fetched inside it carries its epoch, and the
    // copy the action is promoting would read as an orphan.
    if (projectActionRunning() || freshAsked !== projectActionEpoch()) return false
    const orphans = detachableOrphans(projectsModel(this.input())).filter(
      (row) => !this.detachFailed.has(row.dbName),
    )
    if (orphans.length === 0) return false
    const store = this.store()
    let detached = false
    const end = beginProjectAction()
    try {
      for (const row of orphans) {
        if (generation !== this.sessionGeneration) break
        const { projectId } = row
        if (projectId !== undefined) this.sync?.suspend(projectId)
        try {
          await detachServerCopy(row.dbName, store, {
            beforeDestroy: (newDbName) => {
              if (currentProjectDatabaseName() !== row.dbName) return
              writeCurrentProjectId(() => localStorage, newDbName)
              useProjectDatabase(newDbName, true)
            },
          })
          // Yielding to another tab's detach changed the index too, as far as this tab knows.
          detached = true
        } catch {
          // Kept as it was: the orphan stays read-only and delete-only, and nothing was lost.
          // Recorded, not retried, until the next fresh list — see `detachFailed`.
          this.detachFailed.add(row.dbName)
        } finally {
          if (projectId !== undefined) this.sync?.resume(projectId)
        }
      }
    } finally {
      end()
    }
    return detached
  }

  /**
   * Opens the current project and hands replication its list, both from the page's model, so the
   * shell and the page never disagree about what a project is.
   *
   * Replication gets **only the copies on this device** (`synchronizedProjects`), never every
   * server project: one listed but not downloaded would be downloaded, a copy just removed
   * downloaded again. A project an action holds (`SyncManager.suspend`) stays held whatever this
   * list says. States and refusals of projects no longer handed over are forgotten, so a
   * dropped project cannot hold the status bar at its last word.
   *
   * Skipped entirely while a project action runs; see the module comment.
   */
  private apply(): void {
    if (projectActionRunning()) return
    const model = projectsModel(this.input())
    const stored = readCurrentProjectId(() => localStorage)
    const current = resolveCurrentProject(stored, model, {
      catalogueHidden: (this.facts ?? NO_FACTS).catalogueHidden === true,
    })
    // The *choice* is corrected too, not only the database: a stored id that matches nothing
    // would be re-resolved, and fall back again, on every load. Not while the account is
    // pending: the stored project may be this account's, hidden only until its profile arrives,
    // and the fallback is for now - written over the choice, the next read could not restore it.
    const pending = (this.facts ?? NO_FACTS).accountPending
    if (current.id !== stored && !pending) writeCurrentProjectId(() => localStorage, current.id)
    useProjectDatabase(current.dbName, current.editable)
    if (this.sync === undefined) return
    const replicated = synchronizedProjects(model)
    this.sync.set(replicated)
    const kept = new Set(replicated.map((project) => project.projectId))
    for (const projectId of [...this.states.keys()]) {
      if (!kept.has(projectId)) this.states.delete(projectId)
    }
    // A refusal is forgotten with the project, so a copy removed while refused cannot hold the
    // status bar at "No permission to sync".
    for (const projectId of [...this.denied]) {
      if (!kept.has(projectId)) this.denied.delete(projectId)
    }
    this.stateChanged()
  }

  /** The local index and databases, the injected ones or the application's. */
  /**
   * Makes the account's default project, "My SmartHome", when it has none anywhere (#389;
   * `default-project.ts` says when): a local project on a plan that does not sync, a
   * synchronized one — created here and promoted, as the page's Create does — on one that does.
   * Offline at the last moment, the synchronized one stays local, offered to synchronize later
   * ({@link CreatedLocallyError}); it exists either way, so it is remembered as given.
   *
   * A failure is logged and not remembered as given: the next fresh list tries again (not the
   * idle refresh the failed attempt itself triggers; see {@link defaultFailed}), and meanwhile
   * the page offers its empty slot, which loses nothing.
   */
  private async makeDefaultProject(
    facts: ProjectFacts,
    fresh: readonly Project[] | undefined,
    signedIn: boolean,
    generation: number,
  ): Promise<void> {
    if (this.makingDefault !== undefined || this.defaultFailed) return
    // Startup decides first whose browser this is (ADR 0024); see `ProjectsHost.startupOpen`.
    if (this.host.startupOpen === false) return
    // A creation in flight — by hand, its entry not yet indexed — would make this a second one.
    // It holds the busy registry until it is indexed; the idle refresh after it reads again.
    if (projectActionRunning()) return
    const storage = this.host.defaultProjectStorage ?? (() => localStorage)
    const { account } = facts
    const target = defaultProjectTarget({
      plan: facts.plan,
      account,
      signedIn,
      fresh,
      local: facts.localUnreadable ? undefined : facts.local,
      given: account !== undefined && defaultProjectGiven(storage, account),
    })
    if (target === undefined || account === undefined) return
    const making = this.makeDefault(target, account, storage, generation)
    this.makingDefault = making
    // The page withholds Create while it runs (`input`), and offers it again after.
    this.stateChanged()
    try {
      await making
    } finally {
      this.makingDefault = undefined
      this.stateChanged()
    }
  }

  /**
   * Settles once no default project is being made. Signing out awaits it before ending the
   * session: a creation still running could otherwise index its project after the sign-out
   * removed this account's, and the project would outlive the choice to remove them.
   */
  defaultProjectSettled(): Promise<void> {
    return this.makingDefault ?? Promise.resolve()
  }

  /** The making itself, for {@link makeDefaultProject}. Never throws. */
  private async makeDefault(
    target: 'local' | 'synced',
    account: string,
    storage: () => Pick<Storage, 'getItem' | 'setItem'>,
    generation: number,
  ): Promise<void> {
    try {
      const request: NewProject = { name: defaultProjectName() }
      if (target === 'local') {
        await this.makeLocalDefault(request)
      } else {
        await this.createSynced(request).catch((error: unknown) => {
          if (!(error instanceof CreatedLocallyError)) throw error
        })
      }
      // Remembered even if the session ended meanwhile: the project exists, made for `account`.
      rememberDefaultProject(storage, account)
      if (generation === this.sessionGeneration) await this.refresh(false)
    } catch (error) {
      console.error('The default project could not be made.', error)
      this.defaultFailed = true
    }
  }

  /**
   * A local default is the browser's own catalogue, adopted: the database already open, where a
   * device recorded before the server list arrived already is. A new database instead would be
   * switched to under an open form, and leave that device behind in a second project.
   *
   * Held like a creation (`beginProjectAction`), so no read lands halfway. Should adoption
   * decline — a catalogue this device already knows, say beside another account's project — a
   * new project is made: the default was decided on this account's projects, and it has none.
   */
  private async makeLocalDefault(request: NewProject): Promise<void> {
    const store = this.store()
    const end = beginProjectAction()
    let adopted: boolean
    try {
      adopted = await adoptLegacyCatalogue(request.name, store, { adoptEmpty: true })
    } finally {
      end()
    }
    if (!adopted) await createLocalProject(request, store)
  }

  /**
   * A synchronized creation through the page's own path, or the one a test injected.
   *
   * Its refresh fetches the list, as the page's Create gets it (the shell's `refresh(true)`):
   * read against the list from before the creation, the new server copy matches nothing in it,
   * reads as an orphan and is detached — a Home default that stops synchronizing at once.
   */
  private createSynced(request: NewProject): Promise<void> {
    const refresh = () => this.refresh(true)
    if (this.host.createSynced !== undefined) {
      return this.host.createSynced(this.input(), request, refresh)
    }
    const { sync } = this
    if (sync === undefined) return Promise.reject(new Error('Nothing is being synchronized.'))
    return projectActions({
      api: projects(),
      online: () => this.host.online && navigator.onLine,
      escrowKey: provisioningEscrowKey(),
      sync,
      local: this.store(),
      currentDatabase: currentProjectDatabaseName,
      switchTo: (target) => {
        writeCurrentProjectId(() => localStorage, target.id)
        useProjectDatabase(target.dbName, target.editable)
      },
      refresh,
      // Unused by a creation, which reads nothing back; the page's own check, for the type.
      readable: projectReadable,
    }).createSynced(this.input(), request)
  }

  private store(): LocalProjectDependencies {
    return this.host.projectStore ?? localProjectDefaults
  }
}

/** Tells the views that the open project's documents may have changed. See `PROJECT_DATA_CHANGED`. */
function announceDataChanged(): void {
  window.dispatchEvent(new CustomEvent(PROJECT_DATA_CHANGED))
}
