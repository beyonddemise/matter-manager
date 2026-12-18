import '../layouts/plan-canvas.js'
import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit'
import { styleMap } from 'lit/directives/style-map.js'
import type { DrawingFetch, ProjectRepositories } from '../../data/index.js'
import {
  documentId,
  type LayoutHead,
  layoutDevices,
  type PlacedDevice,
  type StoredDevice,
  uuidOf,
} from '../../domain/index.js'
import { drawingFetch } from '../composition.js'
import { PROJECT_CHANGED, PROJECT_DATA_CHANGED } from '../current-project.js'
import {
  currentProjectDatabaseName,
  projectDatabase,
  projectIsEditable,
} from '../db/project-database.js'
import { displayOrder, getLocale } from '../i18n/localization.js'
import { refusedChangeMessage, type WriteRefusal, writeRefusalOf } from '../i18n/problems.js'
import type { PlanCanvas } from '../layouts/plan-canvas.js'
import { deleteNeedsConnectionText } from '../layouts/plan-messages.js'
import { draftTag, shownName } from './draft-marker.js'
import { projectLine } from './project-line.js'
import { roomBreadcrumb } from './room-breadcrumb.js'

/**
 * Where the picture of a layout stands. The head is local, so the page itself never waits for
 * any of these; only the plan does (spec, *Fetching a drawing on demand*).
 *
 * - `checking`: looking for the drawing on this device.
 * - `downloading`: not here; fetching it by id.
 * - `offline`: not here, and the fetch failed: it downloads the next time this device is online.
 * - `missing`: the server has none either: deleted on another device.
 * - `incomplete`: here, even after a fetch, but without `plan.svg`: nothing can show it.
 * - `rendering`: here; being sanitised into the canvas.
 * - `shown`: on screen.
 * - `unshowable`: here, but the sanitiser refused it.
 * - `viewer-unavailable`: here, but the sanitiser's chunk could not be loaded (offline before the
 *   service worker cached it). Tried again when the browser is back online.
 */
type PlanState =
  | 'checking'
  | 'downloading'
  | 'offline'
  | 'missing'
  | 'incomplete'
  | 'rendering'
  | 'shown'
  | 'unshowable'
  | 'viewer-unavailable'

/**
 * One layout, `#/layouts/:id` (#143, spec *Viewing*): the plan with a marker per placed device,
 * and beside it, or below it on a phone, the same devices as ordinary links.
 *
 * **The view renders `plan.svg`, never `woven.svg`.** Markers come from the head and the live
 * devices, so a rename or a completed draft shows at once; the woven copy is for leaving the app.
 * The plan goes through `<mm-plan-canvas>`, which sanitises it at every render.
 *
 * **Markers are DOM over the plan**, outside the canvas's shadow root, so the plan's CSS cannot
 * reach them. The canvas has the `viewBox`'s aspect ratio and the plan is drawn `xMidYMid meet`,
 * so a position in user units is a plain percentage of the box (`markerOffset`).
 *
 * Placing (PR 7) and export (PR 8) are not here yet: this is the view mode.
 *
 * @module
 */
export class LayoutView extends LitElement {
  /** Light DOM, so Web Awesome's global utility classes reach this markup. */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    uuid: { attribute: 'uuid' },
    repositories: { attribute: false },
    fetchDrawing: { attribute: false },
    projectName: { attribute: false },
    head: { state: true },
    devices: { state: true },
    loaded: { state: true },
    failed: { state: true },
    plan: { state: true },
    confirmingDelete: { state: true },
    busy: { state: true },
    refused: { state: true },
  }

  /** The layout's uuid from the route: `#/layouts/<uuid>`, without the `layout:` prefix. */
  declare uuid: string
  /** Bound by a test to a database of its own; resolved to the real one otherwise. */
  declare repositories?: ProjectRepositories
  /** Bound by a test; otherwise the open project's `drawingFetch`. */
  declare fetchDrawing?: DrawingFetch
  /** The open project's name, from the shell; see `projectLine`. */
  declare projectName: string
  /** The readable head, or `undefined` when the route names none (or an unreadable one). */
  declare head: LayoutHead | undefined
  declare devices: readonly StoredDevice[]
  declare loaded: boolean
  /** The head or the devices could not be read. */
  declare failed: boolean
  declare plan: PlanState
  declare confirmingDelete: boolean
  declare busy: boolean
  /**
   * Why the last delete did nothing: refused by the project, by storage, or `offline` when the
   * drawing had to be fetched first and could not be.
   */
  declare refused: WriteRefusal | 'storage' | 'offline' | undefined

  constructor() {
    super()
    updateWhenLocaleChanges(this)
    this.uuid = ''
    this.projectName = ''
    this.head = undefined
    this.devices = []
    this.loaded = false
    this.failed = false
    this.plan = 'checking'
    this.confirmingDelete = false
    this.busy = false
    this.refused = undefined
  }

  private resolved: ProjectRepositories | undefined
  private repos(): ProjectRepositories {
    this.resolved ??= this.repositories ?? projectDatabase()
    return this.resolved
  }

  /** The bytes waiting for the canvas while {@link plan} is `rendering`. */
  private planBytes: Uint8Array | undefined

  /**
   * Counts route and project changes. Every read and fetch captures it first and drops its result
   * if it moved, so a slow drawing of the plan left behind cannot land on this one.
   */
  private generation = 0

  private onProjectChanged = (): void => {
    this.resolved = undefined
    this.restart()
  }

  /** Replication brought documents down, or Refresh was pressed: the head and devices again. */
  private onDataChanged = (): void => {
    void this.readHead(this.generation)
  }

  /** A fetch that failed offline is tried again as soon as the browser says it is back. */
  private onOnline = (): void => {
    if (this.plan === 'offline' || this.plan === 'viewer-unavailable') {
      void this.openPicture(this.generation)
    }
  }

  override connectedCallback(): void {
    super.connectedCallback()
    window.addEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.addEventListener(PROJECT_DATA_CHANGED, this.onDataChanged)
    window.addEventListener('online', this.onOnline)
  }

  override disconnectedCallback(): void {
    window.removeEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.removeEventListener(PROJECT_DATA_CHANGED, this.onDataChanged)
    window.removeEventListener('online', this.onOnline)
    super.disconnectedCallback()
  }

  /** The shell reuses one element across routes, so a new uuid starts everything again. */
  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('uuid')) this.restart()
  }

  /** Once the canvas is in the DOM, hands it the plan. */
  protected override updated(): void {
    const bytes = this.planBytes
    const canvas = this.querySelector<PlanCanvas>('mm-plan-canvas')
    if (this.plan !== 'rendering' || bytes === undefined || canvas === null) return
    this.planBytes = undefined
    const generation = this.generation
    canvas.showPlan(bytes).then(
      (result) => {
        if (generation === this.generation) this.plan = result.ok ? 'shown' : 'unshowable'
      },
      () => {
        // Only the sanitiser's `import()` can reject here; the plan is on this device, so this
        // is a connection to wait for, not a plan to delete.
        if (generation === this.generation) this.plan = 'viewer-unavailable'
      },
    )
  }

  private restart(): void {
    const generation = ++this.generation
    this.head = undefined
    this.devices = []
    this.loaded = false
    this.failed = false
    this.plan = 'checking'
    this.planBytes = undefined
    this.confirmingDelete = false
    this.refused = undefined
    void this.readHead(generation).then((found) => {
      if (found && generation === this.generation) void this.openPicture(generation)
    })
  }

  /** The head's id for the route, or `undefined` when the route cannot name one. */
  private layoutId(): string | undefined {
    try {
      return documentId('layout', this.uuid)
    } catch {
      return undefined
    }
  }

  /** Reads the head and the devices. Answers whether there is a head to show a picture for. */
  private async readHead(generation: number): Promise<boolean> {
    const id = this.layoutId()
    try {
      const [head, devices] = await Promise.all([
        id === undefined ? undefined : this.repos().layouts.get(id),
        this.repos().devices.list(),
      ])
      if (generation !== this.generation) return false
      this.head = head
      this.devices = devices
      this.loaded = true
      this.failed = false
      return head !== undefined
    } catch {
      // Not logged: a device document carries a setup code, and a plan's title is private.
      if (generation === this.generation) {
        this.loaded = true
        this.failed = true
      }
      return false
    }
  }

  /** Finds the drawing here, or fetches it, and moves {@link plan} along. */
  private async openPicture(generation: number): Promise<void> {
    const id = this.layoutId()
    if (id === undefined) return
    const layouts = this.repos().layouts
    try {
      const here = await layouts.drawing(id)
      if (generation !== this.generation) return
      if (here !== undefined) return this.showPicture(here.plan)
      this.plan = 'downloading'
      const fetch = this.fetchDrawing ?? drawingFetch(currentProjectDatabaseName())
      const opened = await layouts.openDrawing(id, fetch)
      if (generation !== this.generation) return
      if (opened.kind === 'local') this.showPicture(opened.drawing.plan)
      // Spelled out per kind: only `unavailable` may wait for the network; the others never show.
      else if (opened.kind === 'unavailable') this.plan = 'offline'
      else this.plan = opened.kind
    } catch {
      // The local read failed: the same sentence as offline would be a lie, and there is no
      // better one than "cannot be shown". Logged by nothing, for the reason above.
      if (generation === this.generation) this.plan = 'unshowable'
    }
  }

  /** Puts the canvas on the page; {@link updated} gives it the bytes. */
  private showPicture(bytes: Uint8Array): void {
    this.planBytes = bytes
    this.plan = 'rendering'
    this.requestUpdate()
  }

  /** Deletes a layout whose drawing is gone or unshowable: its drawing first, then its head. */
  private async onDelete(head: LayoutHead): Promise<void> {
    this.busy = true
    this.refused = undefined
    try {
      const fetch = this.fetchDrawing ?? drawingFetch(currentProjectDatabaseName())
      const removal = await this.repos().layouts.remove({ _id: head._id, _rev: head._rev }, fetch)
      if (removal.kind === 'unavailable') {
        this.refused = 'offline'
        return
      }
      this.confirmingDelete = false
      window.location.hash = '#/rooms'
    } catch (error) {
      this.refused = writeRefusalOf(error) ?? 'storage'
    } finally {
      this.busy = false
    }
  }

  override render(): TemplateResult {
    if (!this.loaded) return html``
    const head = this.head
    if (this.failed || head === undefined) {
      return html`
        <div class="wa-stack wa-gap-l" data-layout-missing>
          <h1>${this.failed ? msg('This plan could not be read') : msg('There is no plan here')}</h1>
          <p>
            ${
              this.failed
                ? msg('Nothing has been lost. Reload the page and try again.')
                : msg('It may have been deleted. The Rooms page lists the plans of this project.')
            }
          </p>
          <a class="app-back" href="#/rooms">${msg('Back to rooms')}</a>
        </div>
      `
    }
    const { placed, unplaced } = layoutDevices(head, this.devices, displayOrder())

    return html`
      <div class="wa-stack wa-gap-l">
        <div class="wa-stack wa-gap-3xs">
          <a class="app-back" href="#/rooms">${msg('Back to rooms')}</a>
          <h1>${head.title}</h1>
          <span class="app-empty" data-layout-room>${roomBreadcrumb(head.room)}</span>
          ${projectLine(this.projectName)}
        </div>
        <div class="wa-flank:end wa-align-items-start wa-gap-l app-layout">
          ${this.renderPicture(head, placed)}
          ${this.renderList(placed, unplaced)}
        </div>
        ${this.renderDeleteDialog(head)}
      </div>
    `
  }

  /** The plan and its markers, or the sentence that stands in for it. */
  private renderPicture(head: LayoutHead, placed: readonly PlacedDevice[]): TemplateResult {
    const drawn = this.plan === 'rendering' || this.plan === 'shown'
    return html`
      <div class="wa-stack wa-gap-s" data-plan-state=${this.plan}>
        <!-- Always present, so a change of state is announced (WCAG 4.1.3). -->
        <div role="status" data-plan-status>${this.statusText(head)}</div>
        ${
          drawn
            ? html`<div class="app-plan">
                <mm-plan-canvas .label=${head.title}></mm-plan-canvas>
                <div class="app-plan-markers" ?hidden=${this.plan !== 'shown'}>
                  ${placed.map((entry) => this.renderMarker(entry))}
                </div>
              </div>`
            : nothing
        }
        ${
          (this.plan === 'missing' || this.plan === 'incomplete' || this.plan === 'unshowable') &&
          projectIsEditable()
            ? html`<div class="wa-cluster">
                <wa-button
                  data-delete-layout
                  appearance="outlined"
                  variant="danger"
                  @click=${() => {
                    this.confirmingDelete = true
                  }}
                >
                  <wa-icon slot="start" name="trash"></wa-icon>
                  ${msg('Delete this plan')}
                </wa-button>
              </div>`
            : nothing
        }
      </div>
    `
  }

  /** The sentence the live region holds for each state; empty once the plan is on screen. */
  private statusText(head: LayoutHead): TemplateResult | string {
    switch (this.plan) {
      case 'downloading': {
        const size = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 0 }).format(
          head.plan.bytes / 1024,
        )
        return html`<wa-spinner></wa-spinner> ${msg(str`Downloading the plan (${size} KB)…`)}`
      }
      case 'offline':
        return msg('The plan downloads the next time this device is online.')
      case 'missing':
        return msg('The drawing of this plan was deleted on another device.')
      case 'incomplete':
        return msg('The drawing of this plan is incomplete and cannot be shown.')
      case 'unshowable':
        return msg('This plan cannot be shown.')
      case 'viewer-unavailable':
        return msg(
          'The plan viewer could not be loaded. It loads the next time this device is online.',
        )
      default:
        return ''
    }
  }

  /**
   * One device on the plan: a link to it, at least 24 by 24 CSS pixels (WCAG 2.5.8), named by
   * the device and ", draft" for a draft, which is also dashed, never marked by colour alone.
   */
  private renderMarker({ device, left, top }: PlacedDevice): TemplateResult {
    const draft = device.status === 'draft'
    const name = shownName(device)
    return html`<a
      class="app-plan-marker"
      data-marker
      ?data-draft=${draft}
      href=${`#/devices/${uuidOf(device._id) ?? ''}`}
      aria-label=${draft ? msg(str`${name}, draft`, { desc: 'A draft device on a plan.' }) : name}
      title=${name}
      style=${styleMap({ left: `${left}%`, top: `${top}%` })}
    ></a>`
  }

  /** The same devices as ordinary links, so anyone who cannot use the picture loses nothing. */
  private renderList(
    placed: readonly PlacedDevice[],
    unplaced: readonly StoredDevice[],
  ): TemplateResult {
    const entry = (device: StoredDevice) => html`
      <li class="wa-cluster wa-gap-xs" data-device=${uuidOf(device._id) ?? ''}>
        <a href=${`#/devices/${uuidOf(device._id) ?? ''}`}>${shownName(device)}</a>
        ${draftTag(device)}
      </li>
    `
    return html`
      <aside class="wa-stack wa-gap-m app-layout-devices">
        <section class="wa-stack wa-gap-xs" data-placed>
          <h2 class="app-layout-heading">${msg('On this plan')}</h2>
          ${
            placed.length === 0
              ? html`<p class="app-empty">${msg('No device is on this plan yet.')}</p>`
              : html`<ul class="app-plain-list wa-stack wa-gap-2xs">${placed.map(({ device }) => entry(device))}</ul>`
          }
        </section>
        ${
          unplaced.length === 0
            ? nothing
            : html`<section class="wa-stack wa-gap-xs" data-unplaced>
                <h2 class="app-layout-heading">${msg('Not on the plan')}</h2>
                <ul class="app-plain-list wa-stack wa-gap-2xs">${unplaced.map(entry)}</ul>
              </section>`
        }
      </aside>
    `
  }

  /** Asks before deleting, naming the consequence (DESIGN, Confirm-Before-Destroy). */
  private renderDeleteDialog(head: LayoutHead): TemplateResult | typeof nothing {
    if (!this.confirmingDelete) return nothing
    return html`
      <wa-dialog
        open
        label=${msg('Delete this plan?')}
        @wa-after-hide=${(event: Event) => {
          if (event.target === event.currentTarget) this.confirmingDelete = false
        }}
      >
        <div class="wa-stack wa-gap-m">
          <p>${msg('The plan and the positions of its devices are deleted on every device. The devices stay.')}</p>
          ${
            this.refused === 'offline'
              ? html`<wa-callout variant="warning" data-delete-offline>
                  <wa-icon slot="icon" name="circle-info"></wa-icon>
                  ${deleteNeedsConnectionText()}
                </wa-callout>`
              : nothing
          }
          ${
            this.refused === undefined || this.refused === 'offline'
              ? nothing
              : html`<wa-callout variant="danger">
                  <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                  ${
                    this.refused === 'storage'
                      ? msg('The plan was not deleted. Try again.')
                      : refusedChangeMessage(this.refused)
                  }
                </wa-callout>`
          }
        </div>
        <wa-button slot="footer" data-dialog="close" appearance="outlined">${msg('Cancel')}</wa-button>
        <wa-button
          slot="footer"
          data-confirm-delete-layout
          variant="danger"
          ?loading=${this.busy}
          @click=${() => void this.onDelete(head)}
        >
          ${msg('Delete this plan')}
        </wa-button>
      </wa-dialog>
    `
  }
}

customElements.define('layout-view', LayoutView)
