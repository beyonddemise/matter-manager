// Rendered by this view and by nothing in the shell, so imported here (#214): they travel in
// this view's lazy chunk rather than in the entry chunk every visitor parses before first paint.
import '@awesome.me/webawesome-pro/dist/components/scroller/scroller.js'
import '@awesome.me/webawesome-pro/dist/components/tooltip/tooltip.js'
import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type TemplateResult } from 'lit'
import { type LocalProjectEntry, ProjectLockedError } from '../../data/index.js'
import { DEFAULT_PLAN, PLAN_FEATURES, planSyncs, showsUpgrade } from '../../domain/plan.js'
import { projects, provisioningEscrowKey } from '../composition.js'
import { writeCurrentProjectId } from '../current-project.js'
import {
  currentProjectDatabaseName,
  projectReadable,
  useProjectDatabase,
} from '../db/project-database.js'
import { lockedProjectMessage } from '../i18n/problems.js'
import {
  createLocalProject,
  indexServerProject,
  localProjectDefaults,
  renameLocalProject,
  setLocalClient,
} from '../local-projects.js'
import {
  type ActionSync,
  CreatedLocallyError,
  type CurrentTarget,
  ProjectActionError,
  type ProjectActions,
  PUSH_TIMEOUT_MS,
  projectActions,
} from '../project-actions.js'
import {
  type NewProject,
  type OfferTransferRequest,
  offerTransfer,
  type Project,
  ProjectCreationError,
  type ProjectPatch,
  type ProjectsApi,
  ProjectUpdateError,
  updateProject,
} from '../projects.js'
import {
  type Lifecycle,
  type Location,
  type ProjectsInput,
  type ProjectsModel,
  projectsModel,
  type Row,
} from '../projects-model.js'
import { syncStatusIcon, syncStatusOf, syncStatusText, syncStatusVariant } from '../shell-status.js'
import {
  type Confirmation,
  needsConfirmation,
  renderActionsMenu,
  renderConfirmDialog,
} from './project-action-menu.js'
import type { ExportConfirmDetail } from './project-export-dialog.js'
import './project-export-dialog.js'
import './project-offers.js'
import './project-share-dialog.js'
import './project-transfer-dialog.js'
import { clearFields, fieldValue, type Sort, sortRows } from './projects-helpers.js'
import {
  deletionText,
  freeGraceText,
  graceText,
  introText,
  keepWritableTagText,
  keptFollowsText,
  keptLocalText,
  lifecycleTagText,
  lifecycleText,
  locationText,
  type MenuAction,
  openRefusalText,
  overLimitText,
  paymentDueText,
  planChangeAheadText,
  reasonText,
  swapText,
} from './projects-text.js'

/**
 * The projects page: what this device and the server hold, and the way into each project.
 *
 * **It renders `projectsModel` and decides nothing.** Whether a row may be opened or renamed,
 * whether a project may be created and where it goes, which layout the plan sees — every one of
 * those answers comes from the model, refusal reason included. The page only turns answers into
 * markup and reasons into sentences ({@link reasonText}), so a rule changes in the model and its
 * tests, and nowhere here.
 *
 * Usable on its own: everything it reads arrives through {@link ProjectsView.input} and
 * everything it does goes through an injectable seam, which the shell wires to the real things
 * and a test to fakes. After every change it asks its host to {@link ProjectsView.refresh} the
 * inputs rather than patching them itself, so the page never shows a list nobody has read back.
 *
 * Promoting, downloading and removing go through each row's actions menu
 * (`project-action-menu.ts`), and run in `project-actions.ts`; removals are confirmed first.
 *
 * @module
 */

/**
 * The longest name or client the contract accepts (`openapi.yaml`, `maxLength: 200`). Enforced
 * by the fields, so a local-only project cannot hold a name its promotion would be refused for.
 */
const TEXT_MAX_LENGTH = 200

/**
 * Rename refusals that will not change while the page is open: the pen is left out rather than
 * shown disabled. The others (offline, signed out, a stale list) pass, so the pen stays, disabled
 * with its reason.
 */
const PERMANENT_REFUSALS: ReadonlySet<string | undefined> = new Set([
  'role',
  'read-only',
  'not-applicable',
])

/**
 * The icon in each location's tag. At phone width the tag's words are clipped away and the icon
 * carries the state alone (`app.css`, #281), so the three must read apart: the laptop for a copy
 * only here (the status bar's own icon for that), the cloud for a project only on the server,
 * the rotating arrows for one replicating in both places.
 */
const LOCATION_ICONS: Readonly<Record<Location, string>> = {
  local: 'laptop',
  server: 'cloud',
  synced: 'arrows-rotate',
}

/**
 * The icon on a row's read-only-grace tag (#211, #284), which carries the state alone at phone
 * width like the location's: a lock while writes are refused, the archive box once the grace
 * has archived it.
 */
const LIFECYCLE_ICONS: Readonly<Record<Lifecycle['state'], string>> = {
  'read-only': 'lock',
  'auto-archived': 'box-archive',
}

/**
 * Lets Enter and Space toggle the tooltip that belongs to a focusable reveal, as a button would.
 * Escape closes a Web Awesome tooltip while focus stays put; without this, nothing short of
 * leaving and coming back could reopen it (#318 review). Space is cancelled so the page does
 * not scroll.
 *
 * @param tip the selector of the tooltip, among the reveal's siblings
 */
function toggleTipOnKey(tip: string): (event: KeyboardEvent) => void {
  return (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    const found = (event.currentTarget as Element).parentElement?.querySelector(tip) as
      | (HTMLElement & { open: boolean })
      | null
    if (found != null) found.open = !found.open
  }
}

/**
 * The menu actions a plan that does not sync leaves off its rows (ruling C-R14): each reaches the
 * server, or the read-only grace a synced plan's downgrade leaves, and the upgrade hint covers
 * them instead. Download stays (#398): a downgraded owner's read-only copy is one of the ways to
 * keep a server project's codes, beside Keep and Export.
 */
const LOCAL_PLAN_HIDDEN: readonly MenuAction[] = [
  'promote',
  'restore',
  'keepActive',
  'makeReadOnly',
]

/** The local-only project operations the page performs. Injectable so a test owns no database. */
export interface LocalProjects {
  create(request: NewProject): Promise<LocalProjectEntry>
  rename(dbName: string, name: string): Promise<void>
  /** `undefined` clears the client. */
  setClient(dbName: string, client: string | undefined): Promise<void>
  /** Lists (or updates the listing of) this device's copy of a server project. */
  indexServerProject(project: Project): Promise<void>
}

/** The real operations, wrapped so the functions' optional dependency parameter stays unset. */
const LOCAL_PROJECTS: LocalProjects = {
  create: (request) => createLocalProject(request),
  rename: (dbName, name) => renameLocalProject(dbName, name),
  setClient: (dbName, client) => setLocalClient(dbName, client),
  indexServerProject: (project) => indexServerProject(project),
}

/**
 * Replication when the host has given none: nothing replicates and nothing can be pushed, so
 * every action that needs a push refuses rather than destroying anything.
 */
const NO_SYNC: ActionSync = {
  set: () => {},
  pushNow: async () => {
    throw new Error('Nothing is being synchronized.')
  },
  pullNow: async () => {
    throw new Error('Nothing is being synchronized.')
  },
  suspend: () => {},
  resume: () => {},
}

/** What the page shows before its host has said anything: a signed-out device with nothing. */
const NOTHING_YET: ProjectsInput = {
  local: [],
  server: undefined,
  plan: DEFAULT_PLAN,
  session: 'signed-out',
  online: true,
  syncStates: () => undefined,
}

/**
 * A failed action as the sentence the page shows.
 *
 * Only the API's and the actions' failures carry a reason; anything else is a fault in this
 * device (a database that would not write), reported generically and logged, because there is
 * no sentence that would tell the reader what to do about it. A project created here whose
 * provisioning was refused says that it exists here before why the server did not take it
 * (#326); one whose promotion failed later, once the server had it, says only why, since it is
 * no longer only here.
 */
function failureText(error: unknown): string {
  if (error instanceof CreatedLocallyError) {
    const why = failureText(error.cause)
    return error.cause instanceof ProjectCreationError ? keptLocalText(why) : why
  }
  if (
    error instanceof ProjectCreationError ||
    error instanceof ProjectUpdateError ||
    error instanceof ProjectActionError
  ) {
    return reasonText(error.reason)
  }
  if (error instanceof ProjectLockedError) {
    // The export of a project whose key has not reached this browser (#303): not a fault, and
    // not retryable until the next sync brings the key.
    return lockedProjectMessage('export')
  }
  if (isExportTooLarge(error)) {
    return msg('This project is too large to export as one file. Nothing was downloaded.')
  }
  const plans = plansNotExportable(error)
  if (plans === 'tooLarge') {
    // The limit comes with the error: the constant lives in the export's lazily loaded chunk.
    const limit = (error as { limitBytes?: number }).limitBytes ?? 0
    const megabytes = Math.round(limit / 1024 / 1024)
    return msg(
      str`This project’s plans make the archive larger than ${megabytes} MB. Remove or simplify a large plan, then try again. Nothing was downloaded.`,
    )
  }
  if (plans === 'notDownloaded') {
    return msg(
      'Some plans of this project are not on this device. Connect to the internet, then export again. Nothing was downloaded.',
    )
  }
  if (plans === 'unusable') {
    return msg(
      'A plan of this project cannot be shown, so it cannot be exported. Delete it on the Rooms page, then export again. Nothing was downloaded.',
    )
  }
  console.error('A projects page action failed.', error)
  return msg('That did not work. Please try again.')
}

/** The projects page. See the module comment. */
export class ProjectsView extends LitElement {
  /** Light DOM, like every view: Web Awesome's layout utilities are global selectors. */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    input: { attribute: false },
    api: { attribute: false },
    sync: { attribute: false },
    localProjects: { attribute: false },
    navigate: { attribute: false },
    refresh: { attribute: false },
    upgrade: { attribute: false },
    actions: { attribute: false },
    exportProject: { attribute: false },
    exporting: { state: true },
    transferring: { state: true },
    sharing: { state: true },
    offered: { state: true },
    accepted: { state: true },
    busy: { state: true },
    confirming: { state: true },
    typed: { state: true },
    error: { state: true },
    editing: { state: true },
    adding: { state: true },
    sort: { state: true },
  }

  /** What the model is computed from. Set by the shell; a signed-out empty device until then. */
  declare input: ProjectsInput
  /** The API. Unset in the application, where it reaches the real one. */
  declare api?: ProjectsApi
  /**
   * Replication: the pushes and holds that promoting — creating as synchronized included — and
   * removing need. Unset, every push refuses, so nothing reaches the server and nothing is
   * destroyed.
   */
  declare sync?: ActionSync
  /** Local-only project operations. Unset in the application, where they reach the real ones. */
  declare localProjects?: LocalProjects
  /** Where Open goes. Unset in the application, where it sets the location hash. */
  declare navigate?: (hash: string) => void
  /**
   * Asks the host to read the inputs again — the local index and the server list — and to set
   * {@link input}. Resolves once it has. Called after every change the page makes.
   */
  declare refresh?: () => Promise<void>
  /**
   * Opens the upgrade path a locked slot offers (#388): the shell's own, the header's Upgrade —
   * the account page's Checkout when the deployment sells a plan above, the waitlist otherwise.
   * Given the slot's button, for focus to return to. Unset, a locked slot does nothing.
   */
  declare upgrade?: (opener: HTMLElement) => void
  /** Promote, download and the removals. Unset in the application, where they are the real ones. */
  declare actions?: ProjectActions
  /**
   * The export, injected by tests; the real one reads the database and offers a download,
   * sealed with the password when there is one.
   */
  declare exportProject?: (row: Row, password?: string) => Promise<void>
  /** The row whose export dialog is open, if any. */
  declare exporting: Row | undefined
  /** The project being handed over (#399), while its dialog is open. */
  declare transferring: Row | undefined
  /** The project whose share dialog is open (#415), if any. */
  declare sharing: Row | undefined
  /** The last offer sent, said until the next action, so the reader knows it went out. */
  declare offered: { readonly name: string; readonly toEmail: string } | undefined
  /** The project last accepted from an offer (#419), said until the next action. */
  declare accepted: string | undefined

  /** Whether an action is running. Every control that starts one is disabled meanwhile. */
  declare busy: boolean
  /** The last action's failure, as a sentence. Cleared when the next one starts. */
  declare error: string | undefined
  /** The key of the row whose name is being edited. */
  declare editing: string | undefined
  /** Whether the pro plan's "Add project" dialog is open. */
  declare adding: boolean
  declare sort: Sort
  /** The removal being confirmed, if any. */
  declare confirming: Confirmation | undefined
  /** What has been typed into the delete confirmation's name field. */
  declare typed: string

  constructor() {
    super()
    updateWhenLocaleChanges(this)
    this.input = NOTHING_YET
    this.busy = false
    this.error = undefined
    this.editing = undefined
    this.adding = false
    this.sort = { by: 'name', ascending: true }
    this.confirming = undefined
    this.typed = ''
    this.exporting = undefined
    this.transferring = undefined
    this.sharing = undefined
    this.offered = undefined
    this.accepted = undefined
  }

  /**
   * Runs one action: busy while it runs, its failure shown as a sentence afterwards
   * ({@link failureText}).
   *
   * @param explain a sentence for a failure this action knows better than the generic one, or
   *   `undefined` to leave it to {@link failureText}
   */
  private async run(
    action: () => Promise<void>,
    explain: (error: unknown) => string | undefined = () => undefined,
  ): Promise<void> {
    this.busy = true
    this.error = undefined
    try {
      await action()
    } catch (error) {
      this.error = explain(error) ?? failureText(error)
    } finally {
      this.busy = false
    }
  }

  /**
   * The owner's choice during the read-only grace (#284): keep a read-only project active
   * (`readOnly: false`), or give a writable one's slot up (`readOnly: true`).
   *
   * Nothing on this device changes, so it is a plain `PATCH`, like a rename — except that a
   * lock is **preceded by a push** of this device's copy: once locked the validator refuses
   * every write, so a change that had not left the copy by then never would. A push that fails
   * or times out refuses the lock (`unpushed`, the removals' own refusal) and nothing is sent.
   * Lifting a lock loses nothing, so it pushes nothing; a server-only row has no copy to push.
   *
   * The list is read again afterwards **whether or not it worked**: a swap changes other rows'
   * state too (the server lifts locks once the owner is within the limit), a refusal may mean
   * the page's list is out of date, and the open project's editability follows the list. A
   * refused "keep this one active" for want of a slot is explained as the swap that frees one.
   */
  private setReadOnly(row: Row, readOnly: boolean): void {
    const { projectId } = row
    if (projectId === undefined) return
    void this.run(
      async () => {
        try {
          if (readOnly && row.location === 'synced') {
            // Offline the push cannot succeed: say so, rather than "not everything uploaded".
            if (!this.input.online) throw new ProjectUpdateError('offline')
            const sync = this.sync ?? NO_SYNC
            try {
              await sync.pushNow(projectId, { signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) })
            } catch (error) {
              throw new ProjectActionError('unpushed', { cause: error })
            }
          }
          await updateProject(
            { api: this.api ?? projects(), online: () => this.input.online },
            projectId,
            { readOnly },
          )
        } finally {
          // Best effort: a failed re-read must not replace the refusal the reader needs to see.
          await this.refresh?.().catch(() => undefined)
        }
      },
      (error) =>
        !readOnly && error instanceof ProjectUpdateError && error.reason === 'project-limit-reached'
          ? swapText()
          : undefined,
    )
  }

  /**
   * The owner's choice ahead of a scheduled downgrade (#397): keep this project writable on the
   * day, or withdraw that. A plain `PATCH`, like a rename: nothing changes on this device or on
   * the server until the day. The list is read again afterwards, worked or not, so the notice's
   * count and the tags follow the server's word. Never flipped here first: the grace swap's
   * `readOnly` writes the same choice on the server (backend PR #111), so only the re-read list
   * knows which intent came last. Always its own request; with `readOnly` it would be a 400.
   */
  private setKeepOnDowngrade(row: Row, keepOnDowngrade: boolean): void {
    const { projectId } = row
    if (projectId === undefined) return
    void this.run(async () => {
      try {
        await updateProject(
          { api: this.api ?? projects(), online: () => this.input.online },
          projectId,
          { keepOnDowngrade },
        )
      } finally {
        // Best effort: a failed re-read must not replace the refusal the reader needs to see.
        await this.refresh?.().catch(() => undefined)
      }
    })
  }

  /**
   * Creates a project where the model says it goes.
   *
   * Always on this device first (spec decision 9, #326). When the model sends it to the server,
   * the actions create it here and promote it, so it goes the one way every project goes to the
   * server — with its escrow wrap — and reads "Synchronized" once the promotion is done. The
   * actions re-read the page's inputs themselves then; a local creation is re-read here.
   *
   * Reads the name (and, in the dialog, the client) from `form`, and empties it once the project
   * exists — also when only its server half failed ({@link CreatedLocallyError}): it exists
   * here, so the same form never offers to create it twice.
   *
   * @returns whether it was created
   */
  private async create(form: Element | null): Promise<boolean> {
    const name = fieldValue(form, 'name')
    const client = fieldValue(form, 'client')
    if (name === '') {
      this.error = msg('Give the project a name.')
      return false
    }
    const model = this.model()
    if (!model.canCreate.allowed) return false

    let created = false
    await this.run(async () => {
      const request: NewProject = { name, ...(client === '' ? {} : { client }) }
      if (model.createTarget === 'synced') {
        try {
          await this.projectActions().createSynced(this.input, request)
        } catch (error) {
          if (error instanceof CreatedLocallyError) {
            created = true
            clearFields(form)
          }
          throw error
        }
      } else {
        await this.locals().create(request)
        await this.refresh?.()
      }
      created = true
      clearFields(form)
    })
    return created
  }

  /**
   * Saves a name, and in the pro layout a client, for one row.
   *
   * Only what changed is written: a local-only project through its `project` document and index
   * entry, a server project through `PATCH`, after which this device's listing of its copy is
   * brought up to date from the answer. An empty client clears it (`null` on the server).
   */
  private async save(row: Row, form: Element | null): Promise<void> {
    // The pen is disabled when renaming is refused, but the inputs can change while the form is
    // open (the connection drops), and the model is the authority, not the button.
    if (!row.actions.rename.allowed) return
    const name = fieldValue(form, 'name')
    const hasClient = form?.querySelector('[data-field="client"]') != null
    const client = hasClient ? fieldValue(form, 'client') : undefined
    if (name === '') {
      this.error = msg('Give the project a name.')
      return
    }
    const nameChanged = name !== row.name
    const clientChanged = client !== undefined && client !== (row.client ?? '')

    await this.run(async () => {
      if (row.projectId === undefined) {
        if (nameChanged) await this.locals().rename(row.dbName, name)
        if (clientChanged) await this.locals().setClient(row.dbName, client || undefined)
      } else if (nameChanged || clientChanged) {
        const patch: ProjectPatch = {
          ...(nameChanged ? { name } : {}),
          ...(clientChanged ? { client: client || null } : {}),
        }
        const updated = await updateProject(
          { api: this.api ?? projects(), online: () => this.input.online },
          row.projectId,
          patch,
        )
        if (row.location === 'synced') await this.locals().indexServerProject(updated)
      }
      this.editing = undefined
      if (nameChanged || clientChanged) await this.refresh?.()
    })
  }

  /**
   * Makes a row the current project and goes to its devices.
   *
   * Remembered by project id when it has one, by database name while it is local-only — the only
   * name a local-only project has. Opened with the model's `editable`, which is how a lapsed
   * owner's server project comes to be read-only.
   */
  private open(row: Row): void {
    if (!row.actions.open.allowed) return
    select({ dbName: row.dbName, id: row.projectId ?? row.dbName, editable: row.editable })
    const navigate =
      this.navigate ??
      ((hash: string) => {
        window.location.hash = hash
      })
    navigate('#/devices')
  }

  /**
   * Starts a menu action: promoting, downloading and putting back at once, a removal by asking
   * first. Ignored while another action runs; the menu is disabled then, but a click can race it.
   */
  private choose(row: Row, action: MenuAction): void {
    if (this.busy || !row.actions[action].allowed) return
    this.error = undefined
    this.offered = undefined
    this.accepted = undefined
    if (needsConfirmation(action)) {
      this.typed = ''
      this.confirming = { action, row }
      return
    }
    if (action === 'export') {
      // Asks first, but not as a confirmation: whether to protect the file with a password.
      this.exporting = row
      return
    }
    if (action === 'transfer') {
      // Asks first, but not as a confirmation: to whom, and whether to keep read access.
      this.transferring = row
      return
    }
    if (action === 'share') {
      // The dialog reads the members and sends invitations itself (#415).
      this.sharing = row
      return
    }
    // Neither loses anything: a lock can be lifted the same way, and keeping one active only
    // takes a free slot. So neither is asked first.
    if (action === 'chooseWritable' || action === 'unchooseWritable') {
      this.setKeepOnDowngrade(row, action === 'chooseWritable')
      return
    }
    if (action === 'keepActive' || action === 'makeReadOnly') {
      this.setReadOnly(row, action === 'makeReadOnly')
      return
    }
    const model = this.model()
    const actions = this.projectActions()
    void this.run(() =>
      action === 'promote'
        ? actions.promote(model, row)
        : action === 'restore'
          ? actions.restore(model, row)
          : actions.download(model, row),
    )
  }

  /**
   * Sends the hand-over offer the dialog asked for (#399). Nothing changes here or in the list
   * until the recipient accepts, so the list is not read again; the page says the offer went
   * out. A refusal is said like any other: `plan-no-transfer` names the upgrade, for a page
   * whose plan was out of date when the menu offered it.
   */
  private runTransfer(offer: OfferTransferRequest): void {
    const row = this.transferring
    this.transferring = undefined
    if (row?.projectId === undefined) return
    const { projectId, name } = row
    void this.run(async () => {
      await offerTransfer(
        { api: this.api ?? projects(), online: () => this.input.online },
        projectId,
        offer,
      )
      this.offered = { name, toEmail: offer.toEmail }
    })
  }

  /**
   * The projects offered to the reader (#419), read only while signed in and online. Accepting
   * one reads the project list again, where it now appears as the reader's own.
   */
  private renderOffers(): TemplateResult {
    return html`
      <project-offers
        .deps=${{ api: this.api ?? projects(), online: () => this.input.online }}
        ?active=${this.input.session === 'signed-in' && this.input.online}
        .heard=${
          // The list just fetched keeps its identity until the next fetch; a stale one is
          // rebuilt on every read of the facts, so it would re-read the offers each time.
          this.input.serverStale === true ? undefined : this.input.server
        }
        @offer-accepted=${(event: CustomEvent<string>) => {
          this.accepted = event.detail
          void this.refresh?.().catch(() => undefined)
        }}
      ></project-offers>
      ${
        this.accepted === undefined
          ? nothing
          : // Announced by the offers' own live region; this is the lasting, visible note.
            html`<wa-callout variant="success" data-offer-accepted>
              <wa-icon slot="icon" name="circle-check"></wa-icon>
              ${msg(str`“${this.accepted}” is now yours.`)}
            </wa-callout>`
      }
    `
  }

  /**
   * The share dialog (#415). The member limit is shown only for a project the reader owns: the
   * profile reports the reader's own plan's, and another owner's may differ. The upgrade dialog
   * opens on top of it (both are modal, in the top layer), so focus returns to its Upgrade button.
   */
  private renderShareDialog(): TemplateResult {
    const row = this.sharing
    const owned = row !== undefined && (row.role === undefined || row.role === 'owner')
    return html`<project-share-dialog
      ?open=${row !== undefined}
      .projectId=${row?.projectId}
      .projectName=${row?.name ?? ''}
      .deps=${{ api: this.api ?? projects(), online: () => this.input.online }}
      .limit=${owned ? this.input.memberLimit : undefined}
      .canUpgrade=${this.offersUpgrade()}
      @share-close=${() => {
        this.sharing = undefined
      }}
      @share-upgrade=${(event: Event) => this.upgrade?.(event.target as HTMLElement)}
    ></project-share-dialog>`
  }

  /**
   * Runs the export the dialog settled on, with its password or none (#307). The dialog closes
   * first, so a failure is read on the page like any other action's.
   */
  private runExport(detail: ExportConfirmDetail): void {
    const row = this.exporting
    if (row === undefined) return
    this.exporting = undefined
    // Reads this device's copy only, so it is not a project action: nothing on the server or
    // in the index changes, and replication need not be held for it.
    void this.run(async () => {
      // A project only on the server is downloaded first (#398): the export reads this device's
      // copy, and a Free owner may have no other way to the codes.
      if (row.location === 'server') {
        await this.projectActions().downloadForExport(this.model(), row)
      }
      // Loaded when chosen, like the PDF builders: the zip writer and the archive format are
      // for a rare action and have no business in the bundle every visitor downloads.
      const run =
        this.exportProject ??
        (async (chosen: Row, password?: string) =>
          (await import('../archive/project-export.js')).exportProject(chosen, undefined, password))
      await run(row, detail.password)
    })
  }

  /**
   * Runs the removal being confirmed, against the row as the page shows it **now**: the inputs
   * may have changed while the dialog was open, and the model is the authority, not the dialog.
   * A row that is gone by then (removed, promoted, archived elsewhere) is said to have changed,
   * rather than the dialog closing as if it had worked. The dialog closes once it is done, so a
   * failure is read on the page.
   */
  private async confirm(): Promise<void> {
    const asked = this.confirming
    if (asked === undefined || this.busy) return
    const model = this.model()
    const row = [...model.owned, ...model.shared].find((r) => r.key === asked.row.key)
    const actions = this.projectActions()
    if (row === undefined) {
      this.error = msg('This project changed — try again')
      this.confirming = undefined
      return
    }
    await this.run(async () => {
      if (asked.action === 'keep') await actions.keep(model, row)
      else if (asked.action === 'removeLocal') await actions.removeLocalCopy(model, row)
      else if (asked.action === 'removeServer') await actions.removeFromServer(model, row)
      else await actions.deleteLocalProject(model, row, this.typed)
    })
    this.confirming = undefined
  }

  /** The actions, or the real ones over the page's seams. */
  private projectActions(): ProjectActions {
    return (
      this.actions ??
      projectActions({
        api: this.api ?? projects(),
        // The browser is asked as well as the input: the input may be a render old, and a
        // `false` from `navigator.onLine` is the one answer it gives that can be trusted.
        online: () => this.input.online && navigator.onLine,
        escrowKey: provisioningEscrowKey(),
        sync: this.sync ?? NO_SYNC,
        local: localProjectDefaults,
        currentDatabase: currentProjectDatabaseName,
        switchTo: select,
        refresh: async () => {
          await this.refresh?.()
        },
        readable: projectReadable,
      })
    )
  }

  private locals(): LocalProjects {
    return this.localProjects ?? LOCAL_PROJECTS
  }

  private model(): ProjectsModel {
    return projectsModel(this.input)
  }

  override render(): TemplateResult {
    const model = this.model()
    return html`
      <section class="wa-stack wa-gap-l app-projects">
        <h1>${msg('Projects')}</h1>
        <p data-projects-intro class="app-empty">
          ${introText(model.limit, planSyncs(this.input.plan), model.legacyPlanLimit)}
        </p>
        ${this.renderHints(model)} ${this.renderOffers()}
        ${
          this.offered === undefined
            ? nothing
            : html`<wa-callout variant="success" data-transfer-offered>
                <wa-icon slot="icon" name="circle-check"></wa-icon>
                ${msg(
                  str`“${this.offered.name}” was offered to ${this.offered.toEmail}. It becomes theirs when they accept.`,
                )}
              </wa-callout>`
        }
        ${
          this.error === undefined
            ? nothing
            : html`<wa-callout variant="danger" data-error>
                <wa-icon slot="icon" name="circle-exclamation"></wa-icon>
                ${this.error}
              </wa-callout>`
        }
        ${model.layout === 'slots' ? this.renderSlots(model) : this.renderPro(model)}
        ${
          model.shared.length === 0
            ? nothing
            : html`<section class="wa-stack wa-gap-s" data-shared>
                <h2>${msg('Shared with me')}</h2>
                ${
                  model.layout === 'table'
                    ? this.renderTable(model.shared, false)
                    : html`<ul class="wa-stack wa-gap-s app-project-slots">
                        ${model.shared.map((row) => this.renderListRow(row))}
                      </ul>`
                }
              </section>`
        }
        ${renderConfirmDialog(this.confirming, {
          busy: this.busy,
          typed: this.typed,
          onType: (typed) => {
            this.typed = typed
          },
          onConfirm: () => void this.confirm(),
          onCancel: () => {
            if (!this.busy) this.confirming = undefined
          },
        })}
        <project-export-dialog
          ?open=${this.exporting !== undefined}
          .projectName=${this.exporting?.name ?? ''}
          ?busy=${this.busy}
          @export-confirm=${(event: CustomEvent<ExportConfirmDetail>) => this.runExport(event.detail)}
          @export-cancel=${() => {
            this.exporting = undefined
          }}
        ></project-export-dialog>
        <project-transfer-dialog
          ?open=${this.transferring !== undefined}
          .projectName=${this.transferring?.name ?? ''}
          ?busy=${this.busy}
          @transfer-confirm=${(event: CustomEvent<OfferTransferRequest>) => this.runTransfer(event.detail)}
          @transfer-cancel=${() => {
            this.transferring = undefined
          }}
        ></project-transfer-dialog>
        ${this.renderShareDialog()}
      </section>
    `
  }

  /** The page-wide sentences: no session, offline, over the limit. */
  private renderHints(model: ProjectsModel): TemplateResult {
    const { session, online } = this.input
    return html`
      ${
        // Not while the session is still being checked: the reader may well be signed in.
        session === 'signed-in' || session === 'checking'
          ? nothing
          : html`<wa-callout variant="neutral" data-hint="signed-out">
              <wa-icon slot="icon" name="circle-info"></wa-icon>
              ${msg('Sign in to sync')}
            </wa-callout>`
      }
      ${
        session === 'signed-in' && !online
          ? html`<p class="app-empty" data-hint="offline">
              ${msg('Offline: new projects stay on this device for now.')}
            </p>`
          : nothing
      }
      ${
        // A downgrade scheduled for the end of the paid period (#397): announced before it
        // happens, with what it does here. A warning: on the day, writes may stop.
        model.pendingChange === undefined
          ? nothing
          : html`<wa-callout variant="warning" data-plan-change>
              <wa-icon slot="icon" name="calendar"></wa-icon>
              ${planChangeAheadText(model.pendingChange)}
            </wa-callout>`
      }
      ${
        // A failed payment (#429): the plan still holds, but no scheduled change will announce
        // its end, so the first sign would be projects turning read-only. Said here instead.
        this.input.paymentDue === true
          ? html`<wa-callout variant="warning" data-payment-due>
              <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
              ${paymentDueText()}
            </wa-callout>`
          : nothing
      }
      ${
        // While the grace has locked some of the reader's projects, the over-limit sentence's
        // "everything stays usable" is no longer true: this one says which, until when, and
        // both ways out (#211, #284). A warning: nothing failed, but writes are being refused.
        model.readOnlyCount > 0
          ? html`<wa-callout variant="warning" data-grace>
              <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
              ${
                // A plan that does not sync has every server project read-only, and its limit
                // counts this device's projects (#398): that callout says so, and how to keep one.
                planSyncs(this.input.plan)
                  ? graceText(model.limit, model.ownedCount, model.graceUntil)
                  : freeGraceText(
                      model.limit,
                      model.ownedCount,
                      model.readOnlyCount,
                      model.graceUntil,
                    )
              }
            </wa-callout>`
          : model.overLimit
            ? html`<wa-callout variant="neutral" data-over-limit>
              <wa-icon slot="icon" name="circle-info"></wa-icon>
              ${overLimitText(model.limit, model.ownedCount, planSyncs(this.input.plan))}
            </wa-callout>`
            : nothing
      }
    `
  }

  /**
   * Why a project cannot be created, beside the control that would create it — unless the page
   * already said so: signed out is the page-wide hint, over the limit its own sentence.
   */
  private renderCreateReason(model: ProjectsModel): TemplateResult | typeof nothing {
    const { reason } = model.canCreate
    if (reason === undefined || reason === 'signed-out' || model.overLimit) return nothing
    return html`<p class="app-empty" data-create-reason>${reasonText(reason)}</p>`
  }

  /**
   * Free and Home (#388): one row per project the plan allows, filled or not. The empty ones are
   * where projects are created, so "how many more can I have" is answered by looking rather than
   * by a number. On a plan that does not sync, the slots the next plan would add follow, locked:
   * Free sees what Home gives.
   */
  private renderSlots(model: ProjectsModel): TemplateResult {
    const syncs = planSyncs(this.input.plan)
    return html`
      ${this.renderCreateReason(model)}
      <ul class="wa-stack wa-gap-s app-project-slots">
        ${model.owned.map((row) => this.renderListRow(row, syncs ? [] : LOCAL_PLAN_HIDDEN))}
        ${Array.from({ length: model.emptySlots }, () => this.renderEmptySlot(model))}
        ${
          // A complimentary plan is not bought (#432): no slot offers what it cannot buy.
          this.input.complimentary === true
            ? nothing
            : Array.from({ length: model.lockedSlots }, () => this.renderLockedSlot())
        }
      </ul>
      ${
        !syncs && showsUpgrade(this.input.plan) && this.input.complimentary !== true
          ? html`<p class="app-empty" data-upgrade-hint>
              ${msg('Upgrade to keep your projects in sync across devices.')}
            </p>`
          : nothing
      }
    `
  }

  /**
   * Whether the page may offer a plan above this one: there is a way to it, the plan has one
   * above, and the plan was bought — a complimentary one (#432) is the operator's to change.
   */
  private offersUpgrade(): boolean {
    return (
      this.upgrade !== undefined &&
      showsUpgrade(this.input.plan) &&
      this.input.complimentary !== true
    )
  }

  /**
   * A slot the next plan would add: an action, not a disabled control (#388). A disabled control
   * cannot take focus, so keyboard and screen-reader users would never hear the offer. Muted,
   * like an empty slot, but its words keep AA contrast (`app.css`).
   */
  private renderLockedSlot(): TemplateResult {
    return html`
      <li data-slot-locked class="app-project-slot">
        <wa-button
          data-unlock
          appearance="plain"
          size="s"
          @click=${(event: Event) => this.upgrade?.(event.currentTarget as HTMLElement)}
        >
          <wa-icon slot="start" name="lock"></wa-icon>
          ${msg('Upgrade to unlock')}
        </wa-button>
      </li>
    `
  }

  /**
   * An empty slot: the create affordance, one per project the plan still has room for. A slot
   * must be the very shape of a filled row — the layout answers "how many more can I have" by
   * looking, which works only while filled and empty read as the same unit (#281). So the
   * label is for assistive technology only (the placeholder says the same thing), and the
   * field and its button are `size="s"` like a filled row's controls: one line, same height.
   */
  private renderEmptySlot(model: ProjectsModel): TemplateResult {
    return html`
      <li data-slot-empty class="wa-flank:end wa-gap-s app-project-slot">
        <wa-input
          data-field="name"
          class="wa-visually-hidden-label"
          size="s"
          maxlength=${TEXT_MAX_LENGTH}
          label=${msg('New project')}
          placeholder=${msg('New project name')}
          ?disabled=${!model.canCreate.allowed}
        ></wa-input>
        <wa-button
          data-create
          appearance="filled-outlined"
          size="s"
          ?disabled=${!model.canCreate.allowed || this.busy}
          @click=${(event: Event) => this.create(this.containerOf(event, '[data-slot-empty]'))}
        >
          ${msg('Create')}
        </wa-button>
      </li>
    `
  }

  /**
   * @param hidden menu actions the row leaves out: on a plan that does not sync, everything that
   *   reaches the server (C-R14), which the upgrade hint covers instead
   */
  private renderListRow(row: Row, hidden: readonly MenuAction[] = []): TemplateResult {
    return html`
      <li data-row=${row.key} class="wa-flank:end wa-gap-s app-project-slot">
        <div class="wa-cluster wa-gap-xs app-row-content">
          <div class="wa-cluster wa-gap-2xs app-project-name">${this.renderName(row, false, true)}</div>
          ${this.renderLocation(row)} ${this.renderSync(row)}
          ${
            // The tip points to the swap only where this row's menu offers it (C-R14).
            this.renderLifecycle(row, !hidden.includes('keepActive'))
          }
          ${this.renderClient(row)} ${this.renderRowNote(row)}
        </div>
        <div class="wa-cluster wa-gap-2xs app-row-actions">
          ${this.renderOpen(row)} ${this.renderMenu(row, hidden)}
        </div>
      </li>
    `
  }

  /** Pro: a table, because at this many projects the reader is looking one up. */
  private renderPro(model: ProjectsModel): TemplateResult {
    return html`
      ${
        model.overLimit
          ? nothing
          : html`<div class="wa-cluster wa-gap-s">
              <wa-button
                data-add-project
                variant="brand"
                ?disabled=${!model.canCreate.allowed || this.busy}
                @click=${() => {
                  this.error = undefined
                  this.adding = true
                }}
              >
                <wa-icon slot="start" name="plus"></wa-icon>
                ${msg('Add project')}
              </wa-button>
              ${this.renderCreateReason(model)}
            </div>`
      }
      ${this.renderTable(model.owned, true)} ${this.renderAddDialog(model)}
    `
  }

  /**
   * A table of rows, sorted as the reader chose. Only the owned table sorts: the shared one is
   * short, and two sets of sort controls on one page would leave the reader unsure which applied.
   */
  private renderTable(rows: readonly Row[], sortable: boolean): TemplateResult {
    const sorted = sortable ? sortRows(rows, this.sort) : rows
    return html`
      <!-- Roles stated explicitly: at phone width the rows are laid out as blocks (app.css),
           and some browsers drop a table's semantics once its display changes. -->
      <wa-scroller><table class="app-projects-table" role="table">
        <thead role="rowgroup">
          <tr role="row">
            ${this.renderSortHeader('name', msg('Name'), sortable)}
            ${this.renderSortHeader('client', msg('Client'), sortable)}
            <th scope="col" role="columnheader" class="app-col-fit">${msg('Location')}</th>
            <th scope="col" role="columnheader" class="app-col-fit">${msg('Sync')}</th>
            <th scope="col" role="columnheader" class="app-col-fit app-col-end">
              ${msg('Actions')}
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          ${sorted.map(
            (row) => html`
              <tr role="row" data-row=${row.key}>
                <td role="cell" class="app-cell-name">
                  <div class="wa-stack wa-gap-3xs">
                    <div class="wa-cluster wa-gap-2xs app-project-name">${this.renderName(row, true)}</div>
                    ${this.renderRowNote(row)}
                  </div>
                </td>
                <td role="cell" class="app-cell-client" data-client>${this.editing === row.key ? nothing : (row.client ?? nothing)}</td>
                <td role="cell" class="app-col-fit app-cell-location">
                  <div class="wa-cluster wa-gap-2xs">${this.renderLocation(row)} ${this.renderLifecycle(row)}</div>
                </td>
                <td role="cell" class="app-col-fit app-cell-sync">${this.renderSync(row)}</td>
                <td role="cell" class="app-col-fit app-col-end app-cell-actions">
                  <div class="wa-cluster wa-gap-2xs wa-justify-content-end app-row-actions">
                    ${this.renderOpen(row)} ${this.renderMenu(row)}
                  </div>
                </td>
              </tr>
            `,
          )}
        </tbody>
      </table></wa-scroller>
    `
  }

  private renderSortHeader(by: Sort['by'], label: string, sortable: boolean): TemplateResult {
    if (!sortable) return html`<th scope="col" role="columnheader">${label}</th>`
    const active = this.sort.by === by
    const direction = active ? (this.sort.ascending ? 'ascending' : 'descending') : 'none'
    return html`
      <th scope="col" role="columnheader" aria-sort=${direction}>
        <wa-button
          data-sort=${by}
          class="app-sort"
          appearance="plain"
          size="s"
          @click=${() => {
            this.sort = { by, ascending: active ? !this.sort.ascending : true }
          }}
        >
          ${label}
          ${
            // The inactive column shows that it can be sorted, quietly; the active one which way.
            !active
              ? html`<wa-icon slot="end" name="sort" class="app-sort-idle"></wa-icon>`
              : this.sort.ascending
                ? html`<wa-icon slot="end" name="sort-up"></wa-icon>`
                : html`<wa-icon slot="end" name="sort-down"></wa-icon>`
          }
        </wa-button>
      </th>
    `
  }

  private renderAddDialog(model: ProjectsModel): TemplateResult {
    return html`
      <wa-dialog
        data-add-dialog
        label=${msg('Add project')}
        ?open=${this.adding}
        @wa-after-hide=${(event: Event) => {
          // Only the dialog's own hide: a tooltip or select inside it fires the same event.
          if (event.target === event.currentTarget) this.adding = false
        }}
      >
        <div class="wa-stack wa-gap-m">
          <wa-input
            data-field="name"
            maxlength=${TEXT_MAX_LENGTH}
            label=${msg('Name')}
            autofocus
          ></wa-input>
          <wa-input data-field="client" maxlength=${TEXT_MAX_LENGTH} label=${msg('Client (optional)')}></wa-input>
          ${this.renderCreateReason(model)}
        </div>
        <wa-button slot="footer" data-cancel appearance="outlined" @click=${() => {
          this.adding = false
        }}>
          ${msg('Cancel')}
        </wa-button>
        <wa-button
          slot="footer"
          data-create
          variant="brand"
          ?disabled=${!model.canCreate.allowed || this.busy}
          @click=${async (event: Event) => {
            const dialog = this.containerOf(event, '[data-add-dialog]')
            const done = await this.create(dialog)
            if (done) this.adding = false
          }}
        >
          ${msg('Create')}
        </wa-button>
      </wa-dialog>
    `
  }

  /**
   * A row's name and its pen, or the form that edits them. The pro layout edits the client too;
   * the others have no client column to show it in.
   *
   * @param truncates whether this place truncates a long name with an ellipsis (the Home
   *   rows, `app.css` #281). The name must then stay recoverable where it is shown, and for
   *   everyone — a `title` only a hovering pointer ever sees is not that (#318 review): the
   *   span takes focus (a tap gives it on a phone, Tab on a keyboard) and a tooltip holds the
   *   whole name. The hardest case needs exactly this reveal: a server-only copy while offline
   *   has no Open and a disabled pen, so the name itself is the one thing left to ask. The
   *   table and the cards never truncate, so there the span stays plain.
   */
  private renderName(row: Row, withClient: boolean, truncates = false): TemplateResult {
    if (this.editing === row.key) {
      return html`
        <div data-rename-form class="wa-cluster wa-gap-xs">
          <wa-input data-field="name" maxlength=${TEXT_MAX_LENGTH} label=${msg('Name')} value=${row.name}></wa-input>
          ${
            withClient
              ? html`<wa-input
                  data-field="client"
                  maxlength=${TEXT_MAX_LENGTH}
                  label=${msg('Client')}
                  value=${row.client ?? ''}
                ></wa-input>`
              : nothing
          }
          <wa-button
            data-save
            variant="brand"
            size="s"
            ?disabled=${this.busy}
            @click=${(event: Event) => this.save(row, this.containerOf(event, '[data-rename-form]'))}
          >
            ${msg('Save')}
          </wa-button>
          <wa-button
            data-cancel
            size="s"
            @click=${() => {
              this.editing = undefined
            }}
          >
            ${msg('Cancel')}
          </wa-button>
        </div>
      `
    }
    const rename = row.actions.rename
    const shown = row.name === '' ? msg('Unnamed project') : row.name
    // `click` besides the default hover/focus triggers, because on some phones a tap does not
    // move focus to a plain focusable span, and the tap is the reveal this exists for. The span
    // is a button to the keyboard too (role, Enter and Space): Escape closes the tooltip while
    // focus stays on the name, and without an activation contract nothing could reopen it short
    // of leaving and coming back (#318 review). Space is cancelled so the page does not scroll.
    const name = truncates
      ? html`<span
            data-name
            id=${`app-name-${row.key}`}
            tabindex="0"
            role="button"
            @keydown=${toggleTipOnKey('[data-name-tip]')}
          >${shown}</span>
          <wa-tooltip data-name-tip for=${`app-name-${row.key}`} trigger="hover focus click">
            ${shown}
          </wa-tooltip>`
      : html`<span data-name>${shown}</span>`
    // No pen at all where renaming will never be possible here — a role that does not allow it,
    // a copy the server no longer takes, a promotion under way: an editing control that can only
    // ever be refused is noise. Disabled, with its reason, where it will come back (offline,
    // signed out, waiting for the list).
    if (!rename.allowed && PERMANENT_REFUSALS.has(rename.reason)) return name
    return html`
      ${name}
      <wa-button
        data-rename
        appearance="plain"
        size="s"
        ?disabled=${!rename.allowed || this.busy}
        title=${rename.reason === undefined ? nothing : reasonText(rename.reason)}
        @click=${() => {
          this.error = undefined
          this.editing = row.key
        }}
      >
        <wa-icon name="pen" label=${msg('Rename')}></wa-icon>
      </wa-button>
    `
  }

  private renderMenu(
    row: Row,
    hidden: readonly MenuAction[] = [],
  ): TemplateResult | typeof nothing {
    return renderActionsMenu(row, this.busy, (action) => this.choose(row, action), hidden)
  }

  private renderOpen(row: Row): TemplateResult | typeof nothing {
    if (!row.actions.open.allowed) return nothing
    return html`<wa-button data-open size="s" appearance="filled-outlined" @click=${() => this.open(row)}>
      ${msg('Open')}
    </wa-button>`
  }

  /**
   * Who the project is for, read-only, on a plan without client names (#399, ADR 0025). A
   * client given on Pro is kept after a downgrade: it is shown here rather than dropped, and Pro
   * makes it editable again in its table. Nothing where there is no client.
   *
   * One line, cut with an ellipsis like the name (`app.css`): an unbroken client would otherwise
   * push the row's actions off a phone screen. The whole client stays reachable the way the
   * name's is: the label takes focus (a tap on a phone, Tab on a keyboard) and its tooltip says
   * it all — not a `title`, which only a pointer that can hover ever sees.
   */
  private renderClient(row: Row): TemplateResult | typeof nothing {
    if (row.client === undefined || PLAN_FEATURES[this.input.plan].clientName) return nothing
    const words = msg(str`Client: ${row.client}`)
    const id = `app-client-${row.key}`
    return html`<span
        class="app-empty"
        data-client
        id=${id}
        tabindex="0"
        role="button"
        @keydown=${toggleTipOnKey('[data-client-tip]')}
      >${words}</span>
      <wa-tooltip data-client-tip for=${id} trigger="hover focus click">${words}</wa-tooltip>`
  }

  /**
   * The line under a row's name: for a project the grace archived with no copy here, the day the
   * server deletes it (#421), since downloading it before then is the last way to its codes.
   * For a kept copy still following its server project (#429), until when it picks up members'
   * changes — a local project that changes without its owner would otherwise be a surprise.
   * Otherwise why a row cannot be opened, when it cannot: the one refusal worth a sentence on the
   * row, because Open is missing and the reader would otherwise not know why. Other refusals are
   * said where they are met — on the disabled pen, beside a disabled menu item, or after an
   * attempt.
   */
  private renderRowNote(row: Row): TemplateResult | typeof nothing {
    const { lifecycle } = row
    if (
      row.location === 'server' &&
      lifecycle?.state === 'auto-archived' &&
      lifecycle.deleteAfter !== undefined
    ) {
      return html`<span class="app-empty" data-delete-after>${deletionText(lifecycle.deleteAfter)}</span>`
    }
    // A kept copy still following its server project (#429): the one thing worth saying about it.
    if (row.follows) {
      const change = this.input.pendingChange
      const until = change !== undefined && !planSyncs(change.plan) ? change.at : undefined
      return html`<span class="app-empty" data-kept-follows>${keptFollowsText(until)}</span>`
    }
    const { open } = row.actions
    if (open.reason === undefined) return nothing
    const note = openRefusalText(open.reason)
    return note === '' ? nothing : html`<span class="app-empty" data-note>${note}</span>`
  }

  /**
   * Where a row's copy lives: an icon and the words, both in the tag. On a row too narrow for
   * the words they are clipped away (`app.css`) and the icon and colour carry the state for
   * sighted readers, while assistive technology keeps reading the words — the existing
   * {@link locationText} units, not new ones.
   */
  private renderLocation(row: Row): TemplateResult {
    return html`<wa-tag data-location size="s" variant=${row.location === 'synced' ? 'success' : 'neutral'}>
      <wa-icon name=${LOCATION_ICONS[row.location]}></wa-icon>
      <span class="app-tag-words">${locationText(row.location)}</span>
    </wa-tag>`
  }

  /**
   * Where a row stands in the read-only grace after a downgrade (#211, #284), when it is in it:
   * a tag in the row's own tag style — so at phone width its icon carries the state and the row
   * keeps to one line (#281) — and a tooltip with the whole of it: why, until when, how it comes
   * back. The tag takes focus and answers Enter and Space like the truncated name's reveal, since
   * a tooltip only a hovering pointer could open would hide the deadline from touch and keyboard
   * readers. Nothing for the owner's own archive, which keeps today's wording.
   *
   * @param swaps whether this layout's menu offers the swap; the free card's does not (C-R14),
   *   so its tooltip names only the upgrade
   */
  private renderLifecycle(row: Row, swaps = true): TemplateResult | typeof nothing {
    const { lifecycle } = row
    if (lifecycle === undefined) return this.renderKeepWritable(row)
    const id = `app-lifecycle-${row.key}`
    const owner = row.role === undefined || row.role === 'owner'
    return html`<wa-tag
        data-lifecycle=${lifecycle.state}
        id=${id}
        size="s"
        variant="warning"
        tabindex="0"
        role="button"
        @keydown=${toggleTipOnKey('[data-lifecycle-tip]')}
      >
        <wa-icon name=${LIFECYCLE_ICONS[lifecycle.state]}></wa-icon>
        <span class="app-tag-words">${lifecycleTagText(lifecycle.state)}</span>
      </wa-tag>
      <wa-tooltip data-lifecycle-tip for=${id} trigger="hover focus click">
        ${lifecycleText(lifecycle, owner, swaps)}
      </wa-tooltip>`
  }

  /**
   * The owner's choice ahead of a scheduled downgrade (#397), on the row it applies to: a tag in
   * the row's tag style, so the chosen projects can be told apart at a glance. Only while a
   * change to a plan that syncs is scheduled: on a change to Free nothing stays writable, and an
   * archived project keeps the flag without it meaning anything. The menu changes the choice.
   */
  private renderKeepWritable(row: Row): TemplateResult | typeof nothing {
    const change = this.input.pendingChange
    if (!row.keepOnDowngrade || row.archived || change === undefined || !planSyncs(change.plan)) {
      return nothing
    }
    return html`<wa-tag data-keep-writable size="s" variant="success">
      <wa-icon name="lock-open"></wa-icon>
      <span class="app-tag-words">${keepWritableTagText()}</span>
    </wa-tag>`
  }

  /**
   * Where a synchronized copy's changes stand, in the status bar's words and colours
   * (`shell-status.ts`), so the page and the footer never describe the same state differently.
   * Nothing for a project only here or only on the server: its location tag says all there is.
   */
  private renderSync(row: Row): TemplateResult | typeof nothing {
    if (row.location !== 'synced') return nothing
    const status = syncStatusOf(row, this.input.session === 'signed-in')
    return html`<wa-tag data-sync size="s" variant=${syncStatusVariant(status)}>
      <wa-icon name=${syncStatusIcon(status)}></wa-icon>
      <span class="app-tag-words">${syncStatusText(status)}</span>
    </wa-tag>`
  }

  /** The element around a clicked control that holds its fields. */
  private containerOf(event: Event, selector: string): Element | null {
    return (event.currentTarget as Element | null)?.closest(selector) ?? null
  }
}

/**
 * Whether an export was refused for exceeding what an import can read.
 *
 * By name, as `importProblemText` does: importing `ZipError` here would pull the zip code into
 * the bundle every visitor downloads, and it is loaded only when an export runs.
 */
function isExportTooLarge(error: unknown): boolean {
  const named = error as { name?: unknown; problem?: unknown } | null
  return named?.name === 'ZipError' && named.problem === 'tooLarge'
}

/**
 * Why the plans stopped an export (#463), or `undefined` when they did not.
 *
 * By name, for the reason {@link isExportTooLarge} gives: the error class lives in the export's
 * lazily loaded chunk.
 */
function plansNotExportable(error: unknown): 'notDownloaded' | 'unusable' | 'tooLarge' | undefined {
  const named = error as { name?: unknown; reason?: unknown } | null
  if (named?.name !== 'PlansNotExportableError') return undefined
  return named.reason === 'notDownloaded' ||
    named.reason === 'unusable' ||
    named.reason === 'tooLarge'
    ? named.reason
    : undefined
}

/**
 * Makes a project the current one: remembered by project id when it has one, by database name
 * while it is local-only — the only name a local-only project has — and opened with the model's
 * `editable`, which is how a lapsed owner's server project comes to be read-only.
 */
function select(target: CurrentTarget): void {
  writeCurrentProjectId(() => localStorage, target.id)
  useProjectDatabase(target.dbName, target.editable)
}

customElements.define('projects-view', ProjectsView)
