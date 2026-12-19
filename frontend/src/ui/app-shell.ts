import { msg, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, type PropertyValues, type TemplateResult } from 'lit'
import { keyed } from 'lit/directives/keyed.js'
import { isLocalOnlyDatabase } from '../data/local-cache.js'
import { PROJECT_KEY_PREFIX } from '../domain/documents/keys.js'
import { PROJECT_DOCUMENT_ID } from '../domain/documents/project.js'
import { DEFAULT_PLAN, type Plan, plansForSale } from '../domain/plan.js'
import { isComplimentary } from './account-state.js'
import type { AuthMethods, AuthMethodsApi } from './auth-methods.js'
import {
  BILLING_RETURN_KEYS,
  type BillingActions,
  type BillingApi,
  type BillingReturn,
  billingReturnOf,
  canCharge,
  changeReturnText,
  checkoutReturnText,
  resolveBillingOffer,
  type SessionOutcome,
  type UndoOutcome,
} from './billing.js'
import { BACKFILL_WANTED } from './catalog.js'
import { type CatalogBackfill, defaultCatalogBackfill } from './catalog-backfill.js'
import {
  authMethods as authMethodsClient,
  beginGitHubSignIn,
  beginSignIn,
  billing as billingClient,
  emailSignInClient,
  endSession,
  followProfileLocale,
  passkeyAuth as passkeyAuthClient,
  plans as plansClient,
  prepareEscrow,
  profile,
  requestTokens,
  signInMethods as signInMethodsClient,
  signInProbe,
  type TokenOutcome,
  waitlist as waitlistClient,
} from './composition.js'
import { browserConnectivity, type ConnectivitySource, watchConnectivity } from './connectivity.js'
import { PROJECT_CHANGED, PROJECT_DATA_CHANGED } from './current-project.js'
import { localDatabase, projectNeedsUpdate } from './db/project-database.js'
import type { EmailSignIn, StartOutcome, VerifyOutcome } from './email-signin.js'
import { negotiateLocale } from './i18n/locale.js'
import { activateLocale, getLocale } from './i18n/localization.js'
import { followedAddress, type LeaveGuard, leaveGuardIn, samePage } from './leave-guard.js'
import {
  type KeptCopyPull,
  type LocalProjectDependencies,
  localProjectDefaults,
} from './local-projects.js'
import { renderNewerSchemaNotice } from './newer-schema-notice.js'
import type { PasskeySignIn, PasskeySignInOutcome } from './passkey-signin.js'
import { type PlanMatrix, type PlansApi, resolvePlanMatrix } from './plans.js'
import { cachedProfileOf, type PlanRequest, type Profile } from './profile.js'
import { beginProjectAction } from './project-busy.js'
import type { NewProject, Project } from './projects.js'
import { ProjectsController } from './projects-controller.js'
import type { ProjectsInput } from './projects-model.js'
import { matchRoute, type Route, type RouteMatch } from './router/match.js'
import { NAV_ROUTES, ROUTES } from './router/routes.js'
import {
  applyScheme,
  readPreference,
  resolveScheme,
  type SchemePreference,
  writePreference,
} from './scheme.js'
import { type SessionState, sessionExpired } from './session.js'
import {
  offersUpgrade,
  renderAccount,
  renderSignOut,
  renderSignOutConfirmation,
  renderUpgrade,
  type SignOutStep,
} from './shell-header.js'
import {
  announcementFor,
  renderNetworkStatus,
  renderSignInPending,
  renderSyncStatus,
  type StatusSnapshot,
} from './shell-status.js'
import { renderSignInDialog, type SignInActions, type SignInStep } from './sign-in-dialog.js'
import type { SignInMethodsApi } from './sign-in-methods.js'
import {
  afterProbe,
  afterRefresh,
  initialStartup,
  knownUserOf,
  knowsSomeone,
  type Probe,
  presentableTokenStore,
  type Startup,
  type StartupFacts,
  tokenStateOf,
} from './startup.js'
import { renderStartupScreen, unavailableText } from './startup-screens.js'
import type { SyncManager } from './sync/manager.js'
import type { SyncState } from './sync/replication.js'
import { startRefresher } from './token-refresher.js'
import { forgetTokens, pouchRefreshTokenStore } from './tokens.js'
import { applyUpdate } from './updates.js'
import { focusWaitlist, leftWaitlistText, type WaitlistProblem } from './upgrade-dialog.js'
import type { WaitlistApi, WaitlistOutcome } from './waitlist.js'
// Two views imported statically; every other one arrives through its route's dynamic import
// (`routes.ts`), so the entry chunk does not carry them (#214). The exceptions are deliberate:
// not-found is what renders when a view cannot, so it must never itself be behind a fetch that
// can fail — and the device list is the offline-critical first view (the person in the basement
// in front of the device), so it renders with no await of any kind. With it the entry is
// ~311 kB, still well under the 500 kB default that #214 restored (PR #311 review).
import './views/device-list.js'
import './views/not-found.js'
/**
 * The application icon, as a fingerprinted /assets/ URL. `index.html` names the same file as the
 * favicon, which is what gets it precached for offline use; see the note there.
 */
import brandMark from './brand/icon.svg'

/**
 * The public website: what Matter Manager is, its privacy notice and its terms.
 *
 * Absolute, because the application and the website are separate deployments on separate
 * hosts. A constant rather than configuration: a self-hosted instance is governed by its own
 * operator and the Apache-2.0 licence, not by these pages - whoever runs one and wants their
 * own notice changes this line.
 */
export const WEBSITE = 'https://www.matter-manager.io'

/**
 * View id to markup, given whatever the route captured.
 *
 * `Record<string, …>` accepts any key, so a route whose `view` has no entry here is not a type
 * error - it silently falls through to the not-found view at render time. The actual guard
 * against that drift is the hand-maintained assertion in `routes.test.ts` that every registered
 * route's view exists.
 *
 * Every entry takes the parameters even where it ignores them, so adding a parameter to an
 * existing route is a change to one line rather than to this signature.
 */
type ViewParams = Readonly<Record<string, string>>

/**
 * What a view may ask of the shell that renders it: the projects and account pages, whose
 * inputs (the index, the server list, the session, replication) are the shell's state, and the
 * open project's name for the pages that show it under their heading.
 */
export interface ViewHost {
  /** The projects page, wired to the shell's state and replication. */
  renderProjects(): TemplateResult
  /** The account page, given the cached profile and the sign-in-methods api. */
  renderAccount(): TemplateResult
  /** The open project's name, `''` when it has none yet (the unadopted first-run catalogue). */
  projectName(): string
}

export const VIEWS: Readonly<
  Record<string, (params: ViewParams, host: ViewHost) => TemplateResult>
> = {
  projects: (_params, host) => host.renderProjects(),
  'add-device': () => html`<add-device-view></add-device-view>`,
  device: (params) => html`<device-view uuid=${params.id ?? ''}></device-view>`,
  'device-list': (_params, host) =>
    html`<device-list-view .projectName=${host.projectName()}></device-list-view>`,
  'edit-device': (params) => html`<edit-device-view uuid=${params.id ?? ''}></edit-device-view>`,
  // Keyed by the draft, so finishing another draft is a new form rather than this one with its
  // controls still holding the first draft's values (#358). The add form reads its draft once.
  'finish-device': (params) =>
    html`${keyed(params.id, html`<finish-device-view draft-id=${params.id ?? ''}></finish-device-view>`)}`,
  rooms: (_params, host) => html`<rooms-view .projectName=${host.projectName()}></rooms-view>`,
  layout: (params, host) =>
    html`<layout-view uuid=${params.id ?? ''} .projectName=${host.projectName()}></layout-view>`,
  account: (_params, host) => host.renderAccount(),
  settings: () => html`<settings-view></settings-view>`,
}

/**
 * Starts the real token refresher: the token exchange, a timer, and the browser's own `online`.
 *
 * Only a *regained* network triggers a retry. `watchConnectivity` reports the current state
 * immediately, which would be a second request on top of the one `startRefresher` makes by
 * itself, and a retry on going offline would only fail.
 */
function startRealRefresher(onOutcome: (outcome: TokenOutcome) => void): { stop(): void } {
  // An expired token is withheld (ADR 0024): presenting it could only be refused, and the
  // refusal would clear the name of the known user with it. The exchange then still completes a
  // Google or GitHub return, whose handoff cookie travels either way.
  const store = presentableTokenStore(pouchRefreshTokenStore(localDatabase()))
  return startRefresher({
    request: (signal) => requestTokens(store, fetch, signal),
    onOutcome,
    schedule: (run, ms) => {
      const timer = setTimeout(run, ms)
      return () => clearTimeout(timer)
    },
    onVisible: (run) => {
      const onChange = () => {
        if (document.visibilityState === 'visible') run()
      }
      document.addEventListener('visibilitychange', onChange)
      return () => document.removeEventListener('visibilitychange', onChange)
    },
    onOnline: (run) => {
      let first = true
      return watchConnectivity(browserConnectivity(), (online) => {
        if (first) {
          first = false
          return
        }
        if (online) run()
      })
    },
  })
}

/**
 * Where startup reads this browser's facts and asks whether the API is there (ADR 0024).
 * Injected by tests, so they decide the startup state without a stored token or a network.
 */
export interface StartupGate {
  /** The stored refresh token, or `undefined`. */
  readRefreshToken(): Promise<string | undefined>
  /** `GET /auth/methods`, told apart: see `probeAuthMethods`. */
  probe(): Promise<Probe>
  /** The clock in seconds, for the token's `exp`. */
  now?(): number
}

/**
 * What `read` resolves to, or `fallback` if it fails. That includes a synchronous throw:
 * opening a PouchDB throws at once where IndexedDB is unusable, before any `.catch` attached
 * to its promise could see it.
 */
async function orElse<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read()
  } catch {
    return fallback
  }
}

/**
 * Whether a project database holds anything a person made: a document other than its keys, its
 * design documents and its `project` document, all of which the application writes itself.
 */
async function holdsSomethingMade(database: PouchDB.Database): Promise<boolean> {
  const { rows } = await database.allDocs()
  return rows.some(
    (row) =>
      row.id !== PROJECT_DOCUMENT_ID &&
      !row.id.startsWith(PROJECT_KEY_PREFIX) &&
      !row.id.startsWith('_design/'),
  )
}

/**
 * Which screen a startup state shows, for telling a change of screen from a re-render: the busy
 * and the refused sign-in screens are the same `kind` as the ordinary one, but different screens
 * with different first controls.
 */
function screenOf(startup: Startup | undefined): string | undefined {
  if (startup?.kind !== 'sign-in') return startup?.kind
  if (startup.unavailable !== undefined) return 'sign-in-unavailable'
  return startup.busy ? 'sign-in-busy' : 'sign-in'
}

/**
 * The cycle order for the scheme toggle: light → dark → system → light.
 *
 * Three stops, not two - the design explicitly calls for "follow the system" to be a
 * reachable choice from the header control, not just the unset default. Collapsing the
 * button to a light/dark flip (as an earlier version did) makes "system" a state a user can
 * fall out of but never choose again through the UI.
 */
const SCHEME_CYCLE: readonly SchemePreference[] = ['light', 'dark', 'system']

/** Icon for each scheme preference, so the button's own icon shows what is currently applied. */
const SCHEME_ICON: Readonly<Record<SchemePreference, string>> = {
  light: 'sun',
  dark: 'moon',
  system: 'circle-half-stroke',
}

/**
 * The application shell.
 *
 * `<wa-page>` owns the layout, the sticky regions, the desktop sidebar and the mobile drawer.
 * Navigation is written once into `slot="navigation"` and rendered in both views by the
 * component; there is deliberately no second copy and no hand-rolled drawer.
 */
export class AppShell extends LitElement implements ViewHost {
  /**
   * Light DOM, and this is load-bearing rather than a preference.
   *
   * `<wa-page>` reads `--menu-width` and its own `view` attribute from document CSS, and the
   * `wa-stack` / `wa-cluster` / `wa-split` / `wa-mobile-only` utilities are global selectors.
   * None of that crosses a shadow boundary. Custom properties *do* inherit, so a shadow root
   * yields a page where the tokens look right and the layout silently does not happen.
   */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    session: { state: true },
    signingOut: { state: true },
    upgrading: { state: true },
    waitlistBusy: { state: true },
    refreshing: { state: true },
    waitlistProblem: { state: true },
    waitlistLeft: { state: true },
    waitlist: { attribute: false },
    planMatrix: { state: true },
    planLimits: { state: true },
    plans: { attribute: false },
    billingOffer: { state: true },
    billingReturn: { state: true },
    billing: { attribute: false },
    redirect: { attribute: false },
    billingRereads: { attribute: false },
    signingIn: { state: true },
    signInNotice: { state: true },
    emailAuth: { attribute: false },
    authMethods: { attribute: false },
    passkeyAuth: { attribute: false },
    passkeySupport: { attribute: false },
    signInMethodsApi: { attribute: false },
    signInGitHub: { attribute: false },
    readProfile: { attribute: false },
    refresher: { attribute: false },
    escrow: { attribute: false },
    sessionEndedNotice: { state: true },
    listProjects: { attribute: false },
    pullKept: { attribute: false },
    makeSync: { attribute: false },
    followLocale: { attribute: false },
    signIn: { attribute: false },
    signOutOf: { attribute: false },
    hash: { state: true },
    announcement: { state: true },
    schemePreference: { state: true },
    online: { state: true },
    updateReady: { attribute: false },
    connectivity: { attribute: false },
    backfill: { attribute: false },
    takeUpdate: { attribute: false },
    projectStore: { attribute: false },
    signOutPushTimeoutMs: { attribute: false },
    defaultProjectStorage: { attribute: false },
    createSynced: { attribute: false },
    routes: { attribute: false },
    reloadPage: { attribute: false },
    gate: { attribute: false },
    startup: { state: true },
    retryingStartup: { state: true },
    gateNotice: { state: true },
  }

  declare hash: string
  /** What the status bar's live region last said; see `announcementFor`. */
  declare announcement: string
  declare schemePreference: SchemePreference

  /**
   * What this browser believes about the session.
   *
   * `undefined` until the first answer arrives, which is why the control renders nothing at
   * first: offering "Sign in" to somebody who *is* signed in, for the moment it takes to find
   * out, is worse than offering nothing for that moment.
   */
  declare session: SessionState | undefined

  /**
   * What startup shows (ADR 0024): the application, or a screen that holds it. `undefined` for
   * the moment the device's own facts are read, which renders nothing.
   */
  declare startup: Startup | undefined
  /** Injected by tests; the stored token and the real API otherwise. */
  declare gate?: StartupGate
  /** The gate's Try again is asking the API; its button shows it. */
  declare retryingStartup: boolean
  /** What the busy and offline screens' status region says after a retry. */
  declare gateNotice: string
  /** What startup knew about this browser when it last read it. */
  private startupFacts: StartupFacts | undefined
  /**
   * Whether startup has had its first answer. Before it, a refusal is the sign-in *screen*;
   * after it, the person may be in the middle of something, and it is a *prompt* instead.
   */
  private startupSettled = false
  /**
   * Moves whenever startup's question changes: a boot, a session the server confirmed, a
   * sign-out. A probe answers the question of the generation that asked it, and its answer is
   * dropped once another has begun: a session that arrived meanwhile has already decided.
   */
  private startupGeneration = 0
  /** Counts boots; see {@link boot}. */
  private bootRun = 0
  /** The device's facts being read; `getUpdateComplete` waits for it. */
  private booting: Promise<void> | undefined

  /** The sign-out confirmation's step, or `undefined` while it is closed. */
  declare signingOut: SignOutStep | undefined
  /** Whether the upgrade dialog is open. */
  declare upgrading: boolean
  /** A waitlist change is on its way to the server; every action in the dialog waits. */
  declare waitlistBusy: boolean
  /** The header's Refresh is running; the button shows it and ignores another press. */
  declare refreshing: boolean
  /** Why the last waitlist change did not happen, until the dialog closes or another is tried. */
  declare waitlistProblem: WaitlistProblem | undefined
  /** The last change left the waitlist and the dialog stayed open to say so. */
  declare waitlistLeft: boolean
  /** Injected by tests. Unset in the application, where it reaches the real API. */
  declare waitlist?: WaitlistApi
  /**
   * The published plan matrix the comparison renders from: the cache's answer the moment the
   * dialog opens, corrected by the server behind it. `undefined` until one is heard, which is
   * what renders the built-in tables instead.
   */
  declare planMatrix: PlanMatrix | undefined
  /**
   * Each plan's project limit, served beside the matrix (backend #101) and loaded with it: the
   * projects page's locked slots (#388). `undefined` until the cache or the server answers.
   */
  declare planLimits: Readonly<Partial<Record<Plan, number>>> | undefined
  /** Fetches the matrix; injected by tests, the real API otherwise. */
  declare plans?: PlansApi
  /**
   * The plans this deployment sells through Stripe (#263): the cache's answer, then the server's
   * once signed in. `undefined` until heard; empty when the deployment has no Stripe (a 404),
   * which leaves the header's Upgrade and the account page as they were before billing.
   */
  declare billingOffer: readonly Plan[] | undefined
  /**
   * How the browser came back from Stripe's Checkout (`#/account?checkout=…`) or a Portal
   * plan-change flow (`#/account?change=…`, #433), while the account page it came back to stays
   * open. Read off the URL once and the URL cleaned, so a reload or a bookmark does not say it
   * again.
   */
  declare billingReturn: BillingReturn | undefined
  /** The billing calls; injected by tests, the real API otherwise. */
  declare billing?: BillingApi
  /** Sends the browser to a Stripe page; injected by tests so they never navigate. */
  declare redirect?: (url: string) => void
  /**
   * How long to wait before each profile reread after a successful return from Stripe, in
   * milliseconds; injected by tests. See {@link followBillingReturn}.
   */
  declare billingRereads: readonly number[]
  /** The sign-in dialog's step, or `undefined` while it is closed. */
  declare signingIn: SignInStep | undefined
  /** The sign-in dialog's status line; `''` for silence. Never carries an address or a code. */
  declare signInNotice: string
  /** The email sign-in client; injected by tests, the real API otherwise. */
  declare emailAuth?: EmailSignIn
  /** Reads `/auth/methods`; injected by tests, the real API otherwise. */
  declare authMethods?: AuthMethodsApi
  /** The passkey ceremony; injected by tests, built on first use otherwise. */
  declare passkeyAuth?: PasskeySignIn

  /** The account page's sign-in-methods calls; injected by tests, the real API otherwise. */
  declare signInMethodsApi?: SignInMethodsApi
  /** Whether this browser can run a passkey ceremony; injected by tests. */
  declare passkeySupport: () => boolean
  /** The GitHub redirect; injected by tests so they never navigate. */
  declare signInGitHub?: () => void
  /**
   * Counts waitlist changes, so a background profile read started by one can tell that a later
   * change has landed since, and drop its older answer.
   */
  private waitlistChanges = 0
  /** Reads the account's profile from the server; injected by tests, the real API otherwise. */
  declare readProfile?: () => Promise<Profile | undefined>
  /** Whether the "session ended" notice is showing. Dismissed by the reader, never by timeout. */
  declare sessionEndedNotice: boolean

  /** Injected by tests. Unset in the application, where these reach the real API. */
  declare refresher?: (onOutcome: (outcome: TokenOutcome) => void) => { stop(): void }
  /**
   * The encryption startup pair (#301): registers the device key, caches the escrow key.
   * Injected by tests; `prepareEscrow`, which never throws, otherwise.
   */
  declare escrow?: (cache: ReturnType<LocalProjectDependencies['cache']>) => Promise<void>
  declare listProjects?: () => Promise<readonly Project[]>
  /** A kept copy's read-only pull (#429); injected by tests, `pullServerChanges` otherwise. */
  declare pullKept?: KeptCopyPull
  declare makeSync?: (
    onState: (id: string, state: SyncState) => void,
    onIncoming: (id: string) => void,
  ) => SyncManager
  /**
   * Follows the profile's locale; `onCached` says the fetched profile is now in the cache, so the
   * email and plan are read again.
   */
  declare followLocale?: (
    onChange: (locale: string) => void,
    onCached?: () => void,
  ) => Promise<unknown>
  /**
   * The local index and databases: what is listed, and where the first-run catalogue is adopted.
   * Injected by tests, so they never touch what the application keeps; the real ones otherwise.
   */
  declare projectStore?: LocalProjectDependencies
  /** How long signing out waits for each push; injected by tests, the controller's default otherwise. */
  declare signOutPushTimeoutMs?: number
  /** Where the default project (#389) is remembered as given; injected by tests. */
  declare defaultProjectStorage?: () => Pick<Storage, 'getItem' | 'setItem'>
  /** The default project's synchronized creation; injected by tests. */
  declare createSynced?: (
    input: ProjectsInput,
    request: NewProject,
    refresh: () => Promise<void>,
  ) => Promise<void>
  declare signIn?: () => void
  declare signOutOf?: (includeLocalCatalogue: boolean) => Promise<readonly string[]>
  /** What the browser last said about the network. See `connectivity.ts` on trusting it. */
  declare online: boolean
  /**
   * The worker waiting to take over, once there is one.
   *
   * Set from outside — `main.ts` owns the registration and watches it — rather than watched
   * from in here. The shell is where the update is *announced*; noticing one is a different
   * concern with different tests, and one that has to keep working if this component is ever
   * replaced.
   */
  declare updateReady: ServiceWorker | undefined
  /** Bound by a test to a network it controls; `window` otherwise. */
  declare connectivity?: ConnectivitySource

  /**
   * Fills in manufacturer and product for devices added offline (#228). Injected by tests; the
   * real one is built on first use, so a shell that never signs in never builds it.
   */
  declare backfill?: CatalogBackfill
  private realBackfill: CatalogBackfill | undefined
  private catalogBackfill(): CatalogBackfill {
    this.realBackfill ??= this.backfill ?? defaultCatalogBackfill()
    return this.realBackfill
  }

  /**
   * True from the moment a sign-out begins until `signOutOf` has finished. The session still
   * reads `signed-in` in that window, so without this a project switch or a regained connection
   * would start a run for an account that is leaving (#238).
   */
  private endingSession = false

  /**
   * Stops backfill, if one exists. Never through `catalogBackfill()`: a shell that never signed
   * in must not build a real backfill just to stop it. An injected one is stopped even if it was
   * never adopted.
   */
  private stopBackfill(): void {
    ;(this.realBackfill ?? this.backfill)?.stop()
  }

  /** Starts a backfill run, unless a sign-out is under way. Callers check session and network. */
  private triggerBackfill(): void {
    if (this.endingSession) return
    this.catalogBackfill().trigger()
  }

  /**
   * Backfill follows the open project: the old run is stopped (its answers belong to a project
   * nobody is looking at) and a new one starts over the new project, when signed in and online.
   */
  private readonly onProjectChanged = (): void => {
    // The newer-schema notice (#373) follows the open project, and it is read, not held.
    this.requestUpdate()
    this.stopBackfill()
    if (this.session === 'signed-in' && this.online) this.triggerBackfill()
  }
  /**
   * The open project's documents changed: what flips the newer-schema notice (#373), since a
   * marker arriving by replication is the same project, not a switch. Re-rendered, nothing more.
   */
  private readonly onProjectDataChanged = (): void => {
    this.requestUpdate()
  }

  /**
   * A view asked for a run (`BACKFILL_WANTED`): a device was saved without its names. Not a
   * restart, unlike a project switch: a run already going is over the same project, and
   * `trigger` asks it for one more pass.
   */
  private readonly onBackfillWanted = (): void => {
    if (this.session === 'signed-in' && this.online) this.triggerBackfill()
  }

  /**
   * What accepting the update does.
   *
   * A seam, and a necessary one rather than a tidy one: the real thing schedules a reload of
   * the page it is running in. A test that called it would reload the test browser three
   * seconds later, out of the middle of whatever was running by then — a failure appearing in
   * an unrelated file, which is the worst kind to chase.
   */
  declare takeUpdate?: (waiting: ServiceWorker) => void

  /**
   * Whether a view holding unsaved input is asking the person whether to leave (#356). While it
   * is, every other navigation waits: one question at a time, answered for the latest address.
   */
  private askingToLeave = false

  /**
   * Follows the address, unless that would replace a view holding unsaved input.
   *
   * By the time `hashchange` fires the browser has already moved - Back, Forward, an address
   * typed in - so the old view is kept on screen while the guard asks. Leave renders the address
   * the browser is on by then; Stay has the view put its own address back.
   */
  private readonly onHashChange = () => {
    // The question already on screen is answered for wherever the browser is when it is.
    if (this.askingToLeave) return
    const next = window.location.hash
    const guard = this.guardAgainst(next)
    if (guard === undefined) {
      this.follow(next)
      return
    }
    void this.askToLeave(guard).then((leave) => this.settleLeave(guard, leave))
  }

  /**
   * Acts on the answer to "leave?", for wherever the browser is *now*, not where it was when the
   * question was asked: every `hashchange` while the question was open was set aside, and the
   * address may since have moved again (Forward back to the form), or been moved by the view
   * itself (a project switch, a Save landing, both of which let the view go on their own).
   *
   * - The browser is on another page: follow it if the person chose to leave, or if the view has
   *   nothing left to lose; otherwise the view puts its own address back.
   * - The browser is on the view's own page: a link the person chose to leave by is followed now;
   *   anything else stays, and nothing is let go, since nothing was left.
   *
   * @param link the in-app address a click was stopped for, when a click asked
   */
  private settleLeave(guard: LeaveGuard, leave: boolean, link?: string): void {
    const now = window.location.hash
    if (!samePage(now, this.hash)) {
      if (leave || !guard.holdsInput()) {
        guard.release()
        this.follow(now)
      } else {
        guard.restoreAddress()
      }
      return
    }
    // `leave` alone decides. A check of `holdsInput` here (CodeRabbit on #368) could only
    // swallow the click the person chose to follow - and since #358 it would: Save as draft
    // stores the input, so the form holds nothing unsaved by the time this runs.
    if (leave && link !== undefined) {
      guard.release()
      window.location.hash = link
    }
  }

  /** Renders `address`, and takes a return from a Stripe page off it if it carries one. */
  private follow(address: string): void {
    this.hash = address
    this.takeBillingReturn()
  }

  /**
   * Reads Stripe's return from the hash (`#/account?checkout=success`, or `?change=success` after
   * a Portal plan-change flow: the backend's `STRIPE_RETURN_URL` with the query appended, read by
   * `billingReturnOf`) and takes the query off the URL with `replaceState`, which fires no
   * `hashchange`, so the note is shown once and a reload does not repeat it. Leaving the account
   * page forgets the note.
   *
   * A successful return rereads the profile ({@link followBillingReturn}): Stripe's webhook, not
   * the redirect, moves the plan, and the two race.
   */
  private takeBillingReturn(): void {
    const hash = window.location.hash
    const at = hash.indexOf('?')
    const path = at === -1 ? hash : hash.slice(0, at)
    const match = matchRoute(path, this.routes ?? ROUTES)
    if (match?.route.view !== 'account') {
      this.billingReturn = undefined
      return
    }
    if (at === -1) return
    const query = new URLSearchParams(hash.slice(at + 1))
    const back = billingReturnOf(query)
    if (back === undefined) return
    // Every return key, not only the one read: a second one left behind would fire on reload.
    for (const key of BILLING_RETURN_KEYS) query.delete(key)
    const rest = query.toString()
    const clean = rest === '' ? path : `${path}?${rest}`
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${window.location.search}${clean}`,
    )
    this.hash = clean
    this.billingReturn = back
    // Said in the live region too, after the render that puts the region on the page: the note
    // arrives with the page, and content a live region already holds when it appears is not
    // announced (WCAG 4.1.3).
    const said =
      back.flow === 'checkout' ? checkoutReturnText(back.how) : changeReturnText(back.how)
    void this.updateComplete.then(() => {
      this.announcement = said
    })
    if (back.how === 'success') this.billingFollowOwed = back.flow
    if (this.session === 'signed-in') this.followBillingReturn()
  }

  /** A successful return's profile rereads are owed, waiting for the session: from which flow. */
  private billingFollowOwed: BillingReturn['flow'] | undefined

  /**
   * Rereads the profile after a successful return from Stripe, at most once per entry in
   * {@link billingRereads}. Why more than once: the browser can be back before Stripe's webhook
   * has reached the backend, and the startup read then hears the old plan. The waits grow, so a
   * webhook that is late costs a few requests, not a loop.
   *
   * After Checkout the rereads stop at the first subscription that can charge. After a plan
   * change they run the whole schedule: the page cannot tell the new state from the old by any
   * one field (an upgrade changes the plan, a downgrade only schedules a change), and the
   * schedule is three requests.
   */
  private followBillingReturn(): void {
    const flow = this.billingFollowOwed
    if (flow === undefined) return
    this.billingFollowOwed = undefined
    const generation = this.projects.generation
    void (async () => {
      for (const wait of this.billingRereads) {
        await new Promise((resolve) => setTimeout(resolve, wait))
        if (!this.projects.isCurrent(generation)) return
        await this.rereadProfile()
        // A subscription that can charge is the new one: an ended one (a returning customer's
        // old `canceled`) is what the webhook has not replaced yet, so the rereads go on.
        if (flow === 'checkout' && canCharge(this.projects.facts?.billing)) return
      }
    })()
  }

  /** The one offer load in flight; see {@link loadBillingOffer}. */
  private billingOfferLoad: Promise<void> | undefined

  /** A load was asked for while one was in flight: one more is owed once it settles. */
  private billingOfferOwed = false

  /**
   * Loads the billing offer through the cache ladder (`resolveBillingOffer`). Single-flight, with
   * one follow-up queued: the load at startup reads the cache before the session is known, and
   * the sign-in that arrives meanwhile must still ask the server rather than be dropped.
   */
  private loadBillingOffer(): Promise<void> {
    if (this.billingOfferLoad !== undefined) {
      this.billingOfferOwed = true
      return this.billingOfferLoad
    }
    // Opened inside the chain: a store that cannot open throws synchronously, and from here it
    // would abort `connectedCallback` before startup is decided.
    this.billingOfferLoad = Promise.resolve()
      .then(() =>
        resolveBillingOffer(
          this.billing ?? billingClient(),
          (this.projectStore ?? localProjectDefaults).cache(),
          (plans) => {
            this.billingOffer = plans
          },
        ),
      )
      .catch(() => {})
      .finally(() => {
        this.billingOfferLoad = undefined
        if (this.billingOfferOwed) {
          this.billingOfferOwed = false
          void this.loadBillingOffer()
        }
      })
    return this.billingOfferLoad
  }

  /**
   * The account page's billing calls, with what the shell does about their answers: an offer
   * that went stale is read again, and every answer that means the cached profile is behind the
   * server has the profile reread, so the page shows the plan and state it is in.
   *
   * Keep (#433) answers here rather than at Stripe: the profile is reread before its answer is
   * handed back, so the page shows the plan renewing again when it says so.
   */
  private billingActions: BillingActions = {
    checkout: (plan) => this.startBillingSession((api) => api.checkout(plan)),
    portal: () => this.startBillingSession((api) => api.portal()),
    change: (plan) => this.startBillingSession((api) => api.change(plan)),
    undo: () => this.keepPlan(),
  }

  /**
   * The answers that mean the cached profile is behind the server: a subscription, a
   * complimentary grant (#431), no live subscription, a change already scheduled or the plan
   * already held (#433), none of which the page shows yet.
   */
  private static readonly STALE: ReadonlySet<string> = new Set([
    'already-subscribed',
    'complimentary',
    'no-billing-account',
    'change-pending',
    'same-plan',
    'not-billable',
  ])

  private async startBillingSession(
    start: (api: BillingApi) => Promise<SessionOutcome>,
  ): Promise<SessionOutcome> {
    const outcome = await start(this.billing ?? billingClient())
    if (outcome.kind === 'not-offered' || outcome.kind === 'not-billable')
      void this.loadBillingOffer()
    if (AppShell.STALE.has(outcome.kind)) void this.rereadProfile()
    return outcome
  }

  /** Takes the scheduled change back, then shows the profile the backend has already synced. */
  private async keepPlan(): Promise<UndoOutcome> {
    const outcome = await (this.billing ?? billingClient()).undo()
    if (outcome.kind === 'done') await this.rereadProfile()
    else if (AppShell.STALE.has(outcome.kind)) void this.rereadProfile()
    return outcome
  }

  /**
   * Whether Upgrade goes to the account page to buy: a plan above the account's is for sale, and
   * the reader is an account that can buy it. Otherwise the waitlist dialog, as before billing.
   */
  private subscribes(): boolean {
    if (this.session !== 'signed-in' && this.session !== 'offline-held') return false
    return plansForSale(this.upgradeFacts().plan, this.billingOffer ?? []).length > 0
  }

  /**
   * Whether the account's plan is an operator's grant (#432): complimentary, or its end scheduled.
   * The header then offers no Upgrade: Checkout would refuse it (409 `complimentary`), and the
   * plan is changed by the operator, not bought.
   */
  private complimentary(): boolean {
    return isComplimentary(this.projects.facts?.accountState)
  }

  /**
   * Asks before an in-app link leaves a view holding unsaved input: the header's navigation, a
   * view's own Cancel. Unlike `hashchange`, a click can be stopped before anything moves, so the
   * history keeps no entry for a navigation the person did not make. Capture phase, so the
   * question comes before anything the link itself does.
   */
  private readonly onLinkClick = (event: MouseEvent): void => {
    if (event.defaultPrevented) return
    const address = followedAddress(event)
    if (address === undefined) return
    if (this.askingToLeave) {
      event.preventDefault()
      return
    }
    const guard = this.guardAgainst(address)
    if (guard === undefined) return
    event.preventDefault()
    void this.askToLeave(guard).then((leave) => this.settleLeave(guard, leave, address))
  }

  /** The view a navigation to `address` would lose input from, if there is one. */
  private guardAgainst(address: string): LeaveGuard | undefined {
    if (samePage(this.hash, address)) return undefined
    const guard = leaveGuardIn(this)
    return guard?.holdsInput() ? guard : undefined
  }

  /** Asks `guard` whether to leave, holding every other navigation until it has answered. */
  private async askToLeave(guard: LeaveGuard): Promise<boolean> {
    this.askingToLeave = true
    try {
      return await guard.confirmLeave()
    } finally {
      this.askingToLeave = false
    }
  }

  /**
   * The route registry this shell matches against; injected by tests, `ROUTES` otherwise.
   *
   * A seam for exactly one thing: a route whose `load` fails or counts, which is how the lazy
   * fallback is testable at all — the real loaders are module imports, and a test cannot make
   * the dev server lose a chunk. Navigation always renders from `NAV_ROUTES`, so injecting
   * routes changes what matches, never what is offered.
   */
  declare routes: readonly Route[] | undefined

  /** Views whose route `load` has resolved: their elements are registered and safe to render. */
  private readonly loadedViews = new Set<string>()

  /**
   * Views whose load failed — final for this document, deliberately. A failed module fetch is
   * cached in the document's module map (Chromium caches the rejection), so running the same
   * `import()` again rejects immediately without a network attempt; only a new document can
   * fetch the chunk again. That is why the fallback offers a reload instead of an in-page retry.
   */
  private readonly failedViews = new Set<string>()

  /**
   * How the fallback's Reload reloads; injected by tests, `window.location.reload()` otherwise.
   *
   * A seam for the reason {@link takeUpdate} is one: the real thing reloads the page it is
   * running in, and a test that called it would reload the test browser out of the middle of
   * whatever ran next. User-triggered only — an automatic reload could interrupt a write a
   * previous view still has in flight.
   */
  declare reloadPage?: () => void

  /** The view loads in flight, which {@link getUpdateComplete} spans. */
  private readonly viewLoads = new Map<string, Promise<unknown>>()

  /**
   * Starts the view's import if it is not here yet, and says where it stands.
   *
   * Called from render, which is what makes a navigation load its view with no second
   * scheduling path: the hash changes, the shell renders, and the first render of a route is
   * the moment its chunk is asked for. The import runs once per view — a module import is
   * idempotent, but a loader that re-ran on every render would turn each hash change into a
   * fetch — and its settling re-renders, which is when `loading` becomes the view or the
   * fallback.
   */
  private ensureView(route: Route): 'ready' | 'loading' | 'failed' {
    const { view, load } = route
    if (load === undefined || this.loadedViews.has(view)) return 'ready'
    if (this.failedViews.has(view)) return 'failed'
    if (!this.viewLoads.has(view)) {
      this.viewLoads.set(
        view,
        load()
          .then(
            () => this.loadedViews.add(view),
            // The rejection is consumed here, deliberately: a failed chunk fetch is rendered
            // (the fallback below), and an unhandled rejection on top of it would be the same
            // fact reported twice, once invisibly.
            () => this.failedViews.add(view),
          )
          .finally(() => {
            this.viewLoads.delete(view)
            this.requestUpdate()
          }),
      )
    }
    return 'loading'
  }

  /**
   * Extends `updateComplete` across any view load in flight.
   *
   * Everything that awaits the shell — every test, and anything that reads the page after a
   * navigation — gets the view rendered, not the moment between asking for its chunk and
   * having it. A loop rather than one await, because the re-render a load triggers can itself
   * start another load (a redirecting view, or a test switching routes mid-flight).
   */
  protected override async getUpdateComplete(): Promise<boolean> {
    // The first decision comes from this device alone, so everything that awaits the shell
    // gets the application or the screen, not the empty moment before either.
    await this.booting
    let settled = await super.getUpdateComplete()
    while (this.viewLoads.size > 0) {
      await Promise.allSettled(this.viewLoads.values())
      settled = await super.getUpdateComplete()
    }
    return settled
  }

  /**
   * The matched view, in whichever state its chunk is in.
   *
   * `loading` renders nothing rather than a spinner: the chunk comes from the service worker's
   * cache or the warm-up `main.ts` already ran, so the gap is a frame or two, and a spinner
   * for that is flicker. `failed` is the state the split invented — before #214 a view could
   * not fail to arrive — and it gets a face and a reload, because a blank page with working
   * navigation is the failure shape L28 exists to prevent.
   */
  private renderView(match: RouteMatch | null): TemplateResult | '' {
    const view = match === null ? undefined : VIEWS[match.route.view]
    if (match === null || view === undefined) return html`<not-found-view></not-found-view>`

    switch (this.ensureView(match.route)) {
      case 'ready':
        return view(match.params, this)
      case 'loading':
        return ''
      case 'failed':
        // Reload, not "try again": the failed import is cached in the module map (see
        // `failedViews`), so only a new document can fetch the chunk — and the reload stays
        // the reader's decision, exactly as taking an update does.
        return html`
          <wa-callout variant="danger" data-view-failed>
            <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
            <div class="wa-split wa-gap-m">
              <span>${msg('This page could not be loaded. Check your connection, then reload.')}</span>
              <wa-button
                data-view-reload
                size="s"
                @click=${() => (this.reloadPage ?? (() => window.location.reload()))()}
              >
                ${msg('Reload')}
              </wa-button>
            </div>
          </wa-callout>
        `
    }
  }

  constructor() {
    super()
    // Every component that renders a `msg()` needs this, and a component that forgets keeps
    // its old strings while its neighbours change - a silent failure, hence the test in
    // `i18n.browser.test.ts` that switches locale and checks each view's text.
    updateWhenLocaleChanges(this)
    this.signingOut = undefined
    this.upgrading = false
    this.refreshing = false
    this.planMatrix = undefined
    this.planLimits = undefined
    this.billingOffer = undefined
    this.billingReturn = undefined
    this.billingRereads = [0, 3000, 10000]
    this.signingIn = undefined
    this.signInNotice = ''
    this.waitlistBusy = false
    this.waitlistProblem = undefined
    this.waitlistLeft = false
    this.sessionEndedNotice = false
    this.startup = undefined
    this.retryingStartup = false
    this.gateNotice = ''
    this.hash = window.location.hash
    this.announcement = ''
    this.passkeySupport = () => typeof PublicKeyCredential !== 'undefined'
    // Read once at construction. The write side (`cycleScheme`) keeps this field and
    // storage in sync itself, so there is no need to re-read on every render.
    this.schemePreference = readPreference(() => localStorage)
    this.online = true
    this.updateReady = undefined
  }

  private stopWatchingNetwork: (() => void) | undefined

  override connectedCallback(): void {
    super.connectedCallback()
    window.addEventListener('hashchange', this.onHashChange)
    this.addEventListener('click', this.onLinkClick, { capture: true })
    this.takeBillingReturn()
    // The cache's answer now, for the header; the server is asked once a session is confirmed.
    void this.loadBillingOffer()
    // The projects page's locked slots need Home's limit before anyone opens the dialog (#388).
    // Public and cache-first, and the dialog's own open joins this load rather than racing it.
    this.planMatrixLoad ??= this.loadPlanMatrix()
    window.addEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.addEventListener(PROJECT_DATA_CHANGED, this.onProjectDataChanged)
    window.addEventListener(BACKFILL_WANTED, this.onBackfillWanted)
    this.stopWatchingNetwork = watchConnectivity(
      this.connectivity ?? browserConnectivity(),
      (online) => {
        const regained = online && !this.online
        this.online = online
        // The list may have changed while the connection was gone, and the page can only act on
        // a list this session heard (C-R5).
        if (regained && this.session === 'signed-in') void this.projects.refresh(true)
        // The other half of "on connectivity becoming online" (spec §Backfill).
        if (regained && this.session === 'signed-in') this.triggerBackfill()
        // What the deployment sells may have been unknowable offline.
        if (regained && this.session === 'signed-in') void this.loadBillingOffer()
        // A gate waiting for the API asks again: the network is back, perhaps the API too.
        if (regained && this.awaitsApi()) void this.runProbe()
      },
    )

    this.booting = this.boot()
  }

  /**
   * Session-first startup (ADR 0024). The device's own facts decide the first thing shown: a
   * browser that knows its user opens on its local data at once; one that does not waits for
   * the API's answer, and only that browser is ever held.
   *
   * The refresher starts either way and nothing waits for it. For a token valid by `exp` its
   * first answer is also the reachability check. For none or an expired one it presents no token
   * (`presentableTokenStore`), which is still the exchange that completes a Google or GitHub
   * return, and `GET /auth/methods` says whether the API is there.
   */
  private async boot(): Promise<void> {
    const run = ++this.bootRun
    const facts = await this.readStartupFacts()
    // A reconnect while the facts were read starts another boot: only the newest may install
    // its facts, its refresher and its probe, or a stale read would undo a confirmed session.
    if (!this.isConnected || run !== this.bootRun) return
    this.startupFacts = facts
    this.startupGeneration += 1
    this.startupSettled = false
    this.startup = initialStartup(facts)
    // Belt and braces: a refresher left from an earlier boot never runs beside this one.
    this.tokenRefresher?.stop()
    this.tokenRefresher = (this.refresher ?? startRealRefresher)((outcome) =>
      this.onTokenOutcome(outcome),
    )
    if (facts.token !== 'valid') void this.runProbe()
  }

  /**
   * What this device says about its user: the stored token and its state, the known user, and
   * whether legacy data from signed-out use is here. Never throws: a store that cannot be read
   * reads as empty, and the worst outcome is a sign-in screen, never a wrongly opened account.
   */
  private async readStartupFacts(): Promise<StartupFacts> {
    const store = this.projectStore ?? localProjectDefaults
    const readToken =
      this.gate?.readRefreshToken ?? (() => pouchRefreshTokenStore(localDatabase()).read())
    const [token, profile, entries] = await Promise.all([
      orElse(() => readToken(), undefined),
      orElse(() => store.cache().readProfile(), undefined),
      orElse(() => store.cache().readLocalProjects(), []),
    ])
    const now = this.gate?.now ?? (() => Math.floor(Date.now() / 1000))
    // Local-only projects nobody's account put here were made signed out. The old catalogue
    // counts by what a person put in it: since C-R7 a fresh device adopts it empty, keyed and
    // with a `project` document, and that is the application's doing, nobody's data.
    const legacyData =
      entries.some(
        (entry) =>
          entry.account === undefined &&
          isLocalOnlyDatabase(entry.dbName) &&
          entry.dbName !== 'project_local',
      ) || (await orElse(() => holdsSomethingMade(store.database('project_local')), false))
    return {
      token: tokenStateOf(token, now()),
      user: knownUserOf({
        token,
        ...(profile === undefined ? {} : { profile }),
        indexAccounts: entries.flatMap((entry) =>
          entry.account === undefined ? [] : [entry.account],
        ),
      }),
      legacyData,
    }
  }

  /** Whether the gate is waiting for the API to answer: offline, or told it is busy. */
  private awaitsApi(): boolean {
    const startup = this.startup
    if (startup === undefined || this.session === 'signed-in') return false
    return (
      startup.kind === 'sign-in-once' ||
      (startup.kind === 'sign-in' && startup.busy) ||
      (startup.kind === 'open' && startup.pending)
    )
  }

  /** The one probe in flight; a retry while it runs joins it. */
  private probing: Promise<Startup | undefined> | undefined
  /** The generation {@link probing} answers. */
  private probingGeneration = 0

  /**
   * Asks `GET /auth/methods` and acts on the answer. Single-flight. The methods it hears are kept
   * for the chooser, which then offers exactly what this deployment serves.
   *
   * @returns what startup shows now, or `undefined` when the answer was not used
   */
  private runProbe(): Promise<Startup | undefined> {
    const asked = this.startupGeneration
    // Joins a probe in flight only if it answers the same question: one from before a sign-out
    // will be dropped, and joining it would leave the new question unanswered.
    if (this.probing !== undefined && this.probingGeneration === asked) return this.probing
    const probing = (async () => {
      try {
        const probe = await (this.gate?.probe ?? (() => signInProbe()))()
        // Overtaken: a session that arrived meanwhile (the handoff exchange) has already
        // decided, even if the server has ended it since; that is the session-ended notice.
        const facts = this.startupFacts
        if (!this.isConnected || this.session === 'signed-in' || facts === undefined) return
        if (asked !== this.startupGeneration) return
        if (probe.kind === 'reachable') this.signInMethods = probe.methods
        this.applyStartup(afterProbe(facts, probe))
        return this.startup
      } finally {
        // A newer question's probe may have started meanwhile: that one stays.
        if (this.probingGeneration === asked) this.probing = undefined
      }
    })()
    this.probing = probing
    this.probingGeneration = asked
    return probing
  }

  /**
   * Shows `next`, unless that would take the application away from somebody using it.
   *
   * The application stays when a view holds unsaved input, or when startup has already settled
   * and this browser knows its user: the person is in the middle of something, so sign-in is
   * asked for with a prompt, never by pulling the view away (ADR 0024).
   */
  private applyStartup(next: Startup): void {
    const facts = this.startupFacts
    const holding =
      this.startup?.kind === 'open' &&
      (next.kind === 'sign-in' || next.kind === 'sign-in-once') &&
      (leaveGuardIn(this)?.holdsInput() === true ||
        (this.startupSettled && facts !== undefined && knowsSomeone(facts)))
    this.startup = holding
      ? { kind: 'open', pending: next.kind === 'sign-in-once', prompt: next.kind === 'sign-in' }
      : next
    this.startupSettled = true
  }

  /** The gate's Try again: asks the API, and says so when nothing has changed. */
  private onRetryStartup = async (): Promise<void> => {
    if (this.retryingStartup) return
    const before = this.startup
    this.retryingStartup = true
    this.gateNotice = ''
    try {
      const now = await this.runProbe()
      if (now === undefined || screenOf(now) !== screenOf(before)) return
      // The status region is on the page already, so this is announced (WCAG 4.1.3).
      this.gateNotice =
        now.kind === 'sign-in-once'
          ? msg('The server still cannot be reached.')
          : msg('Sign-in is still busy. Please try again in a moment.')
    } finally {
      this.retryingStartup = false
    }
  }

  private tokenRefresher: { stop(): void } | undefined

  /**
   * What the shell does with each answer from the refresher.
   *
   * `unreachable` changes an established session nothing, deliberately: being offline is
   * ordinary here, and the refresher is already retrying. Its one effect is on the *first*
   * answer, where a stored refresh token reads as `offline-held` (#215) so Sign out stays
   * reachable. Replication starts on the *transition* into `signed-in`, because `refreshed`
   * arrives again before every expiry and a second manager built each time would leak the first.
   */
  private onTokenOutcome(outcome: TokenOutcome): void {
    this.settleStartup(outcome)
    switch (outcome.kind) {
      case 'refreshed': {
        const wasSignedIn = this.session === 'signed-in'
        this.session = 'signed-in'
        // Signed in again: an earlier "session ended" has been answered.
        this.sessionEndedNotice = false
        if (!wasSignedIn) {
          this.startSyncing()
          // Once after sign-in, on the transition only: `refreshed` repeats before every expiry.
          this.triggerBackfill()
          // The encryption startup pair (#301): register this browser's device key, cache the
          // escrow public key. Fire-and-forget like the rest of this transition — it never
          // throws and never blocks sync; a failure is retried at the next sign-in.
          void (this.escrow ?? prepareEscrow)((this.projectStore ?? localProjectDefaults).cache())
          // What this deployment sells (#263): `GET /billing` needs the session.
          void this.loadBillingOffer()
          this.followBillingReturn()
        }
        return
      }
      case 'signed-out':
        // Arriving after `signed-in`, this is a sign-out of this tab. This tab's exchange had no
        // refresh token to send, for one of two reasons: another tab signed out and removed the
        // stored token, or the local store could not be read (`read` reports an unreadable store
        // as no token). Either way this tab cannot renew its session. Treated as the expired path
        // without its notice — nothing was refused by the server — so replication stops and the
        // in-memory token goes. Local data stays: removing it is a sign-out's decision, not a
        // refresher's. On a first answer there is nothing running, and this only records the
        // state.
        if (this.session === 'signed-in') {
          this.stopBackfill()
          this.endReplication()
          forgetTokens()
        }
        this.session = 'signed-out'
        // Re-read either way: on a first answer this is the page's session arriving, after a
        // sign-in it is this session's list going stale.
        void this.projects.refresh(false)
        return
      case 'ended':
        // Local data stays: `sessionExpired` forgets the in-memory access token and nothing
        // else. Replication is stopped because its token is now dead, and a manager retrying
        // with it would only produce 401s.
        this.stopBackfill()
        this.endReplication()
        this.session = sessionExpired({ forgetTokens })
        this.sessionEndedNotice = true
        // No longer this session's list: the page falls back to the remembered one, stale.
        void this.projects.refresh(false)
        return
      case 'unreachable':
        // Only the first answer, and only with a token stored: offline at launch with a stored
        // session must offer Sign out — the user who most needs it, on a shared machine, is the
        // one the network has abandoned (#215). Without a token the session stays unknown and
        // the header offers nothing, because offline a Sign in could not succeed either.
        // An expired token is withheld from the exchange (`presentableTokenStore`), so the
        // outcome cannot see it; startup's facts can.
        if (
          this.session === undefined &&
          (outcome.tokenStored === true || this.startupFacts?.token === 'expired')
        )
          this.session = 'offline-held'
        return
    }
  }

  /**
   * What a refresh answer means for startup (ADR 0024). A session opens the application at any
   * time, whichever screen is up: a Google or GitHub return lands here, as does every sign-in.
   * Otherwise only the *first* answer for a token valid by `exp` decides anything; later ones
   * are mid-session, where an `ended` is the notice and never a screen.
   */
  private settleStartup(outcome: TokenOutcome): void {
    if (outcome.kind === 'refreshed') {
      this.startupGeneration += 1
      this.startup = { kind: 'open', pending: false, prompt: false }
      this.startupSettled = true
      return
    }
    if (this.startupSettled || this.startupFacts?.token !== 'valid') return
    const next = afterRefresh(outcome)
    if (next === undefined) void this.runProbe()
    else this.applyStartup(next)
  }

  /**
   * Stops replication for a session that has ended without the user signing out here. The
   * generation moves first (in `end`), so a startup still in flight cannot finish into the
   * session that has just ended.
   */
  private endReplication(): void {
    this.projects.end()
  }

  /** What the status bar showed at the last render, to tell what changed since. */
  private lastStatus: StatusSnapshot | undefined

  /**
   * Writes into the live region only what is worth interrupting for (`announcementFor`). Set
   * here, before rendering, so the change and its announcement arrive in one render.
   */
  protected override willUpdate(): void {
    const status: StatusSnapshot = {
      online: this.online,
      sync: this.projects.currentSync(),
      signInPending: this.signInPending(),
    }
    const announcement = announcementFor(this.lastStatus, status)
    if (announcement !== undefined) this.announcement = announcement
    this.lastStatus = status
    // The dialog goes with its button, whatever took the button away: leaving on the top plan,
    // or a background profile refresh that dropped the request. Without this `upgrading` would
    // stay set and the dialog would reopen by itself when a later request brings the button back.
    // Here rather than in `updated()`, so it lands in the same render instead of a second one.
    // Likewise when billing turns Upgrade into a link to the account page.
    if (
      this.upgrading &&
      (!offersUpgrade(this.upgradeFacts()) || this.subscribes() || this.complimentary())
    ) {
      // Closed because leaving the waitlist took Upgrade away: the dialog's own status region
      // goes with it, so the shell's says what happened, in this render.
      if (this.leavingWaitlist && !offersUpgrade(this.upgradeFacts())) {
        this.announcement = leftWaitlistText()
      }
      this.onCloseUpgrade()
    }
  }

  /** Whether a waitlist leave is waiting on the refresh that may close the dialog. */
  private leavingWaitlist = false

  /**
   * Gives focus back when the upgrade dialog closes (WCAG 2.4.3), whichever way it closed: Close,
   * Escape, or leaving on the top plan. The dialog is rendered already `open`, so Web Awesome's
   * `show()` never records a trigger to return to, and closing removes it from the page, so its
   * own return never runs either; without this, focus falls to the page.
   *
   * Back to the locked slot that opened it (#388) while it is still on the page; else to Upgrade
   * while it is offered; otherwise to the scheme toggle, the header control that took Upgrade's
   * place in the focus order. A button rather than a landmark, so moving focus
   * speaks one label and does not talk over "You left the waitlist." in the live region.
   */
  protected override updated(changed: PropertyValues<this>): void {
    this.observeFooter()
    // Startup opening is when the first run may adopt the catalogue or make the account's
    // default project (`ProjectsHost.startupOpen`): the reads before it made nothing.
    if (changed.has('startup')) {
      const was = changed.get('startup') as Startup | undefined
      if (this.startup?.kind === 'open' && was?.kind !== 'open') void this.projects.refresh(false)
    }
    // A gate screen arriving puts focus on its first control (WCAG 2.4.3): the first sign-in
    // method, or Try again. Only on arrival, so a re-render never steals it back.
    if (changed.has('startup')) {
      const was = changed.get('startup') as Startup | undefined
      const now = this.startup
      if (now !== undefined && screenOf(now) !== screenOf(was)) {
        if (now.kind === 'sign-in' && !now.busy && now.unavailable === undefined)
          void this.focusSignInStep('chooser')
        else if (now.kind === 'sign-in-once' || (now.kind === 'sign-in' && now.busy))
          void this.focusWhenReady('[data-gate-retry]')
        else if (now.kind === 'sign-in') void this.focusWhenReady('[data-gate-heading]')
      }
    }
    if (changed.get('upgrading') === true && !this.upgrading) {
      const opener = this.upgradeOpener?.isConnected ? this.upgradeOpener : undefined
      this.upgradeOpener = undefined
      void this.focusWhenReady(
        opener ??
          this.querySelector<HTMLElement>('[data-upgrade]') ??
          this.querySelector<HTMLElement>('[data-scheme-toggle]'),
      )
    }
    // The sign-in dialog's close, same WCAG 2.4.3 duty: back to the account control while there
    // is one — after a successful sign-in it is gone, and the scheme toggle is what remains of
    // the header's focus order.
    if (changed.has('signingIn') && changed.get('signingIn') !== undefined && !this.signingIn) {
      void this.focusWhenReady(
        this.querySelector('[data-sign-in]') === null ? '[data-scheme-toggle]' : '[data-sign-in]',
      )
    }
    // A session arriving takes the sign-in control away; if it held focus — it is where the
    // dialog's close put it a moment earlier — focus falls to the page. Re-home it to the
    // scheme toggle, the control that takes its place in the header's order.
    if (changed.has('session') && this.session === 'signed-in') {
      const active = document.activeElement
      // Ready first: since startup decides before the page renders, the page and the session
      // can arrive in one render, before the toggle's button inside it exists.
      if (active === null || active === document.body)
        void this.focusWhenReady('[data-scheme-toggle]')
    }
    // Focus moves with each step (#224): the clicked button is removed with its step, and
    // without this focus falls to the document. The dialog's own autofocus covers the first
    // open; step changes inside it are this component's to carry.
    if (changed.has('signingIn') && this.signingIn !== undefined) {
      const was = changed.get('signingIn') as SignInStep | undefined
      if (was !== undefined && was.step !== this.signingIn.step)
        void this.focusSignInStep(this.signingIn.step)
    }
  }

  /**
   * Focuses `selector` (or the element itself) once its inner element is ready: a button not yet
   * upgraded has none.
   */
  private async focusWhenReady(selector: string | HTMLElement | null): Promise<void> {
    const target = (typeof selector === 'string' ? this.querySelector(selector) : selector) as
      | (HTMLElement & { updateComplete?: Promise<unknown> })
      | null
    if (target === null) return
    await target.updateComplete
    target.focus()
  }

  /** The step's first control, focused once its inner element is ready (`focusWaitlist`'s way). */
  private async focusSignInStep(step: SignInStep['step']): Promise<void> {
    const selector =
      step === 'chooser'
        ? // The chooser's first button, whichever methods render: a mail-only deployment has
          // no Google button to focus.
          '[data-google-sign-in], [data-github-sign-in], [data-passkey-sign-in], [data-email-option]'
        : step === 'email'
          ? '[data-email-input]'
          : '[data-code-input]'
    await this.focusWhenReady(selector)
  }

  /** What decides whether Upgrade is offered: the cached plan and request. */
  private upgradeFacts(): { plan: Plan; request: PlanRequest | undefined } {
    const facts = this.projects.facts
    return { plan: facts?.plan ?? DEFAULT_PLAN, request: facts?.request }
  }

  /** Watches the sticky footer's height; see {@link observeFooter}. */
  private footerObserver: ResizeObserver | undefined
  /** The footer element being watched: a gate screen replaces the page, and with it the footer. */
  private observedFooter: Element | null = null

  /**
   * Keeps the page's scroll padding equal to the sticky footer's height, so a control that takes
   * focus is scrolled clear of the footer rather than under it (WCAG 2.4.11). Measured, because
   * the footer's height changes with the language, the font size and the width. Re-attached
   * whenever the footer is a new element: startup may show a screen first, and the page later.
   */
  private observeFooter(): void {
    const footer = this.querySelector('footer[slot="footer"]')
    if (footer === this.observedFooter) return
    this.footerObserver?.disconnect()
    this.footerObserver = undefined
    this.observedFooter = footer
    if (footer === null) return
    const root = document.documentElement
    this.footerObserver = new ResizeObserver(() => {
      root.style.setProperty('--app-footer-height', `${footer.getBoundingClientRect().height}px`)
    })
    // The border box, because the height written above is the border box: observing the default
    // content box would miss a change of the footer's own padding (it differs on a phone).
    this.footerObserver.observe(footer, { box: 'border-box' })
  }

  override disconnectedCallback(): void {
    this.stopResendTicker()
    this.footerObserver?.disconnect()
    this.footerObserver = undefined
    this.observedFooter = null
    document.documentElement.style.removeProperty('--app-footer-height')
    window.removeEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.removeEventListener(PROJECT_DATA_CHANGED, this.onProjectDataChanged)
    window.removeEventListener(BACKFILL_WANTED, this.onBackfillWanted)
    this.stopBackfill()
    // Replication is ended by the projects controller, which is disconnected with the shell.
    this.tokenRefresher?.stop()
    this.tokenRefresher = undefined
    window.removeEventListener('hashchange', this.onHashChange)
    this.removeEventListener('click', this.onLinkClick, { capture: true })
    this.stopWatchingNetwork?.()
    this.stopWatchingNetwork = undefined
    super.disconnectedCallback()
  }

  /**
   * Takes the waiting update.
   *
   * The reload is the point: a new worker controlling an old page does not change the
   * JavaScript already running in it. `updates.ts` owns the sequencing, including the case
   * where the worker never answers.
   */
  private onTakeUpdate(): void {
    const waiting = this.updateReady
    if (waiting === undefined) return

    const take =
      this.takeUpdate ??
      ((worker: ServiceWorker) =>
        applyUpdate(worker, navigator.serviceWorker, () => {
          window.location.reload()
        }))
    take(waiting)
  }

  /**
   * The newer-schema notice's Update (#373): the waiting update if there is one, otherwise a
   * reload, which fetches the newest deployed shell because it is served network-first.
   */
  private readonly onUpdateForSchema = (): void => {
    if (this.updateReady !== undefined) this.onTakeUpdate()
    else (this.reloadPage ?? (() => window.location.reload()))()
  }

  /** Advances the preference one step around light → dark → system → light. */
  private cycleScheme(): void {
    const currentIndex = SCHEME_CYCLE.indexOf(this.schemePreference)
    const next = SCHEME_CYCLE[(currentIndex + 1) % SCHEME_CYCLE.length] as SchemePreference

    writePreference(() => localStorage, next)
    this.schemePreference = next

    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
    applyScheme(document.documentElement, resolveScheme(next, prefersDark))
  }

  /**
   * The accessible label for the scheme toggle, describing what the *next* activation will
   * select rather than the state it is in now - the icon already shows the current state, so
   * naming it again in the label would be redundant, not additionally informative.
   */
  private schemeToggleLabel(): string {
    const currentIndex = SCHEME_CYCLE.indexOf(this.schemePreference)
    const next = SCHEME_CYCLE[(currentIndex + 1) % SCHEME_CYCLE.length] as SchemePreference
    switch (next) {
      case 'light':
        return msg('Switch to light scheme')
      case 'dark':
        return msg('Switch to dark scheme')
      case 'system':
        return msg('Switch to system scheme')
    }
  }

  /** The projects page, given the shell's state and its replication. See {@link ViewHost}. */
  renderProjects(): TemplateResult {
    return html`<projects-view
      .input=${this.projects.input()}
      .sync=${this.projects.sync}
      .refresh=${this.refreshFromPage}
      .upgrade=${this.onUpgradeFromPage}
    ></projects-view>`
  }

  /**
   * The account page: the cached profile's email, plan and limits, read as the header reads
   * them, the published plan matrix for the plans it lists (#263, ADR 0020), and the Stripe
   * offer and subscription with the calls that buy and manage one (#263, phase 2).
   */
  renderAccount(): TemplateResult {
    return html`<account-view
      .api=${this.signInMethodsApi ?? signInMethodsClient()}
      .passkeySupport=${this.passkeySupport}
      .email=${this.projects.facts?.email}
      .plan=${this.projects.facts?.plan}
      .projectLimit=${this.projects.facts?.reportedLimit}
      .planProjectLimit=${this.projects.facts?.reportedPlanLimit}
      .loadPlans=${this.loadAccountPlans}
      .online=${this.online}
      .session=${this.session}
      .offer=${this.billingOffer}
      .billing=${this.projects.facts?.billing}
      .accountState=${this.projects.facts?.accountState}
      .billingActions=${this.billingActions}
      .redirect=${this.redirect ?? ((url: string) => window.location.assign(url))}
      .billingReturn=${this.billingReturn}
    ></account-view>`
  }

  /**
   * The account page's matrix load: the upgrade dialog's ladder (the cache's answer first, the
   * server's correction behind it, see {@link loadPlanMatrix}). The shell's own copy is corrected
   * on the way past, so an upgrade dialog opened later starts from the same answer.
   *
   * The profile is reread behind the matrix when signed in: the page's legacy-plan line compares
   * the profile's two limits, and `GET /profile` recomputes `planProjectLimit` on every answer
   * (ADR 0020) — a fresh matrix beside a stale cached limit would say the wrong thing until the
   * next startup. The limits keep coming from the profile alone; nothing parses the matrix's
   * display values. `rereadProfile` never throws, so offline the cached pair stands, coherent.
   */
  private loadAccountPlans = async (onMatrix: (matrix: PlanMatrix) => void): Promise<void> => {
    await resolvePlanMatrix(
      this.plans ?? plansClient(),
      (this.projectStore ?? localProjectDefaults).cache(),
      (matrix, limits) => {
        this.planMatrix = matrix
        this.planLimits = limits
        onMatrix(matrix)
      },
    )
    if (this.session === 'signed-in') await this.rereadProfile()
  }

  /** The name the status bar announces, which is the open project's. See {@link ViewHost}. */
  projectName(): string {
    return this.projects.currentSync()?.name ?? ''
  }

  /** The page's `refresh`: the list fetched again, then everything re-read. */
  private refreshFromPage = (): Promise<void> => this.projects.refresh(true)

  /**
   * Starts replicating this account's projects, and follows the profile's locale.
   *
   * Both are deliberately fire-and-forget. Every view works from the local database, so holding
   * the interface back on either would delay everything to improve something that is already
   * correct - which is the same trade the locale and the scheme make at startup.
   *
   * The manager is built at once, before the list arrives: the projects page needs it to push
   * and hold while promoting and removing, and what it replicates comes from the index, which is
   * already here. A list that cannot be fetched is not reported. There is nothing the reader can
   * do about it and nothing they lose by it: the remembered list stands in, and "Sync pending"
   * in the status bar is what replication resuming later looks like.
   */
  private startSyncing(): void {
    // Found by review. The locale callback outlives this call: somebody who signs out while it
    // is in flight would otherwise get a locale from the account they have left. The same
    // generation guards the list request and replication, inside the controller.
    const generation = this.projects.generation

    void (this.followLocale ?? followProfileLocale)(
      (locale) => {
        if (!this.projects.isCurrent(generation)) return
        void activateLocale(negotiateLocale(locale as never, navigator.languages))
      },
      () => {
        // The fetched profile is in the cache: the email and the plan are read again.
        if (this.projects.isCurrent(generation)) void this.projects.refresh(false)
      },
    )
    this.projects.start()
  }

  /** Whether startup has opened the application; see `ProjectsHost.startupOpen`. */
  get startupOpen(): boolean {
    return this.startup?.kind === 'open'
  }

  /** The projects: their facts, the open project, and replication. */
  private readonly projects = new ProjectsController(this)

  private onDismissSessionEnded = (): void => {
    this.sessionEndedNotice = false
  }

  private onAskSignOut = (): void => {
    this.signOutAttempt += 1
    this.signingOut = { step: 'ask', pushing: false }
  }

  private onCancelSignOut = (): void => {
    // Moves the attempt on, so pushes still running for the one cancelled sign out nobody.
    this.signOutAttempt += 1
    this.signingOut = undefined
  }

  /** The header's "Sign in": opens the method chooser (the Google redirect moved inside). */
  private onSignIn = (): void => {
    this.signInNotice = ''
    this.signingIn = this.chooserStep()
    // Not awaited: the chooser opens at once with what is already known and is corrected when
    // the deployment's answer lands. Single-flight like the plan matrix: a close-and-reopen
    // joins the read in flight instead of racing a second one.
    if (this.signInMethodsLoad === undefined) this.signInMethodsLoad = this.loadSignInMethods()
  }

  /** The deployment's `/auth/methods` answer, once one was readable. Kept across closes. */
  private signInMethods: AuthMethods | undefined

  /** The one methods read in flight; see {@link onSignIn}. */
  private signInMethodsLoad: Promise<void> | undefined

  /** What the chooser offers: the deployment's answer when heard, today's optimism otherwise. */
  private chooserStep(): SignInStep {
    const methods = this.signInMethods
    return {
      step: 'chooser',
      google: methods?.google ?? true,
      // Never without a readable answer: the button is a full-page navigation that cannot hide
      // behind a 404 the way the email option's fetch does.
      github: methods?.github ?? false,
      // The 404-hiding stays as belt and braces for the in-between deployments.
      email: (methods?.email ?? true) && !this.emailUnavailable,
      // Both halves are required: the deployment serves passkeys (a readable answer only) and
      // this browser can run the ceremony. Either alone would offer a button that cannot work.
      passkey: (methods?.passkeys ?? false) && this.passkeySupport(),
    }
  }

  /**
   * Reads the methods and corrects the open chooser. The answer is kept either way — it is the
   * deployment's, not the dialog's. The step check is the whole gate: a closed dialog has no
   * step and stays closed, while *any* open chooser reflects the answer, whichever attempt
   * opened it — a reopen joins the read in flight, and an attempt comparison would hand that
   * reopened chooser a stale method list until yet another open.
   */
  private async loadSignInMethods(): Promise<void> {
    try {
      const methods = await (this.authMethods ?? authMethodsClient()).read()
      if (methods === undefined) return
      this.signInMethods = methods
      if (this.signingIn?.step === 'chooser') this.signingIn = this.chooserStep()
    } finally {
      this.signInMethodsLoad = undefined
    }
  }

  /** A 404 from start hid the email option; the chooser stays Google-only for this session. */
  private emailUnavailable = false

  /** The challenge the mailed code belongs to, with the address it went to, held for resend. */
  private signInChallenge: { id: string; email: string } | undefined

  /**
   * Counts closures and steps back, so an answer that arrives after the dialog closed or the
   * reader left the step changes nothing — the #224 `waitlistChanges` pattern.
   */
  private signInAttempt = 0

  /** One start and one verify at a time: `wa-complete` plus a click must not send two. */
  private sendingCode = false
  private verifyingCode = false

  /** Ticks the resend cooldown down once a second; cleared with the dialog and on disconnect. */
  private resendTicker: ReturnType<typeof setInterval> | undefined

  private stopResendTicker(): void {
    if (this.resendTicker !== undefined) clearInterval(this.resendTicker)
    this.resendTicker = undefined
  }

  private startResendCountdown(): void {
    this.stopResendTicker()
    this.resendTicker = setInterval(() => {
      if (this.signingIn?.step !== 'code' || this.signingIn.resendWaitSeconds <= 0) {
        this.stopResendTicker()
        return
      }
      this.signingIn = {
        ...this.signingIn,
        resendWaitSeconds: this.signingIn.resendWaitSeconds - 1,
      }
    }, 1000)
  }

  private closeSignIn(): void {
    this.signInAttempt += 1
    this.signingIn = undefined
    this.signInNotice = ''
    this.signInChallenge = undefined
    this.stopResendTicker()
  }

  /** What the sign-in dialog calls back with; the state it reads is this component's. */
  private readonly signInActions: SignInActions = {
    onGoogle: () => {
      // The redirect leaves the page; the dialog closes first so it is not what the browser's
      // Back button returns to.
      this.closeSignIn()
      ;(this.signIn ?? beginSignIn)()
    },
    onGitHub: () => {
      // Closed before the redirect for the same reason as Google's.
      this.closeSignIn()
      ;(this.signInGitHub ?? beginGitHubSignIn)()
    },
    onPasskey: () => void this.signInWithPasskey(),
    onEmail: () => {
      this.signInNotice = ''
      this.signingIn = { step: 'email', busy: false }
    },
    onSendCode: (email) => void this.sendSignInCode(email),
    onVerify: (code) => void this.verifySignInCode(code),
    onResend: () => {
      const step = this.signingIn
      if (step?.step === 'code' && step.resendWaitSeconds <= 0)
        void this.sendSignInCode(this.signInChallenge?.email ?? step.email)
    },
    onBack: () => {
      this.signInAttempt += 1
      this.stopResendTicker()
      this.signInChallenge = undefined
      this.signInNotice = ''
      // Through the derivation, so a methods answer heard mid-flow reaches the chooser here.
      this.signingIn = this.chooserStep()
    },
    onClose: () => this.closeSignIn(),
  }

  /** How long resend waits, matching the server's three-codes-per-fifteen-minutes limit. */
  private static readonly RESEND_WAIT_SECONDS = 60

  /**
   * Asks for a code. The address goes to the client and nowhere else — not into a notice, not
   * into a log; the outcomes carry none of it back.
   */
  private async sendSignInCode(email: string): Promise<void> {
    if (this.sendingCode || this.signingIn === undefined) return
    this.sendingCode = true
    const attempt = this.signInAttempt
    if (this.signingIn.step === 'email') this.signingIn = { step: 'email', busy: true }
    let outcome: StartOutcome
    try {
      outcome = await (this.emailAuth ?? emailSignInClient()).start(email, getLocale())
    } finally {
      this.sendingCode = false
    }
    // The dialog closed or the reader stepped back while this was in flight: say nothing.
    if (attempt !== this.signInAttempt) return

    switch (outcome.kind) {
      case 'challenge':
        this.signInChallenge = { id: outcome.challenge, email }
        this.signInNotice = ''
        this.signingIn = {
          step: 'code',
          email,
          busy: false,
          resendWaitSeconds: AppShell.RESEND_WAIT_SECONDS,
        }
        this.startResendCountdown()
        return
      case 'unavailable':
        // This deployment has no email sign-in: the option hides for the session, Google stays.
        this.emailUnavailable = true
        this.signInNotice = msg('Email sign-in is not available yet.')
        this.signingIn = this.chooserStep()
        return
      case 'refused':
        this.signInNotice = msg('That does not look like an email address.')
        this.signingIn = this.afterSendStep()
        return
      case 'throttled':
        this.signInNotice = msg('Too many codes requested. Please wait a few minutes.')
        this.signingIn = this.afterSendStep()
        return
      case 'unreachable':
        this.signInNotice = msg('The sign-in service could not be reached. Please try again.')
        this.signingIn = this.afterSendStep()
        return
    }
  }

  /** Where a failed send leaves the reader: the code step for a resend, the address otherwise. */
  private afterSendStep(): SignInStep {
    return this.signingIn?.step === 'code'
      ? { ...this.signingIn, busy: false }
      : { step: 'email', busy: false }
  }

  /**
   * Verifies the typed code. On success the client already holds both tokens, so the ordinary
   * `refreshed` transition does the rest — session, replication, backfill — and the running
   * refresher takes over before expiry, since the stored refresh token is now this session's.
   */
  private async verifySignInCode(code: string): Promise<void> {
    const challenge = this.signInChallenge
    if (challenge === undefined || this.verifyingCode) return
    // The contract takes exactly six digits; a shorter code (Sign in pressed early) earns the
    // same words a wrong one would, without a request the server could only 400.
    if (!/^[0-9]{6}$/.test(code)) {
      this.signInNotice = msg("That code didn't work. It may have expired — request a new one.")
      return
    }
    this.verifyingCode = true
    const attempt = this.signInAttempt
    if (this.signingIn?.step === 'code') this.signingIn = { ...this.signingIn, busy: true }
    let outcome: VerifyOutcome
    try {
      outcome = await (this.emailAuth ?? emailSignInClient()).complete(challenge.id, code)
    } finally {
      this.verifyingCode = false
    }

    if (outcome.kind === 'signed-in') {
      this.commitSignIn(attempt)
      return
    }
    if (attempt !== this.signInAttempt) return

    switch (outcome.kind) {
      case 'failed':
        // One wording for every refusal, as the contract answers: wrong, expired, consumed and
        // unknown are indistinguishable by design.
        this.signInNotice = msg("That code didn't work. It may have expired — request a new one.")
        if (this.signingIn?.step === 'code') this.signingIn = { ...this.signingIn, busy: false }
        ;(this.querySelector('[data-code-input]') as { clear?: () => void } | null)?.clear?.()
        return
      case 'unreachable':
        this.signInNotice = msg('The sign-in service could not be reached. Please try again.')
        if (this.signingIn?.step === 'code') this.signingIn = { ...this.signingIn, busy: false }
        return
    }
  }

  /**
   * The tail every successful sign-in shares. Committed whether or not the dialog is still open:
   * the client already holds the access token and stored the refresh token, and a header still
   * offering "Sign in" over live credentials would be a lie the next reload exposes. Only the
   * dialog-local words are gated by the attempt counter.
   */
  private commitSignIn(attempt: number): void {
    if (attempt === this.signInAttempt) this.closeSignIn()
    // The dialog's status region is gone; the shell's own live region says it instead.
    this.announcement = msg('Signed in.')
    // The refresher answered `signed-out` at startup and armed nothing more. Started afresh,
    // its first exchange presents the just-stored refresh token, answers `refreshed`, and the
    // ordinary transition does the rest — session, replication, backfill, and the next
    // refresh scheduled before expiry. Faking the outcome here instead would flip the session
    // and then let the 300-second token die unrefreshed.
    this.tokenRefresher?.stop()
    this.tokenRefresher = (this.refresher ?? startRealRefresher)((heard) =>
      this.onTokenOutcome(heard),
    )
  }

  /** One ceremony at a time: a double click must not open two browser prompts. */
  private passkeyInFlight = false

  /**
   * Runs the passkey ceremony from the chooser. The step stays the chooser throughout; outcomes
   * are applied only while it still is, so an answer arriving after the reader moved on or closed
   * the dialog says nothing. `dismissed` is the reader's own choice and earns silence.
   */
  private async signInWithPasskey(): Promise<void> {
    if (this.passkeyInFlight || this.signingIn?.step !== 'chooser') return
    this.passkeyInFlight = true
    const attempt = this.signInAttempt
    this.signInNotice = ''
    let outcome: PasskeySignInOutcome
    try {
      // Built here, not at construction: the real factory touches the local database and
      // `navigator.credentials`, which a shell that never offers a passkey must not.
      outcome = await (this.passkeyAuth ?? passkeyAuthClient()).signIn()
    } finally {
      this.passkeyInFlight = false
    }

    if (outcome.kind === 'signed-in') {
      this.commitSignIn(attempt)
      return
    }
    if (attempt !== this.signInAttempt || this.signingIn?.step !== 'chooser') return

    switch (outcome.kind) {
      case 'dismissed':
        return
      case 'failed':
        // The service answered and refused (a 401): it was reachable, so it is not said to be down.
        this.signInNotice = msg('That did not work. Please try again.')
        return
      case 'unavailable':
      case 'unreachable':
        this.signInNotice = msg('The sign-in service could not be reached. Please try again.')
        return
    }
  }

  /** Counts sign-out dialogs, so a push that outlives its dialog (cancelled) signs nobody out. */
  private signOutAttempt = 0

  /** The first step's "also remove projects stored only on this device", kept for the second. */
  private removeLocalProjects = false

  /**
   * The first step confirmed: every synchronized copy is pushed (ruling C-R10), and the sign-out
   * goes ahead only if all of them got through. Otherwise the dialog names the ones that did not
   * and waits for a second, explicit confirm — or a cancel, which leaves everything as it was.
   *
   * The busy registry is held throughout (`project-busy.ts`): a refresh landing now (the
   * profile, a reconnection) must not reopen a copy about to be destroyed or hand replication a
   * list of its own.
   */
  private onSignOut = async (): Promise<void> => {
    const box = this.querySelector('[data-remove-local]') as { checked?: boolean } | null
    this.removeLocalProjects = box?.checked === true
    const attempt = this.signOutAttempt
    this.signingOut = { step: 'ask', pushing: true }
    const end = beginProjectAction()
    let signedOut = false
    try {
      const check = await this.projects.unpushedCopies()
      if (attempt !== this.signOutAttempt) return
      if (check.names.length > 0 || check.unreadable) {
        this.signingOut = { step: 'unpushed', names: check.names, unreadable: check.unreadable }
        return
      }
      await this.signOut()
      signedOut = true
    } finally {
      end()
    }
    if (signedOut) await this.afterSignOut()
  }

  /** The second step confirmed: signs out although the named copies were not pushed. */
  private onSignOutUnpushed = async (): Promise<void> => {
    const end = beginProjectAction()
    try {
      await this.signOut()
    } finally {
      end()
    }
    await this.afterSignOut()
  }

  /** Ends the session and removes what the account put on this browser. Run while held busy. */
  private async signOut(): Promise<void> {
    this.signingOut = undefined

    // The state is set whatever happened, because `signOut` never throws and always leaves the
    // browser signed out: it forgets the token first, unconditionally, and every later step is
    // attempted regardless of the ones before it. Leaving the button saying "Sign out" after
    // that would be the interface disagreeing with itself.
    // Before the sign-out, not after. Replication holds an access token and a live connection
    // to a database this browser is about to be told it may not read; leaving it running would
    // mean requests going out on behalf of somebody who has just left.
    //
    // The generation moves first of all, so a startup still in flight cannot finish into the
    // session that is ending - stopping what is running says nothing about what is about to
    // start.
    this.projects.end()
    this.endingSession = true
    this.stopBackfill()
    // Stopped before the sign-out runs, so a refresh in flight cannot re-store a token that the
    // sign-out is about to forget.
    this.tokenRefresher?.stop()
    this.tokenRefresher = undefined

    try {
      // A default project being made (#389) is waited for, so it exists before what this
      // account put here is removed, and goes with it if asked.
      await this.projects.defaultProjectSettled()
      await (this.signOutOf ?? endSession)(this.removeLocalProjects)
      this.session = 'signed-out'
    } finally {
      // Cleared only once the session reads `signed-out`, which every trigger site checks.
      this.endingSession = false
    }
  }

  /**
   * Back to a project that is certainly here, once the busy registry is let go (an apply while
   * it is held is skipped). The account's copies are gone from this browser, so the open project
   * falls back to the first local one (or a freshly adopted catalogue); leaving the views on a
   * destroyed copy would show an empty list that looks exactly like having lost everything.
   *
   * Then to the landing page. The page signing out started on (the account, a synced project's
   * devices) is about what the account had, and that is gone. Through the address, not
   * `follow`, so it is an ordinary navigation: the leave guard still asks if a view holds input.
   */
  private async afterSignOut(): Promise<void> {
    // Taken before the refresh: a navigation the person makes while it runs (a link, Back)
    // is theirs to keep, so the redirect applies only to the page sign-out finished on.
    const signedOutOn = window.location.hash
    await this.projects.refresh(false)
    const stayed = samePage(window.location.hash, signedOutOn)
    if (stayed && !samePage(signedOutOn, '#/')) window.location.hash = '#/'
    // Decided again from what is left (ADR 0024): a browser that still knows its user (its
    // local-only projects stayed) keeps the application with a sign-in prompt; one that does
    // not shows the sign-in screen.
    this.startupFacts = await this.readStartupFacts()
    this.startupGeneration += 1
    await this.runProbe()
  }

  /** Whether the status bar says "Sign-in pending": a known user, out of session, out of reach. */
  private signInPending(): boolean {
    return this.startup?.kind === 'open' && this.startup.pending && this.session !== 'signed-in'
  }

  /**
   * The address the header and drawer name: the cached profile's; out of session, else the
   * stored token's (ADR 0024). A signed-in session is named by its profile alone: the token
   * read at startup may be someone else's, who signed in here before.
   */
  private knownEmail(): string | undefined {
    const profile = this.projects.facts?.email
    if (this.session === 'signed-in') return profile
    return profile ?? this.startupFacts?.user?.email
  }

  /**
   * Refresh: the project list, a pull of the open project, and the views re-read. See
   * `ProjectsController.refreshNow`. Never throws: every step there is best effort.
   */
  private onRefresh = async (): Promise<void> => {
    if (this.refreshing) return
    this.refreshing = true
    try {
      await this.projects.refreshNow()
    } finally {
      this.refreshing = false
    }
  }

  private onUpgrade = (): void => {
    this.waitlistProblem = undefined
    this.waitlistLeft = false
    this.upgrading = true
    // Not awaited: the dialog opens at once with whatever is already here, and the comparison
    // follows — first the cache's answer, then the server's correction. Single-flight: closing
    // does not cancel the load, so a close-and-reopen joins the one in flight instead of racing
    // a second fetch whose older answer could land last, in the cache and on the open dialog
    // alike.
    if (this.planMatrixLoad === undefined) this.planMatrixLoad = this.loadPlanMatrix()
  }

  /**
   * A locked slot's "Upgrade to unlock" (#388): the header Upgrade's path, whichever it is now —
   * the account page, where Subscribe starts Checkout, when a plan above is for sale; the
   * waitlist dialog otherwise. The slot is remembered so the dialog's close gives focus back to
   * it rather than to the header (WCAG 2.4.3).
   */
  private onUpgradeFromPage = (opener: HTMLElement): void => {
    if (this.subscribes()) {
      window.location.hash = '#/account'
      return
    }
    this.upgradeOpener = opener
    this.onUpgrade()
  }

  /** The control outside the header that opened the upgrade dialog, if one did. */
  private upgradeOpener: HTMLElement | undefined

  /** The one matrix load in flight; see {@link onUpgrade}. */
  private planMatrixLoad: Promise<void> | undefined

  /**
   * Loads the plan matrix for the comparison: the cache's answer immediately, the server's
   * correction behind it. No sign-out guard, unlike `rereadProfile`: the matrix is public and
   * the same for every account, so a late answer is at worst a moment stale, never somebody
   * else's data. A device that has heard neither keeps what it already shows — the matrix a
   * previous open fetched, or `undefined`, which renders the built-in tables.
   */
  private async loadPlanMatrix(): Promise<void> {
    try {
      await resolvePlanMatrix(
        this.plans ?? plansClient(),
        (this.projectStore ?? localProjectDefaults).cache(),
        (matrix, limits) => {
          this.planMatrix = matrix
          this.planLimits = limits
        },
      )
    } catch {
      // Only opening the store can still throw here (IndexedDB unusable): `resolvePlanMatrix`
      // absorbs its own failures. Nobody awaits this load, so the page keeps what it shows.
    } finally {
      this.planMatrixLoad = undefined
    }
  }

  private onCloseUpgrade = (): void => {
    this.upgrading = false
    this.waitlistProblem = undefined
    this.waitlistLeft = false
  }

  private onJoinWaitlist = (plan: Plan): void => {
    void this.changeWaitlist((api) => api.join(plan), false)
  }

  private onLeaveWaitlist = (): void => {
    void this.changeWaitlist((api) => api.leave(), true)
  }

  /**
   * Sends one waitlist change, then caches the profile the server answered with and re-reads the
   * facts, so the dialog shows what the server now holds. The cache is what the dialog reads, and
   * offline it is all there is.
   *
   * One change at a time: a second click before the first answers is ignored here, and not only
   * by the disabled buttons, which update a render later than a quick second click arrives.
   *
   * @param leaving whether the change leaves the waitlist, which is said aloud once it lands
   */
  private async changeWaitlist(
    change: (api: WaitlistApi) => Promise<WaitlistOutcome>,
    leaving: boolean,
  ): Promise<void> {
    if (this.waitlistBusy) return
    this.waitlistBusy = true
    this.waitlistProblem = undefined
    this.waitlistLeft = false
    this.waitlistChanges += 1
    // As in `startSyncing`: an answer arriving after a sign-out belongs to the account that left,
    // and must not be cached for whoever comes next.
    const generation = this.projects.generation
    try {
      const outcome = await change(this.waitlist ?? waitlistClient())
      if (this.projects.isCurrent(generation)) await this.settleWaitlist(outcome, leaving)
    } finally {
      this.waitlistBusy = false
    }
    // Every outcome, a problem included: the clicked button was disabled on the way and dropped
    // focus to the page behind the dialog.
    await this.updateComplete
    const dialog = this.querySelector('[data-upgrade-dialog]')
    if (dialog !== null) await focusWaitlist(dialog)
  }

  /** Shows what a waitlist change came to: the problem, or the profile the server now holds. */
  private async settleWaitlist(outcome: WaitlistOutcome, leaving: boolean): Promise<void> {
    if (outcome.kind !== 'done') {
      this.waitlistProblem = outcome.kind
      // The server holds a plan this device's cache does not: "Your plan" is out of date. Not
      // awaited, so the problem shows at once and the correction follows.
      if (outcome.kind === 'already-on-plan') void this.rereadProfile()
      return
    }
    // The dialog reads the cache. A cache that refuses the write leaves the server right and
    // this device showing the old state, so the reader is told rather than left to wonder
    // (ruling R12). Nothing from the profile goes into the notice or a log.
    try {
      await (this.projectStore ?? localProjectDefaults)
        .cache()
        .writeProfile(cachedProfileOf(outcome.profile, new Date().toISOString()))
    } catch {
      this.waitlistProblem = 'not-stored'
      return
    }
    // While leaving, the refresh below renders before it resolves, and that render can close the
    // dialog (`willUpdate`). Set first, so the announcement arrives in that same render rather
    // than after it: on a slow machine the dialog was gone and the region still empty (#369 CI).
    this.leavingWaitlist = leaving
    try {
      await this.projects.refresh(false)
    } finally {
      this.leavingWaitlist = false
    }
    if (!leaving) return
    // Leaving a request for the top plan takes the Upgrade button away (ruling R3), and
    // `willUpdate` closes the dialog with it. Its status region goes too, so the shell's own
    // live region says what happened. Otherwise the dialog stays, and its own region says it.
    if (offersUpgrade(this.upgradeFacts())) this.waitlistLeft = true
    else this.announcement = leftWaitlistText()
  }

  /**
   * Fetches the profile again and caches it, then re-reads the facts, as startup does
   * (`resolveProfileLocale`). Never throws: offline, or with the cache refusing, the problem the
   * dialog already shows stands, and nothing from the profile goes into a log.
   */
  private async rereadProfile(): Promise<void> {
    // Dropped if the account signed out meanwhile, or if a later change landed: its answer is
    // newer than this read's, and writing this one over it would undo it.
    const generation = this.projects.generation
    const change = this.waitlistChanges
    const overtaken = () => !this.projects.isCurrent(generation) || change !== this.waitlistChanges
    try {
      const fresh = await (this.readProfile ?? (() => profile().read()))()
      if (fresh === undefined || overtaken()) return
      await (this.projectStore ?? localProjectDefaults)
        .cache()
        .writeProfile(cachedProfileOf(fresh, new Date().toISOString()))
      await this.projects.refresh(false)
    } catch {
      // The cached plan stays; the next startup or profile refresh corrects it.
    }
  }

  /** The public website, its privacy notice and its terms. */
  private renderSiteLinks(): TemplateResult {
    return html`
      <a href="${WEBSITE}/">${msg('About Matter Manager')}</a>
      <a href="${WEBSITE}/privacy">${msg('Privacy')}</a>
      <a href="${WEBSITE}/tos">${msg('Terms')}</a>
    `
  }

  override render() {
    if (this.startup === undefined) return html``
    const screen = renderStartupScreen(this.startup, {
      brandMark,
      step: this.signingIn ?? this.chooserStep(),
      notice:
        this.startup.kind === 'sign-in' && !this.startup.busy ? this.signInNotice : this.gateNotice,
      online: this.online,
      actions: this.signInActions,
      onRetry: this.onRetryStartup,
      retrying: this.retryingStartup,
      siteLinks: this.renderSiteLinks(),
    })
    if (screen !== undefined) return screen

    const match = matchRoute(this.hash, this.routes ?? ROUTES)

    return html`
      <wa-page>
        <header slot="header" class="wa-split wa-gap-s app-header">
          <div class="wa-cluster wa-gap-xs app-header-title">
            <wa-button data-toggle-nav appearance="plain" size="s" class="wa-mobile-only">
              <wa-icon name="bars" label=${msg('Menu')}></wa-icon>
            </wa-button>
            <!-- The mark carries the accessible name. On a phone it stands alone: the written name
                 next to it would push the header actions onto a second row at 360-390px. On wider
                 screens the name is shown too, hidden from assistive technology so it is not
                 announced twice. -->
            <img class="app-brand-mark" src=${brandMark} alt=${msg('Matter Manager')} />
            <strong class="wa-desktop-only" aria-hidden="true">${msg('Matter Manager')}</strong>
          </div>
          <div class="wa-cluster wa-gap-xs app-header-actions">
            <!-- Before Upgrade: fetches the project list, pulls the open project and re-reads
                 the page. Shown signed out and offline too, where it re-reads what this device
                 holds. -->
            <wa-button
              data-refresh
              appearance="plain"
              size="s"
              ?loading=${this.refreshing}
              @click=${this.onRefresh}
            >
              <wa-icon name="arrows-rotate" label=${msg('Refresh')}></wa-icon>
            </wa-button>
            ${
              this.complimentary()
                ? ''
                : renderUpgrade(
                    {
                      plan: this.projects.facts?.plan ?? DEFAULT_PLAN,
                      session: this.session,
                      online: this.online,
                      cachedAccount: this.projects.facts?.email !== undefined,
                      request: this.projects.facts?.request,
                      busy: this.waitlistBusy,
                      problem: this.waitlistProblem,
                      left: this.waitlistLeft,
                    },
                    this.planMatrix,
                    this.upgrading,
                    this.onUpgrade,
                    this.onCloseUpgrade,
                    {
                      onJoin: this.onJoinWaitlist,
                      onLeave: this.onLeaveWaitlist,
                      onSignIn: this.onSignIn,
                    },
                    this.subscribes(),
                  )
            }
            <wa-button data-scheme-toggle appearance="plain" size="s" @click=${this.cycleScheme}>
              <wa-icon
                name=${SCHEME_ICON[this.schemePreference]}
                label=${this.schemeToggleLabel()}
              ></wa-icon>
            </wa-button>
            ${renderAccount(this.session, this.knownEmail(), this.online, this.onSignIn)}
            ${
              // Beside the upgrade dialog's render: presence in the template is the state. Gone
              // once the session is in, whichever path answered it.
              this.signingIn !== undefined && this.session !== 'signed-in'
                ? renderSignInDialog(
                    this.signingIn,
                    this.signInNotice,
                    this.online,
                    this.signInActions,
                  )
                : ''
            }
          </div>
        </header>

        <nav slot="navigation" class="wa-stack wa-gap-2xs app-nav">
          ${NAV_ROUTES.filter(
            // The account page is about the session, so it is offered only while there is one.
            (route) => route.view !== 'account' || this.session === 'signed-in',
          ).map(
            (route) => html`
              <a
                href="#${route.path}"
                class="wa-cluster wa-gap-s"
                data-drawer="close"
                aria-current=${match?.route === route ? 'page' : 'false'}
              >
                <wa-icon name=${route.icon ?? ''}></wa-icon>
                ${route.label?.()}
              </a>
            `,
          )}
          ${
            // The header has no room for the account at phone width, so the drawer carries it,
            // beside the sign-out it belongs with.
            (this.session === 'signed-in' || this.session === 'offline-held') &&
            this.knownEmail() !== undefined
              ? html`<span data-nav-email class="wa-mobile-only app-nav-email">
                  ${this.knownEmail()}
                </span>`
              : ''
          }
          ${renderSignOut(this.session, this.onAskSignOut)}
        </nav>
        <!-- The website's links at phone width, where the footer holds only the status bar: in
             the drawer, which every view has. On desktop they are in the footer instead. -->
        <div slot="navigation-footer" class="wa-mobile-only wa-cluster wa-gap-m app-site-links">
          ${this.renderSiteLinks()}
        </div>
        ${renderSignOutConfirmation(this.signingOut, {
          onCancel: this.onCancelSignOut,
          onConfirm: this.onSignOut,
          onConfirmUnpushed: this.onSignOutUnpushed,
        })}

        <main class="wa-stack wa-gap-m app-main">
          <!-- Offered, never applied by itself. Reloading out from under someone mid-form is
               how an update becomes something that happened to them. -->
          ${
            this.updateReady === undefined
              ? ''
              : html`
                  <wa-callout variant="brand" data-update-available>
                    <wa-icon slot="icon" name="arrows-rotate"></wa-icon>
                    <div class="wa-split wa-gap-m">
                      <span>${msg('A new version of Matter Manager is ready.')}</span>
                      <wa-button data-take-update size="s" @click=${this.onTakeUpdate}>
                        ${msg('Reload')}
                      </wa-button>
                    </div>
                  </wa-callout>
                `
          }
          ${projectNeedsUpdate() ? renderNewerSchemaNotice(this.onUpdateForSchema) : ''}
          ${
            this.sessionEndedNotice
              ? html`<wa-callout variant="warning" data-session-ended>
                  <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                  <div class="wa-split wa-gap-m">
                    <span>${msg('Your session has ended. Please sign in again.')}</span>
                    <div class="wa-cluster wa-gap-xs">
                      ${
                        this.online
                          ? html`<wa-button data-session-ended-sign-in size="s" variant="brand" @click=${this.onSignIn}>
                              ${msg('Sign in')}
                            </wa-button>`
                          : ''
                      }
                      <wa-button
                        data-dismiss-session-ended
                        size="s"
                        appearance="plain"
                        @click=${this.onDismissSessionEnded}
                      >
                        ${msg('Dismiss')}
                      </wa-button>
                    </div>
                  </div>
                </wa-callout>`
              : ''
          }
          ${
            // Startup's non-blocking prompt (ADR 0024): legacy data, a busy sign-in service, or
            // a refusal that arrived while the person was in the middle of something. Never a
            // navigation; the view below stays exactly as it was.
            this.startup.kind === 'open' &&
            this.startup.prompt &&
            !this.sessionEndedNotice &&
            this.session !== 'signed-in'
              ? html`<wa-callout variant="brand" data-sign-in-prompt>
                  <wa-icon slot="icon" name="user"></wa-icon>
                  <div class="wa-split wa-gap-m">
                    <span>${msg('Sign in to keep your projects with your account.')}</span>
                    <wa-button data-prompt-sign-in size="s" variant="brand" @click=${this.onSignIn}>
                      ${msg('Sign in')}
                    </wa-button>
                  </div>
                </wa-callout>`
              : ''
          }
          ${
            // The API refuses sign-in for a reason a retry cannot fix: said once, never blocking.
            this.startup.kind === 'open' &&
            this.startup.unavailable !== undefined &&
            this.session !== 'signed-in'
              ? html`<wa-callout variant="warning" data-sign-in-unavailable>
                  <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                  ${unavailableText(this.startup.unavailable)}
                </wa-callout>`
              : ''
          }
          ${this.renderView(match)}
        </main>

        <!-- The status bar and, on desktop, the website's links. Sticky (app.css): the network
             state must always be visible, and offline is the normal state here.

             Google's OAuth review expects the purpose and the privacy policy to be reachable
             from every view, and so does anybody deciding whether to sign in: here on desktop,
             in the drawer's footer at phone width, where one row of status is all the footer
             can spare. -->
        <footer slot="footer" class="wa-split wa-gap-s app-footer">
          <div class="wa-cluster wa-gap-xs" data-status-bar>
            ${renderNetworkStatus(this.online)}
            ${renderSignInPending(this.signInPending())}
            ${renderSyncStatus(this.projects.currentSync())}
            <!-- The one live region: the tags change silently, and only what is worth
                 interrupting for is written here. Always present, so it is registered before
                 the first thing it says. -->
            <span data-status-announcement role="status" class="wa-visually-hidden">
              ${this.announcement}
            </span>
          </div>
          <div class="wa-desktop-only wa-cluster wa-gap-m app-site-links">
            ${this.renderSiteLinks()}
          </div>
        </footer>
      </wa-page>
    `
  }
}

customElements.define('app-shell', AppShell)
