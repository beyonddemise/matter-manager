import '@awesome.me/webawesome-pro/dist/components/dropdown/dropdown.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown-item/dropdown-item.js'
import '@awesome.me/webawesome-pro/dist/components/input/input.js'
import '@awesome.me/webawesome-pro/dist/components/option/option.js'
import '@awesome.me/webawesome-pro/dist/components/select/select.js'
import '../layouts/plan-canvas.js'
import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type PropertyValues, svg, type TemplateResult } from 'lit'
import { ifDefined } from 'lit/directives/if-defined.js'
import { repeat } from 'lit/directives/repeat.js'
import { styleMap } from 'lit/directives/style-map.js'
import type { DrawingFetch, ProjectRepositories, StoredDrawing } from '../../data/index.js'
import {
  documentId,
  drawingIdOf,
  isSafeUuid,
  isWithinRoom,
  type LayoutHead,
  layoutDevices,
  liveOutlines,
  markerOffset,
  outlinesAfter,
  type PlacedDevice,
  type PlanPosition,
  placementsAfter,
  planPercent,
  pointOnPlan,
  type RoomOutline,
  roomPathKey,
  roomsOf,
  type ShapePath,
  type StoredDevice,
  splitRoomPath,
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
import {
  exportLayout,
  type LayoutExportResult,
  type LayoutFile,
  offerSvgDownload,
} from '../layouts/export.js'
import { OutlineSession } from '../layouts/outline-session.js'
import {
  eligibleShapes,
  outlineAt,
  type ShapeOverlay,
  shapeAtPoint,
  shapeLabelPoint,
  shapeOverlay,
} from '../layouts/outline-shapes.js'
import { PlacingSession } from '../layouts/placing-session.js'
import type { PlanCanvas } from '../layouts/plan-canvas.js'
import { deleteNeedsConnectionText } from '../layouts/plan-messages.js'
import { wovenCopy, wovenFromHead } from '../layouts/weave.js'
import { LEAVE_GUARD, type LeaveGuard } from '../leave-guard.js'
import { draftTag, shownName } from './draft-marker.js'
import type { LeaveDialog } from './leave-dialog.js'
import './leave-dialog.js'
import { projectLine } from './project-line.js'
import { roomBreadcrumb } from './room-breadcrumb.js'
import { devicesInRoomHref } from './room-filter.js'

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

/** The pointer events after which a drag is over, wherever they are sent. */
const DRAG_ENDS = ['pointerup', 'pointercancel', 'lostpointercapture'] as const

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
 * **Placing** (spec, *Placing*) switches the same page into an editing mode for writers: the
 * markers become buttons, every device in the room gets a Place or Move button, and a marker
 * moves by pointer (a drag, or select and then click the plan) or by keyboard (arrows, Shift for
 * ten times the step, Enter, Escape, Delete), each move announced in a polite live region. The
 * working set is in memory (`PlacingSession`) until Save, which writes the drawing with
 * `woven.svg` regenerated, then the head. Leaving with unsaved changes asks first (`LeaveGuard`).
 *
 * **A stale woven copy is regenerated when a writer opens the layout** (spec, *Who writes
 * what*), never per move: a plan can be 1 MB and every revision stores it again.
 *
 * **Room outlines** (#464, spec *Room outlines*): in view mode each outlined room is tinted on
 * the plan, in an overlay outside the canvas's shadow root, and labelled with a link to its
 * devices; tapping the outline follows the same link. **Outline rooms** is a mode for writers, not
 * while placing: choose a room, then click a shape or activate it in the numbered list of eligible
 * shapes (the keyboard path; focusing an entry highlights its shape). Escape leaves without
 * saving; Save writes the drawing, then the head, as placing does. While placing, each
 * announcement names the outlined room under the marker.
 *
 * **Export** (spec, *Export*) is the ⋯ menu beside the title, for everyone who can see the plan,
 * locked projects included: the plan with devices, woven again in memory, and the original plan,
 * sanitised again. See `ui/layouts/export.ts`.
 *
 * @module
 */
export class LayoutView extends LitElement implements LeaveGuard {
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
    session: { state: true },
    outlining: { state: true },
    highlighted: { state: true },
    announcement: { state: true },
    saving: { state: true },
    saveFailure: { state: true },
    download: { attribute: false },
    exporting: { state: true },
    exportFailure: { state: true },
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
  /** The placing session, while the page is in placing mode; `undefined` in view mode. */
  declare session: PlacingSession | undefined
  /** The outline session, while the page outlines rooms (#464); `undefined` otherwise. */
  declare outlining: OutlineSession | undefined
  /** The shape highlighted on the plan while outlining: the list entry with focus or pointer. */
  declare highlighted: ShapePath | undefined
  /** What the placing live region says: the last move, in words. */
  declare announcement: string
  declare saving: boolean
  /** Why the last Save wrote nothing: refused by the project, or by storage. */
  declare saveFailure: WriteRefusal | 'storage' | undefined
  /**
   * A seam because the real one clicks a link: in a test browser that is a download prompt, and
   * the bytes are what a test wants to read.
   */
  declare download?: (bytes: Uint8Array, filename: string) => void
  /** An export is being built: the menu's items wait for it, so one click makes one file. */
  declare exporting: boolean
  /** Why the last export offered no file; `error` when a read or the sanitiser's chunk failed. */
  declare exportFailure: Exclude<LayoutExportResult, 'downloaded'> | 'error' | undefined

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
    this.session = undefined
    this.outlining = undefined
    this.highlighted = undefined
    this.announcement = ''
    this.saving = false
    this.saveFailure = undefined
    this.exporting = false
    this.exportFailure = undefined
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
    this.setAttribute(LEAVE_GUARD, '')
    window.addEventListener('beforeunload', this.onBeforeUnload)
    for (const type of DRAG_ENDS) document.addEventListener(type, this.onPointerGone)
    window.addEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.addEventListener(PROJECT_DATA_CHANGED, this.onDataChanged)
    window.addEventListener('online', this.onOnline)
  }

  override disconnectedCallback(): void {
    window.removeEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.removeEventListener(PROJECT_DATA_CHANGED, this.onDataChanged)
    window.removeEventListener('online', this.onOnline)
    window.removeEventListener('beforeunload', this.onBeforeUnload)
    for (const type of DRAG_ENDS) document.removeEventListener(type, this.onPointerGone)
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
        if (generation !== this.generation) return
        this.plan = result.ok ? 'shown' : 'unshowable'
        if (result.ok) this.placeIfAsked()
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
    this.exportFailure = undefined
    this.endPlacing()
    this.endOutlining()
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
      if (here !== undefined) return this.showPicture(here, generation)
      this.plan = 'downloading'
      const fetch = this.fetchDrawing ?? drawingFetch(currentProjectDatabaseName())
      const opened = await layouts.openDrawing(id, fetch)
      if (generation !== this.generation) return
      if (opened.kind === 'local') this.showPicture(opened.drawing, generation)
      // Spelled out per kind: only `unavailable` may wait for the network; the others never show.
      else if (opened.kind === 'unavailable') this.plan = 'offline'
      else this.plan = opened.kind
    } catch {
      // The local read failed: the same sentence as offline would be a lie, and there is no
      // better one than "cannot be shown". Logged by nothing, for the reason above.
      if (generation === this.generation) this.plan = 'unshowable'
    }
  }

  /**
   * Puts the canvas on the page; {@link updated} gives it the bytes. A writer also brings a stale
   * woven copy up to date meanwhile.
   */
  private showPicture(drawing: StoredDrawing, generation: number): void {
    this.planBytes = drawing.plan
    this.plan = 'rendering'
    this.requestUpdate()
    if (projectIsEditable()) this.regeneration = this.regenerateIfStale(drawing, generation)
  }

  /**
   * The rewrite of a stale woven copy started on opening the plan, until it settles. A save
   * waits for it, as for {@link exportRun}: a save that read the drawing before the rewrite
   * landed would write on a revision no longer current and be refused as a conflict.
   */
  private regeneration: Promise<void> = Promise.resolve()

  /**
   * Rewrites `woven.svg` when the stored `wovenFrom` differs from what this device computes (spec,
   * *Who writes what*): a device renamed, completed or moved since the last save, or a copy no
   * weave wrote.
   *
   * The hash is compared first, so a current copy costs one SHA-256 of a few hundred bytes and
   * no sanitising. Best effort and silent: a locked project, a newer schema or a revision that
   * arrived meanwhile refuses the write, and the copy is simply regenerated next time; the page
   * never renders `woven.svg`, so nothing on screen depends on it. Never logged, since the error
   * may carry the plan's title.
   */
  private async regenerateIfStale(drawing: StoredDrawing, generation: number): Promise<void> {
    const head = this.head
    if (head === undefined) return
    try {
      const devices = this.devices
      const wovenFrom = await wovenFromHead(head, devices)
      if (wovenFrom === drawing.wovenFrom) return
      const copy = await wovenCopy(drawing.plan, head, devices)
      if (copy === undefined || generation !== this.generation) return
      await this.repos().layouts.saveWoven(drawing, copy.woven, copy.wovenFrom)
    } catch {
      // See above: regenerated the next time a writer opens this layout.
    }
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

  /**
   * Downloads one of the layout's files (spec, *Export*), from a fresh read rather than what the
   * page holds, after fetching the drawing when online.
   *
   * Offered to readers and to locked projects alike: a layout holds no codes, so the reason a
   * locked project may not export does not apply (ADR 0023, 9). Whether the woven copy is also
   * written back is `exportLayout`'s rule: only by a writer, only when stale, never when locked.
   */
  private onExport(file: LayoutFile): Promise<void> {
    // One at a time: a second choice while one runs keeps the run a save must wait for.
    if (!this.exporting) this.exportRun = this.runExport(file)
    return this.exportRun
  }

  /**
   * The export under way, write-back included, until it settles. A placing save waits for it:
   * the export may still be writing the woven copy back, and a save that read the drawing before
   * that write landed would write on top of a revision no longer current, and fail as a conflict.
   */
  private exportRun: Promise<void> = Promise.resolve()

  private async runExport(file: LayoutFile): Promise<void> {
    const id = this.layoutId()
    if (id === undefined) return
    const generation = this.generation
    this.exporting = true
    this.exportFailure = undefined
    try {
      const repositories = this.repos()
      const result = await exportLayout(id, file, this.projectName, {
        layouts: repositories.layouts,
        devices: () => repositories.devices.list(),
        ...(navigator.onLine
          ? { fetch: this.fetchDrawing ?? drawingFetch(currentProjectDatabaseName()) }
          : {}),
        writer: projectIsEditable(),
        download: (bytes, filename) => {
          // A file for the plan left behind would land under this one's name: dropped.
          if (generation === this.generation) (this.download ?? offerSvgDownload)(bytes, filename)
        },
      })
      if (generation === this.generation && result !== 'downloaded') this.exportFailure = result
    } catch {
      // Not logged: the error may carry the plan's title.
      if (generation === this.generation) this.exportFailure = 'error'
    } finally {
      this.exporting = false
    }
  }

  // ---- Placing ------------------------------------------------------------------------------

  /** Asks the browser to confirm a reload or a closed tab while placing holds unsaved moves. */
  private readonly onBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (this.holdsInput()) event.preventDefault()
  }

  /**
   * Ends a drag wherever its pointer was let go. A marker removed mid-drag (its device deleted or
   * moved out by replication) takes the pointer capture with it, and the browser then sends the
   * release, or `lostpointercapture`, to the document rather than to the marker; without this the
   * session would keep that pointer as dragging and refuse every later drag.
   */
  private readonly onPointerGone = (event: Event): void => {
    this.session?.endDrag((event as PointerEvent).pointerId)
  }

  /** Whether leaving now would lose a move, or an outline, that Save has not written. */
  holdsInput(): boolean {
    return this.session?.changed === true || this.outlining?.changed === true
  }

  /** Asks whether to leave with unsaved moves: Stay has the focus, so nothing goes by reflex. */
  async confirmLeave(): Promise<boolean> {
    const dialog = this.querySelector<LeaveDialog>('leave-dialog')
    if (dialog === null) return true
    dialog.message =
      this.outlining === undefined
        ? msg(
            'The devices you moved on this plan have not been saved. If you leave, the moves are lost.',
          )
        : msg(
            'The room outlines you changed on this plan have not been saved. If you leave, the changes are lost.',
          )
    return (await dialog.ask()) === 'discard'
  }

  /** Lets the moves and outlines go, as the shell leaves the page. */
  release(): void {
    this.endPlacing()
    this.endOutlining()
  }

  /** Nothing to restore: the page has no history entries of its own. */
  restoreAddress(): void {}

  /**
   * Starts placing when the address ends in `?place`, as the import dialog leaves it (spec,
   * *Import*: "the app opens the new layout in placing mode"). The query is taken off without a
   * navigation, so a reload or Back later opens the plan in view mode.
   */
  private placeIfAsked(): void {
    const [path, query] = window.location.hash.split('?')
    if (query !== 'place') return
    window.history.replaceState(window.history.state, '', path)
    if (this.head !== undefined && projectIsEditable()) this.startPlacing(this.head)
  }

  private startPlacing(head: LayoutHead): void {
    this.session = new PlacingSession(head.viewBox)
    this.announcement = ''
    this.saveFailure = undefined
  }

  /**
   * Back to view mode, every unsaved move dropped. A leave question still open is withdrawn (as
   * `AddDeviceView.releaseAndLeave` does): after a save it would warn about moves already stored,
   * and after Cancel about moves already gone, while holding every other navigation.
   */
  private endPlacing(): void {
    this.querySelector<LeaveDialog>('leave-dialog')?.withdraw()
    this.session = undefined
    this.announcement = ''
    this.saveFailure = undefined
  }

  /** The device with this uuid, among those read. */
  private deviceOf(uuid: string): StoredDevice | undefined {
    return this.devices.find((device) => uuidOf(device._id) === uuid)
  }

  /**
   * Says where a device now is, in the polite live region (WCAG 4.1.3): "Kitchen light, 40%
   * across, 25% down". Whole percent, in the interface's locale, because a screen-reader user
   * places by proportion of the plan, not by the drawing's user units.
   */
  private announce(
    head: LayoutHead,
    uuid: string,
    at: PlanPosition | undefined,
    atEdge = false,
  ): void {
    const device = this.deviceOf(uuid)
    const name = device === undefined ? uuid : shownName(device)
    if (at === undefined) {
      this.announcement = msg(str`${name}, removed from the plan`, {
        desc: 'Announced when a device is taken off a plan while placing.',
      })
      return
    }
    const { across, down } = planPercent(head.viewBox, at)
    const percent = new Intl.NumberFormat(getLocale(), { style: 'percent' })
    const moved = msg(
      str`${name}, ${percent.format(across / 100)} across, ${percent.format(down / 100)} down`,
      { desc: 'Announced after each move while placing: how far across and down the plan.' },
    )
    const room = this.outlineUnder(head, at)
    const where =
      room === undefined
        ? moved
        : msg(str`${moved}, in ${roomName(room.room)}`, {
            desc: 'Appended to a move while placing: the outlined room the marker is now in.',
          })
    // An arrow that cannot move the marker would otherwise leave the text unchanged, and a live
    // region says nothing when its text does not change: the key would seem to do nothing.
    this.announcement = atEdge
      ? msg(str`${where}, at the edge of the plan`, {
          desc: 'Appended when an arrow key cannot move a marker further.',
        })
      : where
  }

  /** Moves focus to a device's marker once it is rendered, or to its list button without one. */
  private async focusDevice(uuid: string): Promise<void> {
    await this.updateComplete
    // Escaped although only safe ids get here: a selector built from stored data must not be
    // able to throw, or focus would be lost mid-placing.
    const id = CSS.escape(uuid)
    const target =
      this.querySelector<HTMLElement>(`button[data-marker][data-device="${id}"]`) ??
      this.querySelector<HTMLElement>(`[data-place="${id}"]`)
    target?.focus()
  }

  /**
   * The session, while it may take a move: not during a save. The save writes a snapshot of the
   * session and then ends it, so a move accepted meanwhile would be dropped, under "saved".
   */
  private openSession(): PlacingSession | undefined {
    return this.saving ? undefined : this.session
  }

  /** Selects a device from the list or a marker: it appears at the centre if it had no place. */
  private selectDevice(head: LayoutHead, uuid: string): void {
    const session = this.openSession()
    // The rule `wovenDeviceOf` and `readLayoutHead` apply: an id a placement key cannot hold is
    // never placed, so Save never writes a key every reader would drop.
    if (session === undefined || !isSafeUuid(uuid)) return
    const at = session.select(head, uuid)
    this.announce(head, uuid, at)
    this.requestUpdate()
    void this.focusDevice(uuid)
  }

  /** The keys of a selected marker (spec, *Placing*, Keyboard). */
  private onMarkerKey(head: LayoutHead, uuid: string, event: KeyboardEvent): void {
    const session = this.openSession()
    if (session === undefined || session.selected !== uuid) return
    const arrows: Readonly<Record<string, readonly [-1 | 0 | 1, -1 | 0 | 1]>> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }
    const arrow = arrows[event.key]
    if (arrow !== undefined) {
      const from = session.positionOf(head, uuid)
      const to = session.nudge(head, arrow[0], arrow[1], event.shiftKey)
      this.announce(head, uuid, to, to !== undefined && to.x === from?.x && to.y === from?.y)
    } else if (event.key === 'Enter') {
      session.confirm()
      this.announce(head, uuid, session.positionOf(head, uuid))
    } else if (event.key === 'Escape') {
      session.revert(head)
      this.announce(head, uuid, session.positionOf(head, uuid))
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      session.remove(head)
      this.announce(head, uuid, undefined)
    } else {
      return
    }
    // Handled: an arrow must not scroll the page, Enter must not click the marker again (which
    // would select it anew), Escape must not close anything around the view.
    event.preventDefault()
    event.stopPropagation()
    this.requestUpdate()
    void this.focusDevice(uuid)
  }

  /** The position under a pointer, from the box the plan and its markers share. */
  private pointerPosition(head: LayoutHead, event: MouseEvent): PlanPosition | undefined {
    const box = this.querySelector('.app-plan')?.getBoundingClientRect()
    if (box === undefined || box.width === 0 || box.height === 0) return undefined
    return pointOnPlan(
      head.viewBox,
      (event.clientX - box.left) / box.width,
      (event.clientY - box.top) / box.height,
    )
  }

  /**
   * A click or tap on the plan moves the selected device there: the single-pointer alternative
   * to dragging (WCAG 2.5.7), so placing never requires a drag.
   */
  private onPlanClick(head: LayoutHead, event: MouseEvent): void {
    if (this.outlining !== undefined) {
      this.onOutlineClick(head, event)
      return
    }
    const session = this.openSession()
    const uuid = session?.selected
    if (session === undefined || uuid === undefined) return
    if ((event.target as Element).closest('[data-marker]') !== null) return
    const at = this.pointerPosition(head, event)
    if (at === undefined) return
    session.moveTo(head, uuid, at)
    this.announce(head, uuid, at)
    this.requestUpdate()
    void this.focusDevice(uuid)
  }

  /** A pointer pressed on a marker selects it and starts a drag, unless one is under way. */
  private onMarkerPointerDown(head: LayoutHead, uuid: string, event: PointerEvent): void {
    const session = this.openSession()
    if (session === undefined || event.button !== 0 || !session.beginDrag(event.pointerId)) return
    if (session.selected !== uuid) this.selectDevice(head, uuid)
    // Captured, so the drag follows the pointer past the marker's edge and past the plan's.
    // Synthetic events in tests have no active pointer to capture; nothing else depends on it.
    try {
      ;(event.currentTarget as Element).setPointerCapture(event.pointerId)
    } catch {}
  }

  private onMarkerPointerMove(head: LayoutHead, uuid: string, event: PointerEvent): void {
    const session = this.openSession()
    if (session === undefined || !session.drags(event.pointerId)) return
    const at = this.pointerPosition(head, event)
    if (at === undefined) return
    session.moveTo(head, uuid, at)
    this.requestUpdate()
  }

  /** The drag ends: announced once, where it landed, rather than at every pixel on the way. */
  private onMarkerPointerUp(head: LayoutHead, uuid: string, event: PointerEvent): void {
    const session = this.session
    if (session === undefined || !session.drags(event.pointerId)) return
    session.endDrag(event.pointerId)
    this.announce(head, uuid, session.positionOf(head, uuid))
  }

  /**
   * Writes a change of the head: the drawing, with `woven.svg` regenerated, then the head (spec,
   * *Placing*). The one write behind Save positions and Save outlines.
   *
   * Drawing first, so a head is never newer than the copy woven from it: if the head's write then
   * fails, the copy is merely ahead, and the next open regenerates it. Both are written on top of
   * a fresh read: the head and the devices may have changed by replication meanwhile, and a write
   * with the revision read when the mode began would be refused as a conflict.
   *
   * The drawing is fetched first when online, best effort, so the regenerated copy is written on
   * top of the server's latest revision rather than beside it (spec, *Fetching a drawing on
   * demand*).
   *
   * @param change the head to write, from the fresh head and devices and the save's moment
   * @param done what the page does once both are written, with the head as saved
   * @param said what the live region says then
   */
  private async writeHead(
    change: (fresh: LayoutHead, devices: readonly StoredDevice[], at: string) => LayoutHead,
    done: () => void,
    said: string,
  ): Promise<void> {
    const id = this.layoutId()
    if (id === undefined || this.saving) return
    const generation = this.generation
    const layouts = this.repos().layouts
    this.saving = true
    this.saveFailure = undefined
    try {
      // Neither rejects; see {@link exportRun} and {@link regeneration}.
      await this.exportRun
      await this.regeneration
      if (navigator.onLine) {
        const fetch = this.fetchDrawing ?? drawingFetch(currentProjectDatabaseName())
        await fetch([drawingIdOf(id)]).catch(() => undefined)
      }
      const [fresh, devices, drawing] = await Promise.all([
        layouts.get(id),
        this.repos().devices.list(),
        layouts.drawing(id),
      ])
      if (generation !== this.generation) return
      // Deleted on another device meanwhile: there is no head left to save the change into.
      if (fresh === undefined) throw new Error('The layout is gone.')
      const next = change(fresh, devices, new Date().toISOString())
      const copy = drawing === undefined ? undefined : await wovenCopy(drawing.plan, next, devices)
      if (drawing !== undefined && copy !== undefined && copy.wovenFrom !== drawing.wovenFrom) {
        await layouts.saveWoven(drawing, copy.woven, copy.wovenFrom)
      }
      const saved = await layouts.save(next)
      if (generation !== this.generation) return
      this.head = saved
      this.devices = devices
      done()
      this.announcement = said
    } catch (error) {
      if (generation === this.generation) this.saveFailure = writeRefusalOf(error) ?? 'storage'
    } finally {
      this.saving = false
    }
  }

  /** Saves the moves of the placing session (spec, *Placing*). */
  private savePlacing(): Promise<void> {
    const session = this.session
    if (session === undefined) return Promise.resolve()
    return this.writeHead(
      (fresh, devices, at) => ({
        ...fresh,
        placements: placementsAfter(fresh, session.changes, at, devices),
      }),
      () => this.endPlacing(),
      msg('The positions are saved.'),
    )
  }

  // ---- Room outlines (#464) -----------------------------------------------------------------

  /** The eligible shapes of the plan last asked about, walked once per plan the canvas shows. */
  private shapesMemo: { root: SVGSVGElement; shapes: ReturnType<typeof eligibleShapes> } | undefined

  /**
   * The eligible shapes of the shown plan, in document order: the tree is walked once per plan
   * (security review of #464). Each sanitise gives the canvas a new root, so a new plan is never
   * answered with the last one's shapes; a root is not changed once rendered.
   */
  /** Whether the shown plan has more shapes than the list holds, so they are taken by number. */
  private manyShapes(): boolean {
    const root = this.shownPlan()
    return root !== undefined && this.shapesOf(root).length > SHAPE_LIST_LIMIT
  }

  private shapesOf(root: SVGSVGElement): ReturnType<typeof eligibleShapes> {
    if (this.shapesMemo?.root !== root) this.shapesMemo = { root, shapes: eligibleShapes(root) }
    return this.shapesMemo.shapes
  }

  /** The plan as the canvas renders it, for geometry; `undefined` until it is shown. */
  private shownPlan(): SVGSVGElement | undefined {
    return this.plan === 'shown'
      ? this.querySelector<PlanCanvas>('mm-plan-canvas')?.plan
      : undefined
  }

  /** The outlined room a point of the plan lies in, the smallest where outlines nest. */
  private outlineUnder(head: LayoutHead, at: PlanPosition): RoomOutline | undefined {
    const root = this.shownPlan()
    return root === undefined ? undefined : outlineAt(root, liveOutlines(head), at.x, at.y)
  }

  /**
   * The rooms a writer may outline on this plan: the rooms inside the plan's room (`roomsOf`, one
   * spelling each), and any room already outlined that no device or plan is filed in any more.
   */
  private outlineRooms(head: LayoutHead): readonly string[] {
    const rooms = roomsOf(this.devices, displayOrder(), [head])
      .map((room) => room.spellings[0])
      .filter((room) => isWithinRoom(room, head.room))
    const keys = new Set(rooms.map(roomPathKey))
    const outlined = liveOutlines(head)
      .map((outline) => outline.room)
      .filter((room) => !keys.has(roomPathKey(room)))
    return [...rooms, ...outlined]
  }

  private startOutlining(head: LayoutHead): void {
    const [first] = this.outlineRooms(head)
    if (first === undefined) return
    this.outlining = new OutlineSession(first)
    this.highlighted = undefined
    this.announcement = ''
    this.saveFailure = undefined
  }

  /** Back to view mode, every unsaved outline dropped, the leave question withdrawn. */
  private endOutlining(): void {
    if (this.outlining === undefined) return
    this.querySelector<LeaveDialog>('leave-dialog')?.withdraw()
    this.outlining = undefined
    this.highlighted = undefined
    this.saveFailure = undefined
  }

  /** Escape leaves the mode without saving, unless it is closing the room picker. */
  private onOutlineKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || this.outlining === undefined) return
    // Not while saving: the save lands whatever Escape does, so "not saved" would be untrue.
    if (this.saving || (event.target as Element).closest('wa-select') !== null) return
    event.preventDefault()
    this.endOutlining()
    this.announcement = msg('The outlines were not saved.')
    void this.updateComplete.then(() =>
      this.querySelector<HTMLElement>('[data-outline-rooms]')?.focus(),
    )
  }

  /** Outlines the chosen room with a shape, or takes its outline off; says which. */
  private chooseShape(head: LayoutHead, shape: ShapePath, number: number): void {
    const outlining = this.saving ? undefined : this.outlining
    if (outlining === undefined) return
    const room = outlining.room
    this.announcement =
      outlining.choose(head, shape) === 'cleared'
        ? msg(str`${room} is no longer outlined.`, {
            desc: 'Announced when a room’s outline is taken off a plan.',
          })
        : msg(str`${room} is outlined by shape ${number}.`, {
            desc: 'Announced when a shape of a plan is chosen as a room’s outline.',
          })
    this.requestUpdate()
  }

  /** A click on the plan while outlining: the smallest eligible shape under it. */
  private onOutlineClick(head: LayoutHead, event: MouseEvent): void {
    const root = this.shownPlan()
    const at = this.pointerPosition(head, event)
    if (root === undefined || at === undefined) return
    const shape = shapeAtPoint(root, at.x, at.y)
    if (shape === undefined) {
      this.announcement = msg('There is no shape to outline a room with there.')
      return
    }
    const key = shape.join('/')
    const number = this.shapesOf(root).findIndex(({ path }) => path.join('/') === key) + 1
    this.chooseShape(head, shape, number)
  }

  /** Saves the outlines of the session: the drawing, with `data-mm-room` woven, then the head. */
  private saveOutlines(): Promise<void> {
    const outlining = this.outlining
    if (outlining === undefined) return Promise.resolve()
    return this.writeHead(
      (fresh, _devices, at) => ({
        ...fresh,
        outlines: outlinesAfter(fresh, outlining.changes, at),
      }),
      () => this.endOutlining(),
      msg('The room outlines are saved.'),
    )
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
    // While placing, the markers and the lists show the working set, not the stored head.
    const shown =
      this.session === undefined ? head : { ...head, placements: this.session.placements(head) }
    const { placed, unplaced } = layoutDevices(shown, this.devices, displayOrder())

    return html`
      <div class="wa-stack wa-gap-l" @keydown=${(event: KeyboardEvent) => this.onOutlineKey(event)}>
        <div class="wa-stack wa-gap-3xs">
          <a class="app-back" href="#/rooms">${msg('Back to rooms')}</a>
          <div class="wa-split wa-align-items-center wa-gap-s">
            <h1>${head.title}</h1>
            ${this.renderActions()}
          </div>
          <span class="app-empty" data-layout-room>${roomBreadcrumb(head.room)}</span>
          ${projectLine(this.projectName)}
        </div>
        ${this.renderExportFailure()}
        ${this.renderPlacingBar(head)}
        <div class="wa-flank:end wa-align-items-start wa-gap-l app-layout">
          ${this.renderPicture(head, placed)}
          ${this.renderList(head, placed, unplaced)}
        </div>
        <!-- Always present, so every move is announced (WCAG 4.1.3); read, not shown. -->
        <div class="wa-visually-hidden" role="status" aria-live="polite" data-placing-status>
          ${this.announcement}
        </div>
        ${this.renderDeleteDialog(head)}
        <leave-dialog></leave-dialog>
      </div>
    `
  }

  /**
   * The layout's ⋯ menu: both downloads, once the plan is on screen and not while placing, when
   * the file would not show the moves yet to be saved. The icon names the menu (WCAG 4.1.2).
   */
  private renderActions(): TemplateResult | typeof nothing {
    if (this.plan !== 'shown' || this.session !== undefined || this.outlining !== undefined) {
      return nothing
    }
    return html`
      <wa-dropdown
        data-layout-actions
        placement="bottom-end"
        @wa-select=${(event: CustomEvent<{ item: Element }>) => {
          const file = event.detail.item.getAttribute('data-export')
          if (file === 'woven' || file === 'plan') void this.onExport(file)
        }}
      >
        <wa-button slot="trigger" appearance="plain" ?loading=${this.exporting}>
          <wa-icon name="ellipsis-vertical" label=${msg('Plan actions')}></wa-icon>
        </wa-button>
        <wa-dropdown-item data-export="woven" ?disabled=${this.exporting}>
          <wa-icon slot="icon" name="download"></wa-icon>
          ${msg('Download plan with devices')}
        </wa-dropdown-item>
        <wa-dropdown-item data-export="plan" ?disabled=${this.exporting}>
          <wa-icon slot="icon" name="image"></wa-icon>
          ${msg('Download original plan')}
        </wa-dropdown-item>
      </wa-dropdown>
    `
  }

  /** Why the last download offered no file, in words that say what to do. */
  private renderExportFailure(): TemplateResult | typeof nothing {
    const failure = this.exportFailure
    if (failure === undefined) return nothing
    const words = {
      gone: msg('The plan was not downloaded. It may have been deleted on another device.'),
      unavailable: msg(
        'The plan was not downloaded: its drawing is not on this device. Try again when this device is online.',
      ),
      unshowable: msg('This plan cannot be shown, so it cannot be downloaded.'),
      error: msg('The plan was not downloaded. Try again.'),
    }
    return html`<wa-callout variant="danger" data-export-failure>
      <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
      ${words[failure]}
    </wa-callout>`
  }

  /**
   * Place devices, in view mode, for a writer once the plan is on screen; Save and Cancel, with
   * how to place, in placing mode.
   */
  private renderPlacingBar(head: LayoutHead): TemplateResult | typeof nothing {
    if (this.outlining !== undefined) return this.renderOutlineBar(head)
    if (this.session === undefined) {
      return this.plan === 'shown' && projectIsEditable()
        ? html`<div class="wa-cluster wa-gap-s">
            <wa-button data-place-devices appearance="outlined" @click=${() => this.startPlacing(head)}>
              <wa-icon slot="start" name="map"></wa-icon>
              ${msg('Place devices')}
            </wa-button>
            ${
              this.outlineRooms(head).length === 0
                ? nothing
                : html`<wa-button
                    data-outline-rooms
                    appearance="outlined"
                    @click=${() => this.startOutlining(head)}
                  >
                    <wa-icon slot="start" name="draw-polygon"></wa-icon>
                    ${msg('Outline rooms')}
                  </wa-button>`
            }
          </div>`
        : nothing
    }
    return html`
      <div class="wa-stack wa-gap-s" data-placing-bar>
        <p class="app-empty">
          ${msg('Choose a device, then click the plan or move it with the arrow keys. Shift moves it further, Enter keeps it there, Escape puts it back and Delete takes it off the plan.')}
        </p>
        ${
          this.saveFailure === undefined
            ? nothing
            : html`<wa-callout variant="danger" data-placing-failure>
                <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                ${
                  this.saveFailure === 'storage'
                    ? msg('The positions were not saved. Try again.')
                    : refusedChangeMessage(this.saveFailure)
                }
              </wa-callout>`
        }
        <div class="wa-cluster wa-gap-s">
          <wa-button
            data-save-placing
            variant="brand"
            ?loading=${this.saving}
            @click=${() => void this.savePlacing()}
          >
            <wa-icon slot="start" name="check"></wa-icon>
            ${msg('Save positions')}
          </wa-button>
          <wa-button
            data-cancel-placing
            appearance="outlined"
            ?disabled=${this.saving}
            @click=${() => this.endPlacing()}
          >
            <wa-icon slot="start" name="xmark"></wa-icon>
            ${msg('Cancel')}
          </wa-button>
        </div>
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
            ? html`<div
                class="app-plan"
                ?data-placing=${this.session !== undefined}
                @click=${(event: MouseEvent) => this.onPlanClick(head, event)}
              >
                <mm-plan-canvas .label=${head.title}></mm-plan-canvas>
                ${this.renderOutlines(head)}
                <div
                  class="app-plan-markers"
                  ?hidden=${this.plan !== 'shown' || this.outlining !== undefined}
                >
                  ${repeat(
                    placed,
                    // Keyed by device: a rename or deletion arriving mid-drag reorders the
                    // markers, and an unkeyed list would hand the captured button to another
                    // device (security review of #461).
                    (entry) => entry.device._id,
                    (entry) =>
                      this.session === undefined
                        ? this.renderMarker(entry)
                        : this.renderPlacingMarker(head, entry),
                  )}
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

  /**
   * A marker in placing mode: a button, so Tab, Enter and Space behave as people expect, with the
   * same 24 px minimum target as a link. The selected one carries a ring the plan cannot cover,
   * since the markers live outside the canvas's shadow root.
   *
   * A native `<button>`, not `<wa-button>`, deliberately, as the spec says: the marker is a dot
   * positioned and sized on the plan's overlay, the same box as the view mode's `<a>` marker, and
   * a `<wa-button>` draws its own surface inside a shadow root (control height, padding, label)
   * that would have to be undone through `::part(base)`. Its name is an `aria-label`, which on a
   * `<wa-button>` host does not reach the inner button (found in PR 7's e2e run), and the drag
   * captures the pointer on the element the events arrive at.
   */
  private renderPlacingMarker(
    head: LayoutHead,
    { device, left, top }: PlacedDevice,
  ): TemplateResult {
    const uuid = uuidOf(device._id) ?? ''
    const draft = device.status === 'draft'
    const name = shownName(device)
    return html`<button
      type="button"
      class="app-plan-marker"
      data-marker
      data-device=${uuid}
      ?data-draft=${draft}
      ?data-selected=${this.session?.selected === uuid}
      aria-label=${draft ? msg(str`${name}, draft`, { desc: 'A draft device on a plan.' }) : name}
      title=${name}
      style=${styleMap({ left: `${left}%`, top: `${top}%` })}
      @click=${() => {
        if (this.session?.selected !== uuid) this.selectDevice(head, uuid)
      }}
      @keydown=${(event: KeyboardEvent) => this.onMarkerKey(head, uuid, event)}
      @pointerdown=${(event: PointerEvent) => this.onMarkerPointerDown(head, uuid, event)}
      @pointermove=${(event: PointerEvent) => this.onMarkerPointerMove(head, uuid, event)}
      @pointerup=${(event: PointerEvent) => this.onMarkerPointerUp(head, uuid, event)}
      @pointercancel=${(event: PointerEvent) => this.onMarkerPointerUp(head, uuid, event)}
    ></button>`
  }

  /**
   * The outlined rooms over the plan (#464): an `<svg>` with the plan's `viewBox`, outside the
   * canvas's shadow root so the plan's CSS cannot hide or fake it, drawing a copy of each outline's
   * geometry; and a label per room.
   *
   * In view mode the label is a link to the room's devices and a tap on the outline follows it.
   * The drawing is `aria-hidden`: the label is the room's one entry for assistive technology and
   * the keyboard. While placing or outlining nothing here takes a pointer, so a click reaches the
   * plan. While outlining, the shape whose list entry has focus is highlighted.
   */
  private renderOutlines(head: LayoutHead): TemplateResult | typeof nothing {
    const root = this.shownPlan()
    if (root === undefined) return nothing
    const outlines = this.outlining?.outlines(head) ?? liveOutlines(head)
    const drawn = outlines.flatMap((outline) => {
      const overlay = shapeOverlay(root, outline.shape)
      const centre = shapeLabelPoint(root, outline.shape)
      return overlay === undefined || centre === undefined ? [] : [{ outline, overlay, centre }]
    })
    const highlight =
      this.outlining === undefined || this.highlighted === undefined
        ? undefined
        : shapeOverlay(root, this.highlighted)
    if (drawn.length === 0 && highlight === undefined) return nothing
    const linked = this.session === undefined && this.outlining === undefined
    return html`<div class="app-plan-outlines" ?data-linked=${linked}>
      <svg
        viewBox=${head.viewBox.join(' ')}
        preserveAspectRatio="xMidYMid meet"
        aria-hidden="true"
        @click=${(event: MouseEvent) => {
          const room = (event.target as Element).closest('[data-outline-room]')
          if (linked && room !== null) {
            window.location.hash = devicesInRoomHref(room.getAttribute('data-outline-room') ?? '')
          }
        }}
      >
        ${drawn.map(({ outline, overlay }) => outlineShape(overlay, outline.room))}
        ${highlight === undefined ? nothing : outlineShape(highlight, undefined)}
      </svg>
      ${drawn.map(({ outline, centre }) => {
        const { left, top } = markerOffset(head.viewBox, centre.x, centre.y)
        const place = styleMap({ left: `${left}%`, top: `${top}%` })
        return linked
          ? html`<a
              class="app-plan-outline-label"
              data-outline-label
              href=${devicesInRoomHref(outline.room)}
              aria-label=${msg(str`Devices in ${outline.room}`, {
                desc: 'The name of a room’s label on a plan, a link to the devices in it.',
              })}
              title=${outline.room}
              style=${place}
            >${roomName(outline.room)}</a>`
          : html`<span class="app-plan-outline-label" aria-hidden="true" style=${place}
              >${roomName(outline.room)}</span
            >`
      })}
    </div>`
  }

  /**
   * Outline rooms, in place of Place devices: how it works, the room to outline, Save and Cancel.
   */
  private renderOutlineBar(head: LayoutHead): TemplateResult {
    const outlining = this.outlining as OutlineSession
    const rooms = this.outlineRooms(head)
    return html`
      <div class="wa-stack wa-gap-s" data-outline-bar>
        <p class="app-empty" data-outline-instructions>
          ${
            this.manyShapes()
              ? msg(
                  'Choose a room, then click its shape on the plan or enter its number. Choosing the room’s own shape again takes its outline off. Escape leaves without saving.',
                )
              : msg(
                  'Choose a room, then click its shape on the plan or choose the shape in the list. Choosing the room’s own shape again takes its outline off. Escape leaves without saving.',
                )
          }
        </p>
        ${
          this.saveFailure === undefined
            ? nothing
            : html`<wa-callout variant="danger" data-placing-failure>
                <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                ${
                  this.saveFailure === 'storage'
                    ? msg('The outlines were not saved. Try again.')
                    : refusedChangeMessage(this.saveFailure)
                }
              </wa-callout>`
        }
        <wa-select
          class="app-outline-room"
          data-outline-room-picker
          label=${msg('Room to outline')}
          value=${String(Math.max(0, rooms.indexOf(outlining.room)))}
          @change=${(event: Event) => {
            const chosen = rooms[Number((event.target as HTMLInputElement).value)]
            if (chosen !== undefined) outlining.room = chosen
            this.requestUpdate()
          }}
        >
          ${rooms.map((room, index) => html`<wa-option value=${String(index)}>${room}</wa-option>`)}
        </wa-select>
        <div class="wa-cluster wa-gap-s">
          <wa-button
            data-save-outlines
            variant="brand"
            ?loading=${this.saving}
            ?disabled=${!outlining.changed}
            @click=${() => void this.saveOutlines()}
          >
            <wa-icon slot="start" name="check"></wa-icon>
            ${msg('Save outlines')}
          </wa-button>
          <wa-button
            data-cancel-outlines
            appearance="outlined"
            ?disabled=${this.saving}
            @click=${() => this.endOutlining()}
          >
            <wa-icon slot="start" name="xmark"></wa-icon>
            ${msg('Cancel')}
          </wa-button>
        </div>
      </div>
    `
  }

  /**
   * The keyboard's way to outline (#464): every eligible shape of the plan, numbered in document
   * order, as a button saying which room it outlines; past {@link SHAPE_LIST_LIMIT} shapes, a
   * shape number instead. Shapes have no names, so a number and a highlight on the plan while
   * the entry has focus or the pointer stand in for one.
   */
  private renderShapeList(head: LayoutHead): TemplateResult {
    const root = this.shownPlan()
    const outlines = this.outlining?.outlines(head) ?? []
    const shapes = root === undefined ? [] : this.shapesOf(root)
    const roomOf = (path: ShapePath) =>
      outlines.find((outline) => outline.shape.join('/') === path.join('/'))?.room
    return html`
      <aside class="wa-stack wa-gap-m app-layout-devices">
        <section class="wa-stack wa-gap-xs" data-outline-shapes>
          <h2 class="app-layout-heading">${msg('Shapes on the plan')}</h2>
          ${
            shapes.length > SHAPE_LIST_LIMIT
              ? this.renderShapeNumber(head, shapes)
              : this.renderShapeButtons(head, shapes, roomOf)
          }
        </section>
      </aside>
    `
  }

  /**
   * A shape by its number, for a plan with more shapes than a list can hold (security review of
   * #464). Typing a number highlights the shape, as focusing a list entry does, and the button
   * outlines the chosen room with it. Chosen over a virtualised list: a list of thousands of
   * unnamed shapes is no use to a keyboard or a screen reader however it is rendered, while a
   * number is one field, and the click on the plan still finds a shape by where it is.
   */
  private renderShapeNumber(
    head: LayoutHead,
    shapes: ReturnType<typeof eligibleShapes>,
  ): TemplateResult {
    const chosen = (input: Element | null) => {
      const value = Number((input as HTMLInputElement | null)?.value)
      return Number.isInteger(value) ? shapes[value - 1] : undefined
    }
    return html`
      <p class="app-empty" data-shapes-many>
        ${msg(
          str`This plan has ${shapes.length} shapes, too many to list. Click a shape on the plan, or enter its number.`,
          {
            desc: 'Instead of the list of shapes on a plan with very many of them.',
          },
        )}
      </p>
      <wa-input
        type="number"
        data-shape-number
        label=${msg('Shape number')}
        min="1"
        max=${shapes.length}
        @input=${(event: Event) => {
          this.highlighted = chosen(event.target as Element)?.path
        }}
      ></wa-input>
      <div class="wa-cluster">
        <wa-button
          data-choose-shape-number
          appearance="outlined"
          @click=${() => {
            const input = this.querySelector('[data-shape-number]')
            const shape = chosen(input)
            if (shape === undefined) {
              this.announcement = msg(str`Enter a shape number from 1 to ${shapes.length}.`, {
                desc: 'Said when the shape number entered is not one of the plan’s shapes.',
              })
              return
            }
            this.chooseShape(head, shape.path, Number((input as HTMLInputElement).value))
          }}
        >
          ${msg('Outline with this shape')}
        </wa-button>
      </div>
    `
  }

  /** The numbered list of a plan's shapes, each a button saying which room it outlines. */
  private renderShapeButtons(
    head: LayoutHead,
    shapes: ReturnType<typeof eligibleShapes>,
    roomOf: (path: ShapePath) => string | undefined,
  ): TemplateResult {
    return html`
          <ol
            class="app-plain-list wa-stack wa-gap-2xs app-outline-shapes"
            @pointerleave=${() => {
              this.highlighted = undefined
            }}
          >
            ${shapes.map(({ path }, index) => {
              const room = roomOf(path)
              const show = () => {
                this.highlighted = path
              }
              return html`<li @focusin=${show} @pointerenter=${show}>
                <wa-button
                  size="s"
                  appearance=${room === undefined ? 'plain' : 'outlined'}
                  data-shape=${path.join('/')}
                  @click=${() => this.chooseShape(head, path, index + 1)}
                >
                  ${
                    room === undefined
                      ? msg(str`Shape ${index + 1}`, { desc: 'A shape of a plan, by number.' })
                      : msg(str`Shape ${index + 1}, ${room}`, {
                          desc: 'A shape of a plan, by number, and the room it outlines.',
                        })
                  }
                </wa-button>
              </li>`
            })}
          </ol>
    `
  }

  /**
   * The same devices as ordinary links, so anyone who cannot use the picture loses nothing. While
   * placing, each is a Place or Move button instead: the keyboard's way onto the plan.
   */
  private renderList(
    head: LayoutHead,
    placed: readonly PlacedDevice[],
    unplaced: readonly StoredDevice[],
  ): TemplateResult {
    if (this.outlining !== undefined) return this.renderShapeList(head)
    const entry = (device: StoredDevice, onPlan: boolean) => {
      const uuid = uuidOf(device._id) ?? ''
      const name = shownName(device)
      return html`
        <li class="wa-cluster wa-gap-xs" data-device=${uuid}>
          ${
            this.session === undefined
              ? html`<a href=${`#/devices/${uuid}`}>${name}</a>`
              : !isSafeUuid(uuid)
                ? html`<span>${name}</span>`
                : html`<span>${name}</span>
                  <wa-button
                    size="s"
                    appearance="outlined"
                    data-place=${uuid}
                    @click=${() => this.selectDevice(head, uuid)}
                  >
                    <!-- The device in the name, as Finish does it: in text, because an aria-label
                         on the host does not reach the button inside it. -->
                    ${onPlan ? msg('Move') : msg('Place')}<span class="wa-visually-hidden">: ${name}</span>
                  </wa-button>`
          }
          ${draftTag(device)}
        </li>
      `
    }
    return html`
      <aside class="wa-stack wa-gap-m app-layout-devices">
        <section class="wa-stack wa-gap-xs" data-placed>
          <h2 class="app-layout-heading">${msg('On this plan')}</h2>
          ${
            placed.length === 0
              ? html`<p class="app-empty">${msg('No device is on this plan yet.')}</p>`
              : html`<ul class="app-plain-list wa-stack wa-gap-2xs">${placed.map(({ device }) => entry(device, true))}</ul>`
          }
        </section>
        ${
          unplaced.length === 0
            ? nothing
            : html`<section class="wa-stack wa-gap-xs" data-unplaced>
                <h2 class="app-layout-heading">${msg('Not on the plan')}</h2>
                <ul class="app-plain-list wa-stack wa-gap-2xs">${unplaced.map((device) => entry(device, false))}</ul>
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

/**
 * The most shapes the outline mode lists as buttons. Past it a plan (a CAD export of thousands)
 * takes a shape by number instead: a button each froze the tab (security review of #464).
 */
const SHAPE_LIST_LIMIT = 200

/** The last segment of a room's path: what a plan labels the room with ("Kitchen"). */
function roomName(room: string): string {
  return splitRoomPath(room).at(-1) ?? room
}

/**
 * One outline's shape in the overlay: a copy of its geometry, by name, inside a group carrying
 * its transform. Attribute bindings, so a value is never markup. Tagged with its room, or as the
 * highlight when `room` is `undefined`.
 */
function outlineShape({ tag, geometry, transform }: ShapeOverlay, room: string | undefined) {
  const at = (name: string) => ifDefined(geometry[name])
  const tagged = ifDefined(room)
  const highlight = room === undefined
  const shape =
    tag === 'rect'
      ? svg`<rect x=${at('x')} y=${at('y')} width=${at('width')} height=${at('height')} rx=${at('rx')} ry=${at('ry')} data-outline-room=${tagged} ?data-outline-highlight=${highlight}></rect>`
      : tag === 'circle'
        ? svg`<circle cx=${at('cx')} cy=${at('cy')} r=${at('r')} data-outline-room=${tagged} ?data-outline-highlight=${highlight}></circle>`
        : tag === 'ellipse'
          ? svg`<ellipse cx=${at('cx')} cy=${at('cy')} rx=${at('rx')} ry=${at('ry')} data-outline-room=${tagged} ?data-outline-highlight=${highlight}></ellipse>`
          : tag === 'polygon'
            ? svg`<polygon points=${at('points')} data-outline-room=${tagged} ?data-outline-highlight=${highlight}></polygon>`
            : svg`<path d=${at('d')} data-outline-room=${tagged} ?data-outline-highlight=${highlight}></path>`
  return svg`<g transform=${transform}>${shape}</g>`
}

customElements.define('layout-view', LayoutView)
