import './project-import.js'
// Rendered by this view and by nothing in the shell, so imported here (#214): it travels in
// this view's lazy chunk rather than in the entry chunk every visitor parses before first paint.
import '@awesome.me/webawesome-pro/dist/components/format-date/format-date.js'
import { msg, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit'
import { isLegacyLimit, type Plan, planOf, planSyncs } from '../../domain/plan.js'
import { type Account, isComplimentary } from '../account-state.js'
import type {
  Billing,
  BillingActions,
  BillingReturn,
  SessionOutcome,
  UndoOutcome,
} from '../billing.js'
import type { CredentialsLike } from '../passkey-signin.js'
import type { PlanMatrix } from '../plans.js'
import type { SessionState } from '../session.js'
import type { Passkey, SignInMethods, SignInMethodsApi } from '../sign-in-methods.js'
import { planName, renderPlanComparison } from '../upgrade-dialog.js'
import {
  type BillingPending,
  type BillingProblem,
  keptText,
  problemOf,
  renderAccountState,
  renderBilling,
} from './account-billing.js'
import { legacyText } from './projects-text.js'

/**
 * How this account signs in: the email and plan, which providers are linked, and the passkeys,
 * which can be added, renamed and deleted here.
 *
 * Light DOM like the other views. The api, the credentials container and the passkey-support
 * test are injected properties (the `settings.ts` seam style): a real authenticator and a real
 * server cannot be made to answer `full` or `signed-out` on demand, and those are the states
 * worth testing.
 *
 * Provider rows are read-only on purpose: linking happens by signing in with the provider, and
 * this page has nothing to add to that. Deleting a passkey needs no confirmation because it is
 * safe by construction — a passkey is only ever added, never the sole way in — and the person
 * can register the device again.
 *
 * Nothing the person's account holds (labels, addresses, ids) is written to a log or an error
 * message; it is only rendered.
 */
export class AccountView extends LitElement {
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    api: { attribute: false },
    credentials: { attribute: false },
    passkeySupport: { attribute: false },
    loadPlans: { attribute: false },
    projectLimit: { attribute: false },
    planProjectLimit: { attribute: false },
    online: { attribute: false },
    offer: { attribute: false },
    billing: { attribute: false },
    accountState: { attribute: false },
    billingActions: { attribute: false },
    redirect: { attribute: false },
    billingReturn: { attribute: false },
    email: {},
    plan: {},
    session: {},
    loaded: { state: true },
    planMatrix: { state: true },
    editing: { state: true },
    busy: { state: true },
    announcement: { state: true },
    billingPending: { state: true },
    billingProblem: { state: true },
  }

  /** The sign-in-methods calls. Injected by the shell; a test binds a stub. */
  declare api: SignInMethodsApi

  /** Where the passkey ceremony runs. Falls back to `navigator.credentials`. */
  declare credentials?: CredentialsLike

  /** Whether this browser can create a passkey; the add button is absent when it cannot. */
  declare passkeySupport: () => boolean

  /** The cached profile's address, as the header reads it. Injected, never fetched here. */
  declare email?: string

  /** The cached profile's plan. */
  declare plan?: Plan

  /**
   * Loads the published plan matrix — the cache's answer first, the server's correction behind
   * it (`resolvePlanMatrix` in `plans.ts`). Injected by the shell, which owns the client and the
   * cache; a view without one shows the absent state. Never hardcoded here: the matrix alone
   * says what each plan includes (ADR 0020).
   */
  declare loadPlans?: (onMatrix: (matrix: PlanMatrix) => void) => Promise<void>

  /** The account's own recorded project limit (the profile's `projectLimit`); `-1` is unlimited. */
  declare projectLimit?: number

  /** What the plan includes today (the profile's `planProjectLimit`); `-1` is unlimited. */
  declare planProjectLimit?: number

  /** The published matrix, once the cache or the server answered. */
  declare planMatrix: PlanMatrix | undefined

  /**
   * What the shell believes about the network, as the status bar shows it. Only its transition
   * to online is acted on — a load that found neither cache nor server is retried then, so the
   * absent state does not outlive the outage that caused it.
   */
  declare online?: boolean

  /**
   * What the shell believes about the session. Optional: a view mounted without it reads once on
   * connect. Why it exists: a reload on this page mounts the view before the token refresher's
   * first exchange, so the connect-time read finds nobody signed in; the view reads again when
   * the session becomes `signed-in`.
   */
  declare session?: SessionState

  /**
   * What the account signs in with. `undefined` until the first read lands, `'signed-out'` when
   * the session is gone, `'unreachable'` when the service could not be asked.
   */
  declare loaded: SignInMethods | 'signed-out' | 'unreachable' | undefined

  /** The id of the passkey whose label is being edited, if any. */
  declare editing: string | undefined

  /** True while a request is in flight, so a second click cannot start a second one. */
  declare busy: boolean

  /** The persistent status region's text. Empty announces nothing. */
  declare announcement: string

  /**
   * The plans the deployment sells (`GET /billing`, #263), as the shell last heard them: the
   * cache's answer, then the server's. `undefined` until heard; empty on a deployment without
   * Stripe, which shows no purchase at all.
   */
  declare offer?: readonly Plan[]

  /** The account's Stripe subscription, from the cached profile. */
  declare billing?: Billing

  /**
   * The account's state (#432), from the cached profile: what the Plan card leads with. Absent
   * from a backend that sends none, and the card is then what it was before.
   */
  declare accountState?: Account

  /**
   * Starts a Checkout, a portal session or a plan-change flow, and takes a scheduled change back.
   * Injected by the shell; a test binds a stub.
   */
  declare billingActions?: BillingActions

  /**
   * Sends the browser to a Stripe page. A top-level navigation, never a fetch: the page stays
   * inside `connect-src 'self'`. Injected by tests, so they never leave the runner.
   */
  declare redirect: (url: string) => void

  /**
   * How the browser came back from Checkout or a Portal plan-change flow, when it just did; the
   * shell reads it off the URL.
   */
  declare billingReturn?: BillingReturn

  /** The billing request on its way, if any. */
  declare billingPending: BillingPending | undefined

  /** Why the last billing request did not reach Stripe, until another is tried. */
  declare billingProblem: BillingProblem | undefined

  constructor() {
    super()
    updateWhenLocaleChanges(this)
    this.passkeySupport = () => typeof PublicKeyCredential !== 'undefined'
    this.busy = false
    this.announcement = ''
    this.redirect = (url) => window.location.assign(url)
  }

  override connectedCallback(): void {
    super.connectedCallback()
    // A view that arrives already signed-in is read by `willUpdate`, so it is not read twice.
    if (this.session !== 'signed-in') void this.refresh()
    this.loadPlanMatrix()
    window.addEventListener('pageshow', this.onPageShow)
  }

  override disconnectedCallback(): void {
    window.removeEventListener('pageshow', this.onPageShow)
    // Ownership ends here, so the pending mark goes with it (see `startBilling`).
    this.billingRuns++
    this.billingPending = undefined
    super.disconnectedCallback()
  }

  /**
   * Back from Stripe without finishing: the browser may restore this page from its back/forward
   * cache exactly as it was left, with the request that redirected still marked pending, which
   * would leave every billing button disabled until a reload. A restored page is no longer
   * leaving, so the buttons come back.
   */
  private onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) this.billingPending = undefined
  }

  /** The one matrix load in flight, so a retry can never race the load it retries. */
  private plansLoad: Promise<void> | undefined

  /**
   * An online transition arrived while a load was pending: one follow-up load is owed once that
   * load settles without a matrix. A boolean, so however many transitions arrive while the same
   * load is pending, at most one follow-up runs.
   */
  private retryQueued = false

  /**
   * Starts one matrix load; with one already on its way, queues the one follow-up instead. The
   * queue exists for a load that started offline and is still pending when connectivity
   * returns: skipping the retry then would leave the absent state standing until a remount.
   * `resolvePlanMatrix` never throws, but what a test injects might; swallowed rather than left
   * as an unhandled rejection (L47), because without a matrix the absent state already says
   * everything there is to say.
   */
  private loadPlanMatrix(): void {
    const load = this.loadPlans
    if (load === undefined) return
    if (this.plansLoad !== undefined) {
      this.retryQueued = true
      return
    }
    this.plansLoad = load((matrix) => {
      this.planMatrix = matrix
    })
      .catch(() => {})
      .finally(() => {
        this.plansLoad = undefined
        const retry = this.retryQueued
        this.retryQueued = false
        // Only while the settled load heard nothing: a matrix on screen needs no follow-up.
        if (retry && this.planMatrix === undefined) this.loadPlanMatrix()
      })
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    // Retry when connectivity returns while the page stays open: the connect-time load may have
    // found neither cache nor server, and nothing else would ever replace the absent state. A
    // transition only — the first update's previous value is `undefined`, so mounting online
    // never loads twice — and only while no matrix is held: one on screen needs no reload.
    if (changed.get('online') === false && this.online === true && this.planMatrix === undefined) {
      this.loadPlanMatrix()
    }
    if (!changed.has('session')) return
    if (this.session === 'signed-in') void this.refresh()
    // `offline-held` is not an end (#215): the session is merely unknown while the server is
    // away, and forgetting would show "signed out" to somebody who is probably signed in.
    else if (this.session !== undefined && this.session !== 'offline-held') this.forget()
  }

  /**
   * Drops everything the ended session loaded and shows the signed-out state. Why bumping
   * `reads`: a read still in flight would otherwise answer after sign-out and put the previous
   * account's methods back on screen.
   */
  private forget(): void {
    this.reads++
    this.billingRuns++
    this.billingPending = undefined
    this.billingProblem = undefined
    this.loaded = 'signed-out'
    this.editing = undefined
    this.announcement = ''
  }

  /** Counts reads, so an answer to an older read never overwrites a newer one. */
  private reads = 0

  /**
   * Counts billing ownership: bumped when the session ends and when the view leaves the page.
   * Why: a session URL that answers after a sign-out is the departed account's Checkout or
   * billing portal, and must not be opened for whoever uses this browser next.
   */
  private billingRuns = 0

  /** Reads the methods and shows what came back. */
  private async refresh(): Promise<void> {
    const read = ++this.reads
    const outcome = await this.api.read()
    if (read !== this.reads) return
    this.loaded = outcome.kind === 'methods' ? outcome.methods : outcome.kind
    if (outcome.kind === 'unreachable')
      this.announcement = msg('That did not work. Please try again.')
  }

  /** The signed-in methods, or undefined in any other state. */
  private get methods(): SignInMethods | undefined {
    return typeof this.loaded === 'object' ? this.loaded : undefined
  }

  /** Where focus goes once the DOM has caught up and no request holds the buttons disabled. */
  private pendingFocus: (() => Element | null | undefined) | undefined

  /**
   * Moves focus after a change. Why deferred: the control that had focus (Save, Cancel, Delete)
   * is removed by the re-render, which would drop focus to `<body>` (WCAG 2.4.3); and while a
   * request is in flight every button is disabled, which cannot take focus, so the move waits
   * for `run` to release the busy flag.
   */
  private focusAfterRender(find: () => Element | null | undefined): void {
    this.pendingFocus = find
    if (!this.busy) void this.flushFocus()
  }

  /** Applies the pending focus move, once the render that follows the latest change is done. */
  private async flushFocus(): Promise<void> {
    await this.updateComplete
    const find = this.pendingFocus
    this.pendingFocus = undefined
    ;(find?.() as HTMLElement | null | undefined)?.focus()
  }

  /** The Rename button of the row for `id`. */
  private renameButton(id: string): Element | null {
    return this.querySelector(`[data-passkey="${CSS.escape(id)}"] [data-rename]`)
  }

  /** Ends editing and returns focus to the row's Rename button. */
  private stopEditing(id: string): void {
    this.editing = undefined
    this.focusAfterRender(() => this.renameButton(id))
  }

  /** Replaces the passkey list, keeping the providers. */
  private setPasskeys(passkeys: Passkey[]): void {
    const methods = this.methods
    if (methods !== undefined) this.loaded = { ...methods, passkeys }
  }

  /** Runs one request with the busy flag held, so the buttons cannot be pressed twice. */
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy) return
    this.busy = true
    this.announcement = ''
    try {
      await action()
    } finally {
      this.busy = false
      if (this.pendingFocus !== undefined) void this.flushFocus()
    }
  }

  /**
   * Registers a passkey. `dismissed` is the person closing the sheet — a choice, so nothing is
   * announced. Why `signed-out` replaces the page rather than announcing: every other control
   * here would fail the same way.
   */
  private onAdd = (): Promise<void> =>
    this.run(async () => {
      const outcome = await this.api.add(this.credentials ?? navigator.credentials)
      switch (outcome.kind) {
        case 'added':
          this.setPasskeys([...(this.methods?.passkeys ?? []), outcome.passkey])
          this.announcement = msg('Passkey added.')
          break
        case 'dismissed':
          break
        case 'full':
          this.announcement = msg('This account has reached its limit of passkeys.')
          break
        case 'signed-out':
          this.loaded = 'signed-out'
          break
        case 'unreachable':
          this.announcement = msg('That did not work. Please try again.')
          break
      }
    })

  /** Commits the label typed into the inline input. An empty label is ignored. */
  private commitRename = (passkey: Passkey, input: { value: string }): Promise<void> => {
    const label = input.value.trim()
    if (label === '') return Promise.resolve()
    return this.run(async () => {
      const outcome = await this.api.rename(passkey.id, label)
      if (outcome.kind === 'done') {
        this.setPasskeys(
          (this.methods?.passkeys ?? []).map((p) => (p.id === passkey.id ? { ...p, label } : p)),
        )
        this.stopEditing(passkey.id)
        this.announcement = msg('Passkey renamed.')
      } else if (outcome.kind === 'missing') {
        // Removed on another device: the list is stale, so it is read again.
        this.editing = undefined
        await this.refresh()
      } else if (outcome.kind === 'signed-out') {
        this.loaded = 'signed-out'
      } else {
        this.announcement = msg('That did not work. Please try again.')
      }
    })
  }

  /** Deletes at once. `missing` means it is already gone, which is what was asked for. */
  private onDelete = (passkey: Passkey): Promise<void> =>
    this.run(async () => {
      const outcome = await this.api.remove(passkey.id)
      if (outcome.kind === 'done' || outcome.kind === 'missing') {
        const before = this.methods?.passkeys ?? []
        const next = before[before.findIndex((p) => p.id === passkey.id) + 1]
        this.setPasskeys(before.filter((p) => p.id !== passkey.id))
        this.announcement = msg('Passkey deleted.')
        // The next row stands where the deleted one was; with none left, the Add button, which
        // is absent when this browser cannot make passkeys, so the heading is the fallback.
        this.focusAfterRender(() =>
          next === undefined
            ? (this.querySelector('[data-add-passkey]') ?? this.querySelector('h1'))
            : this.renameButton(next.id),
        )
      } else if (outcome.kind === 'signed-out') {
        this.loaded = 'signed-out'
      } else {
        this.announcement = msg('That did not work. Please try again.')
      }
    })

  /**
   * Starts a billing request: a Checkout, a portal session or a plan-change flow, which sends the
   * browser to Stripe, or Keep, which answers here. One at a time, and not only by the disabled
   * buttons, which update a render later than a quick second press arrives.
   *
   * On a redirect the buttons stay disabled: the page is leaving, and a press in the moment
   * before it goes would start a second session. Otherwise the problem, or the kept plan, is
   * said and focus goes back to the first action, because the pressed button was disabled on the
   * way and dropped focus to the page (WCAG 2.4.3); Keep's own button is gone by then.
   */
  private async startBilling(
    pending: BillingPending,
    start: (actions: BillingActions) => Promise<SessionOutcome | UndoOutcome>,
  ): Promise<void> {
    const actions = this.billingActions
    if (actions === undefined || this.billingPending !== undefined) return
    this.billingPending = pending
    this.billingProblem = undefined
    this.announcement = ''
    // The plan Keep keeps, read now: by the time the answer lands the shell has reread the
    // profile, and the words must name the plan the reader pressed Keep for.
    const kept = this.accountState?.plan
    const run = this.billingRuns
    let outcome: SessionOutcome | UndoOutcome
    try {
      outcome = await start(actions)
    } catch {
      // The shell's actions never throw, but a stub might: the reader is told, not left waiting.
      outcome = { kind: 'unavailable' }
    }
    // The session ended or the view left while the request was out: the answer is not theirs.
    // `billingPending` is left alone: whoever invalidated the run already cleared it, and by now
    // it may mark a newer request, which a stale answer must not unblock.
    if (run !== this.billingRuns) return
    if (outcome.kind === 'redirect') {
      this.redirect(outcome.url)
      return
    }
    this.billingProblem = problemOf(outcome)
    this.billingPending = undefined
    if (outcome.kind === 'done' && kept !== undefined) this.announcement = keptText(kept)
    await this.updateComplete
    const target = this.querySelector<HTMLElement & { updateComplete?: Promise<unknown> }>(
      '[data-billing] wa-button:not([disabled])',
    )
    // A button enabled by this render has not yet enabled its inner control, which refuses focus.
    await target?.updateComplete
    target?.focus()
  }

  private onSubscribe = (plan: Plan): void => {
    void this.startBilling(plan, (actions) => actions.checkout(plan))
  }

  private onManageBilling = (): void => {
    void this.startBilling('portal', (actions) => actions.portal())
  }

  private onChangePlan = (plan: Plan): void => {
    void this.startBilling(plan, (actions) => actions.change(plan))
  }

  private onKeepPlan = (): void => {
    void this.startBilling('undo', (actions) => actions.undo())
  }

  /** Swaps the label for an input and moves focus into it. */
  private startRename(passkey: Passkey): void {
    this.editing = passkey.id
    void this.updateComplete.then(() => {
      this.querySelector<HTMLElement>('wa-input[data-rename-input]')?.focus()
    })
  }

  private onRenameKey(event: KeyboardEvent, passkey: Passkey): void {
    if (event.key === 'Enter') {
      event.preventDefault()
      void this.commitRename(passkey, event.currentTarget as unknown as { value: string })
    } else if (event.key === 'Escape') {
      this.stopEditing(passkey.id)
    }
  }

  /** One provider's read-only row: its name and whether the account has it. */
  private renderProvider(key: string, name: string, linked: boolean): TemplateResult {
    return html`
      <div class="wa-split" data-provider=${key}>
        <span>${name}</span>
        <span>${linked ? msg('Linked') : msg('Not linked')}</span>
      </div>
    `
  }

  /** The label, or the inline input that replaces it while it is being renamed. */
  private renderLabel(passkey: Passkey): TemplateResult {
    if (this.editing !== passkey.id) return html`<strong>${passkey.label}</strong>`
    return html`
      <div class="wa-cluster wa-gap-xs">
        <wa-input
          data-rename-input
          label=${msg('Passkey name')}
          value=${passkey.label}
          @keydown=${(event: KeyboardEvent) => this.onRenameKey(event, passkey)}
        ></wa-input>
        <wa-button
          data-rename-save
          variant="brand"
          ?disabled=${this.busy}
          @click=${(event: Event) => {
            const input = (event.currentTarget as HTMLElement)
              .closest('[data-passkey]')
              ?.querySelector('wa-input') as unknown as { value: string }
            void this.commitRename(passkey, input)
          }}
        >
          ${msg('Save')}
        </wa-button>
        <wa-button
          data-rename-cancel
          appearance="plain"
          @click=${() => this.stopEditing(passkey.id)}
        >
          ${msg('Cancel')}
        </wa-button>
      </div>
    `
  }

  private renderPasskey(passkey: Passkey): TemplateResult {
    return html`
      <li class="wa-stack wa-gap-2xs" data-passkey=${passkey.id}>
        ${this.renderLabel(passkey)}
        <span>
          ${msg('Added')}:
          <wa-format-date date=${passkey.createdAt} month="short" day="numeric" year="numeric">
          </wa-format-date>
        </span>
        <span>
          ${msg('Last used')}:
          <wa-format-date date=${passkey.lastUsedAt} month="short" day="numeric" year="numeric">
          </wa-format-date>
        </span>
        <div class="wa-cluster wa-gap-xs">
          <wa-button
            data-rename
            size="s"
            appearance="outlined"
            ?disabled=${this.busy}
            @click=${() => this.startRename(passkey)}
          >
            ${msg('Rename')}
          </wa-button>
          <wa-button
            data-delete
            size="s"
            appearance="outlined"
            variant="danger"
            ?disabled=${this.busy}
            @click=${() => void this.onDelete(passkey)}
          >
            ${msg('Delete')}
          </wa-button>
        </div>
      </li>
    `
  }

  private renderMethods(methods: SignInMethods): TemplateResult {
    return html`
      <wa-card>
        <div class="wa-stack wa-gap-m">
          <h2>${msg('Sign-in methods')}</h2>
          <div class="wa-stack wa-gap-xs">
            ${this.renderProvider('google', 'Google', methods.google)}
            ${this.renderProvider('github', 'GitHub', methods.github)}
            ${this.renderProvider('email', msg('Email'), methods.email)}
          </div>
          <h3>${msg('Passkeys')}</h3>
          <ul class="wa-stack wa-gap-m">
            ${methods.passkeys.map((passkey) => this.renderPasskey(passkey))}
          </ul>
          ${
            this.passkeySupport()
              ? html`<wa-button
                  data-add-passkey
                  variant="brand"
                  ?disabled=${this.busy}
                  @click=${() => void this.onAdd()}
                >
                  ${msg('Add a passkey')}
                </wa-button>`
              : nothing
          }
        </div>
      </wa-card>
    `
  }

  /**
   * The account's state first (#432): its plan, and what it pays next and when. Then the plans
   * with what each includes, from the published matrix, the account's own marked
   * (#263), and below them the subscription's actions, one per change (#433), and from an older
   * backend the billing dates (`account-billing.ts`), on a deployment that sells through Stripe.
   *
   * The comparison itself is the upgrade dialog's (#224): the matrix's columns and rows
   * verbatim, "Your plan" on the account's. Where the account's recorded limit diverges from
   * what the matrix gives its plan today, its own limit is said first, as a legacy plan, in the
   * projects page's words (ADR 0020). Without a matrix — offline, and `GET /plans` never
   * answered on this device — a calm sentence stands in: the comparison is marketing copy, and
   * missing it stops nothing on this page.
   */
  private renderPlan(): TemplateResult {
    const plan = planOf(this.plan)
    const limit = this.projectLimit
    const planLimit = this.planProjectLimit
    const legacy =
      limit !== undefined && planLimit !== undefined && isLegacyLimit(limit, planLimit)
        ? html`<p data-legacy-plan>${legacyText(limit, planSyncs(plan), planLimit)}</p>`
        : nothing
    return html`
      <wa-card>
        <div class="wa-stack wa-gap-m">
          <h2>${msg('Plan')}</h2>
          ${renderAccountState(this.accountState)}
          ${legacy}
          ${
            this.planMatrix === undefined
              ? html`<p data-plans-absent>
                  ${msg('The plans appear here once this device has had a connection.')}
                </p>`
              : renderPlanComparison(plan, this.planMatrix, isComplimentary(this.accountState))
          }
          ${renderBilling(
            {
              plan,
              offer: this.offer,
              billing: this.billing,
              session: this.session,
              // Unknown is not offline: a view mounted without the shell's word acts as online.
              online: this.online !== false,
              pending: this.billingPending,
              problem: this.billingProblem,
              billingReturn: this.billingReturn,
              account: this.accountState,
            },
            {
              onSubscribe: this.onSubscribe,
              onManage: this.onManageBilling,
              onChange: this.onChangePlan,
              onKeep: this.onKeepPlan,
            },
          )}
        </div>
      </wa-card>
    `
  }

  override render() {
    const methods = this.methods
    return html`
      <div class="wa-stack wa-gap-l">
        <h1 tabindex="-1">${msg('Account')}</h1>
        ${
          this.email === undefined
            ? nothing
            : html`<div class="wa-stack wa-gap-2xs">
                <span data-account-email>${this.email}</span>
                ${this.plan === undefined ? nothing : html`<span data-account-plan>${planName(this.plan)}</span>`}
              </div>`
        }
        ${
          this.loaded === 'signed-out'
            ? html`<p data-signed-out>${msg('Sign in to manage how you sign in.')}</p>`
            : methods === undefined
              ? nothing
              : this.renderMethods(methods)
        }
        ${this.renderPlan()}
        <p role="status">${this.announcement}</p>
        <!-- Signed in or not: an import makes a project on this device and needs no account. -->
        <project-import-section></project-import-section>
      </div>
    `
  }
}

customElements.define('account-view', AccountView)
