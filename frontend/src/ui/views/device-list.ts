// Rendered by this view and by nothing in the shell, so imported here (#214): they travel in
// this view's lazy chunk rather than in the entry chunk every visitor parses before first paint.
import '@awesome.me/webawesome-pro/dist/components/badge/badge.js'
import '@awesome.me/webawesome-pro/dist/components/checkbox-group/checkbox-group.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown/dropdown.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown-item/dropdown-item.js'
import '@awesome.me/webawesome-pro/dist/components/option/option.js'
import '@awesome.me/webawesome-pro/dist/components/popover/popover.js'
import '@awesome.me/webawesome-pro/dist/components/select/select.js'
import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing } from 'lit'
import { isLockedDocument, type ProjectRepositories } from '../../data/index.js'
import {
  type BrowseOptions,
  browseDevices,
  countSelected,
  type DeviceGroup,
  type ExportSelection,
  type FacetCount,
  FIRST_LABEL,
  facetCounts,
  isSingleLabel,
  isWithinRoom,
  LABEL_STOCKS,
  type LabelStock,
  MAKER_LOOKUP_FAILED,
  MAKER_NOT_LISTED,
  MAKER_NOT_LOOKED_UP,
  MAKER_UNKNOWN,
  MM,
  manufacturerName,
  type PairingFacet,
  ROOM_PATH_SEPARATOR,
  roomPathBreadcrumb,
  type StoredDevice,
  selectForExport,
  splitRoomPath,
  TEST_VENDOR_NAME,
  uuidOf,
} from '../../domain/index.js'
import { PROJECT_CHANGED, PROJECT_DATA_CHANGED } from '../current-project.js'
import { projectDatabase, projectIsEditable } from '../db/project-database.js'
import { displayOrder } from '../i18n/localization.js'
import { shownManufacturer } from '../i18n/manufacturer.js'
import { lockedProjectMessage } from '../i18n/problems.js'
import {
  draftWords,
  inventoryFilename,
  inventoryLabels,
  labelsFilename,
  offerDownload,
} from '../pdf/download.js'
import { ExportCancelled, type InventoryProgress } from '../pdf/progress.js'
import { fieldValue } from './device-form.js'
import { draftTag, draftWord, finishButton, shownName } from './draft-marker.js'
import { pairingLabel, pairingTags } from './pairing-tags.js'
import { projectLine } from './project-line.js'
import { roomBreadcrumb, roomSpellings } from './room-breadcrumb.js'
import { devicesHref, filtersFromHash, type ListFacets } from './room-filter.js'

/**
 * The two PDF builders, loaded when somebody asks for a PDF.
 *
 * **`pdf-lib` is 40% of the bundle every visitor downloads, for a feature behind a button.**
 * Measured from the build's own sourcemaps: `pdf-lib` 212.5 kB, `@pdf-lib/standard-fonts`
 * 127.0 kB, `@pdf-lib/upng` 24.2 kB and `pako` 44.5 kB — 408 kB of the 1,022 kB entry chunk,
 * and nothing else in the application imports any of them. Somebody filing a device in a
 * basement on a phone downloaded a PDF writer to do it.
 *
 * Written as two named `import()` calls rather than one interpolated path, so the graph stays
 * exact — the same reasoning as `THEME_LOADERS` in `theme.ts` and `LOADERS` in
 * `i18n/localization.ts`.
 *
 * `ExportCancelled` is imported statically, from `pdf/progress.js`, which deliberately has no
 * dependencies: it is needed in a `catch` that has to run whether or not the load resolved, and
 * importing it from `pdf/inventory.js` would pull `pdf-lib` back into the entry chunk and undo
 * this without a single test going red. `scripts/check-lazy-pdf.mjs` is what makes that
 * impossible rather than merely commented.
 */
const inventoryBuilder = () => import('../pdf/inventory.js')
const labelBuilder = () => import('../pdf/labels.js')

/** A single label's size as it is sold, `62 × 29 mm`: what the print dialog must be set to. */
const labelSize = (stock: LabelStock): string =>
  `${Math.round(stock.labelWidth / MM)} × ${Math.round(stock.labelHeight / MM)} mm`

/**
 * The Excel builder (#295), loaded the same way and for the same reason: the workbook writer
 * is only wanted once somebody presses Export, so it travels in a chunk of its own rather than
 * in the entry bundle. `scripts/check-lazy-xlsx.mjs` keeps this an `import()` the way
 * `check-lazy-pdf.mjs` does for the two above.
 */
const xlsxBuilder = () => import('../xlsx/export.js')

/**
 * A filter choice that removes itself when pressed: a small pill button ending in a cross.
 *
 * A button rather than `wa-tag with-remove`, whose remove button is out of the tab order: a
 * tag could only be removed by mouse (WCAG 2.2 2.1.1). Its name is the choice then "Remove",
 * so a screen reader says what pressing it takes away.
 *
 * @param text what is chosen, e.g. `Manufacturer: IKEA`
 * @param onRemove lifts the choice
 * @param facet the property, for `data-active-filter`; absent for the room, which is
 *   `data-room-filter`
 */
function removableChoice(text: string, onRemove: () => void, facet?: string) {
  return html`<wa-button
    size="s"
    pill
    appearance="filled-outlined"
    data-active-filter=${facet ?? nothing}
    ?data-room-filter=${facet === undefined}
    @click=${onRemove}
  >
    ${text}
    <wa-icon slot="end" name="xmark" label=${msg('Remove')}></wa-icon>
  </wa-button>`
}

/**
 * The device list: rooms, in order, with what is in them.
 *
 * Every decision about *which* devices and *in what order* is `browseDevices` in `core` — a
 * pure function over plain data, so "search matches the room path" is a millisecond-long test
 * with no DOM. What is left here is genuinely a rendering job, plus the one thing `core`
 * cannot know: the locale to order names in.
 *
 * M2-8 adds editing, moving and disabling from here; the shell does not change when it does.
 */
export class DeviceListView extends LitElement {
  // Light DOM: Web Awesome's utility classes are global CSS and do not cross a shadow
  // boundary. `static styles` is not used for the same reason — Lit only adopts it into
  // shadow roots. App CSS lives in styles/app.css.
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    repositories: { attribute: false },
    projectName: { attribute: false },
    devices: { state: true },
    room: { state: true },
    facets: { state: true },
    loaded: { state: true },
    failed: { state: true },
    query: { state: true },
    includeDisabled: { state: true },
    exporting: { state: true },
    exportProgress: { state: true },
    exportFailed: { state: true },
    exportLocked: { state: true },
    selected: { state: true },
    labelsOpen: { state: true },
    labelStock: { state: true },
    download: { attribute: false },
  }

  /** Bound by a test to a database of its own; resolved to the real one otherwise. */
  declare repositories?: ProjectRepositories
  /** The open project's name, from the shell; see `projectLine`. */
  declare projectName: string
  declare devices: readonly StoredDevice[]
  /**
   * The room the list is filtered to, from `#/devices?room=…`, or `undefined` for every room.
   *
   * Read from the address rather than held as a control's state, so the Rooms page can link to
   * it and the browser's Back button undoes it.
   */
  declare room: string | undefined
  /**
   * The manufacturer, product and pairing choices (#394), from the address like {@link room}:
   * `#/devices?maker=IKEA&pairing=ble`. Back undoes a choice, and a shared link keeps them.
   * "Show disabled devices" is in the address too ({@link includeDisabled}).
   */
  declare facets: ListFacets
  /**
   * Whether the first read has finished.
   *
   * Kept apart from `devices.length === 0`, because those are different facts: one is "you
   * have no devices", the other is "we have not looked yet". Showing the empty message during
   * the read would tell a user with a full catalogue that it is gone.
   */
  declare loaded: boolean
  /**
   * The catalogue could not be read.
   *
   * A third state, and the one that was missing. `loaded` separates *you have no devices* from
   * *we have not looked yet*; a rejected read is neither, and without somewhere to put it the
   * page rendered its header, its search box and nothing else — indistinguishable from a broken
   * application, to somebody standing in front of the device they came to look up.
   */
  declare failed: boolean
  declare query: string
  declare includeDisabled: boolean
  /** Whether an export is running. Guards a second press landing on the same work. */
  declare exporting: boolean
  /** How far along, so a long export says what it is doing rather than appearing to hang. */
  declare exportProgress: InventoryProgress | undefined
  declare exportFailed: boolean
  /** The last export was refused because the project is locked on this device (#303). */
  declare exportLocked: boolean
  /**
   * Which devices are ticked, by full document id.
   *
   * A set rather than a flag on each device: the devices are re-read from the database and
   * re-derived by `browseDevices` on every change, so a flag would be lost on the next read,
   * and the selection has to outlive a search the user types while choosing.
   */
  declare selected: ReadonlySet<string>
  /** Whether the label-sheet options are showing. */
  declare labelsOpen: boolean
  /** Which stock the sheet is laid out for. Defaults to the common European address label. */
  declare labelStock: LabelStock
  /**
   * How the finished bytes reach the user. Bound by a test.
   *
   * A seam because the real one clicks a link: in a test browser that is a download prompt,
   * or a file written into whatever directory the run happens to have — neither of which a
   * test should cause, and both of which are invisible when they go wrong.
   */
  declare download?: (bytes: Uint8Array, filename: string) => void

  constructor() {
    super()
    // Subscribes this component to locale changes; without it the view keeps rendering the
    // strings that were active when it first rendered.
    updateWhenLocaleChanges(this)
    this.exporting = false
    this.exportProgress = undefined
    this.exportFailed = false
    this.exportLocked = false
    this.selected = new Set()
    this.labelsOpen = false
    this.labelStock = LABEL_STOCKS[0] as LabelStock
    this.projectName = ''
    this.devices = []
    // The room, the facets and "show disabled" (#428) all come from the address.
    this.readAddress()
    this.loaded = false
    this.failed = false
    this.query = ''
  }

  protected override firstUpdated(): void {
    void this.load()
  }

  /**
   * The repositories to use, resolving the default on first use.
   *
   * Property bindings are committed before the first update, so a bound value is already in
   * place by the time this runs; only the application reaches for the real database. The
   * result is cached in a plain field rather than written back to `repositories`, which is
   * reactive: assigning to it from inside `firstUpdated` schedules a second update for
   * nothing, and Lit says so in dev mode.
   */
  private resolved: ProjectRepositories | undefined
  private repos(): ProjectRepositories {
    this.resolved ??= this.repositories ?? projectDatabase()
    return this.resolved
  }

  /**
   * Re-reads everything when the reader moves to another project (#55).
   *
   * The repositories are resolved once and held, because re-resolving on every render would
   * open a second handle on the same database and fire every change feed twice. So a switch has
   * to say so, and this is where that is heard.
   */
  private onProjectChanged = (): void => {
    this.resolved = undefined
    // A running export is abandoned, and that is a security property rather than tidiness:
    // the document under construction holds the pairing codes of the project it was started
    // from, and finished after the switch it would be downloaded under the new project's view.
    this.cancelExport()
    // Cleared, not left showing the old project's devices while the new ones arrive. A list
    // that keeps them is a list showing another building's contents under this building's name.
    this.devices = []
    // In the new project's terms nothing has been read yet, and the old project's failure is
    // not this project's failure. Both are re-established by the load below.
    this.loaded = false
    this.failed = false
    // The old project's lock is not this project's either; a refusal here re-establishes it.
    this.exportLocked = false
    void this.load()
  }

  /**
   * Counts loads, so one from the previous project cannot land in this one.
   *
   * A switch starts a second `load` while the first is still reading, and the first can finish
   * last — leaving project A's devices on screen with project B selected. The same guard
   * `theme.ts` and `app-shell.ts` use, for the same reason.
   */
  private loadGeneration = 0

  /**
   * Re-reads the same project: replication brought documents down, or Refresh was pressed.
   * The load generation keeps an older read from landing after this one.
   */
  private onDataChanged = (): void => {
    void this.load()
  }

  override connectedCallback(): void {
    super.connectedCallback()
    window.addEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.addEventListener(PROJECT_DATA_CHANGED, this.onDataChanged)
    window.addEventListener('hashchange', this.onHashChange)
  }

  override disconnectedCallback(): void {
    window.removeEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.removeEventListener(PROJECT_DATA_CHANGED, this.onDataChanged)
    window.removeEventListener('hashchange', this.onHashChange)
    super.disconnectedCallback()
  }

  /**
   * Follows the room filter in the address. The shell keeps this element when only the query
   * changes (`#/devices` to `#/devices?room=…` is the same route), so the view has to listen.
   */
  private onHashChange = (): void => {
    this.readAddress()
  }

  /** Takes the room and the facet choices from the address. */
  private readAddress(): void {
    const filters = filtersFromHash(window.location.hash)
    this.room = filters.room
    this.facets = filters.facets
    this.includeDisabled = filters.disabled
  }

  /**
   * Writes the list's choices into the address. Applied to the view at once as well, rather
   * than only when the `hashchange` arrives: the event is asynchronous, and a list that lags a
   * tick behind the box just ticked looks broken. The event then re-reads the same choices.
   */
  private writeAddress(next: {
    readonly room: string | undefined
    readonly facets: ListFacets
    readonly disabled: boolean
  }): void {
    this.room = next.room
    this.facets = next.facets
    this.includeDisabled = next.disabled
    window.location.hash = devicesHref({
      ...(next.room === undefined ? {} : { room: next.room }),
      facets: next.facets,
      disabled: next.disabled,
    })
  }

  /** Writes new facet choices into the address, keeping the room and "show disabled". */
  private chooseFacets(facets: ListFacets): void {
    this.writeAddress({ room: this.room, facets, disabled: this.includeDisabled })
  }

  /** Writes "show disabled" into the address (#428), keeping the room and the facets. */
  private chooseDisabled(disabled: boolean): void {
    this.writeAddress({ room: this.room, facets: this.facets, disabled })
  }

  /** How many choices narrow or widen the list: facet values, plus "show disabled". */
  private activeFilterCount(): number {
    const { makers, products, pairing } = this.facets
    return makers.length + products.length + pairing.length + (this.includeDisabled ? 1 : 0)
  }

  private async load(): Promise<void> {
    const generation = ++this.loadGeneration
    const repositories = this.repos()

    try {
      const devices = await repositories.devices.list()
      // A read started under the previous project can finish after the new one has loaded, and
      // assigning it here would put project A's devices on screen with project B selected.
      if (generation !== this.loadGeneration) return

      this.devices = devices
      this.loaded = true
      // A read with nothing locked in it means the key has arrived since the refusal, and a
      // sentence promising the export "after the next sync" would now be stale (#303).
      if (!devices.some(isLockedDocument)) this.exportLocked = false
    } catch {
      // Everything the local database can refuse arrives here as one shape: PouchDB flattens
      // every IndexedDB failure into `status: 500, name: 'indexed_db_went_bad'`, and the
      // underlying DOMException name survives only in an undocumented `reason` field. So there
      // is one message rather than four guesses, and it says the one thing that is certainly
      // true — the devices were not read, and nothing has been lost.
      //
      // The error is deliberately not logged. A device document carries a setup code.
      this.failed = true
    }
  }

  /**
   * What to show, decided in `core`.
   *
   * The collator is the one thing `core` cannot supply: ordering is locale-dependent, and that
   * package holds no ambient locale on purpose. This view already knows which locale it is
   * rendering in, so it passes one — which is what puts `Ärmelleuchte` before `Zuluft` in
   * German rather than after it.
   */
  private groups(): readonly DeviceGroup[] {
    return browseDevices(this.devices, this.browseOptions())
  }

  /** Everything that narrows the list, for {@link groups} and the filter's counts alike. */
  private browseOptions(): BrowseOptions {
    return {
      query: this.query,
      ...(this.room === undefined ? {} : { room: this.room }),
      includeDisabled: this.includeDisabled,
      facets: this.facets,
      compare: displayOrder(),
      // The stored name is English; people search for what the interface shows (#248).
      testVendorTerm: msg('Test vendor'),
      // A draft is found by the word its marker shows (#358).
      draftTerm: draftWord(),
    }
  }

  private onSearch(event: Event): void {
    const value = (event.target as { value?: unknown }).value
    this.query = typeof value === 'string' ? value : ''
  }

  private onToggleDisabled(event: Event): void {
    this.chooseDisabled((event.target as { checked?: unknown }).checked === true)
  }

  /**
   * The heading for a group, including the group with no room.
   *
   * A room is shown as a breadcrumb, `Attic › Studio` (#242): the groups are flat and a parent
   * with no devices of its own has no heading, so the lineage has to be in the heading itself.
   * See {@link roomBreadcrumb}.
   */
  private groupLabel(group: DeviceGroup) {
    // An empty path means a device with no room (a document from before ADR 0021). Naming it
    // rather than leaving a blank heading is what stops it looking like a rendering fault.
    return group.path === '' ? msg('Without a room') : roomSpellings(group.spellings)
  }

  /**
   * The export control beside a room heading (#242).
   *
   * A room export takes the room *with its sub-rooms* (`selectForExport`). On a top-level
   * heading that is one button, worded by whether there is anything below to take. On a
   * sub-room heading it is a menu: the room itself, then each level above it. That menu is the
   * only way to export a parent that holds no devices itself, because such a parent has no
   * heading of its own to put a button on.
   *
   * Every item says exactly what it exports, `Ground Floor, and its sub-rooms`, and carries the
   * path in `data-export-room`, as the single button does.
   *
   * @param group the room the heading is for; nothing is offered for devices without a room
   * @param groups everything on screen, to tell whether a room has sub-rooms to take with it
   */
  private renderRoomExport(group: DeviceGroup, groups: readonly DeviceGroup[]) {
    if (group.path === '') return nothing

    const hasRoomsBelow = (path: string) =>
      groups.some(
        (other) => other.path !== path && other.path !== '' && isWithinRoom(other.path, path),
      )
    const segments = splitRoomPath(group.path)
    // When the list is narrowed a room export takes only what is shown, so it says how many
    // (#394): "Export this room" would read as the whole room.
    const shownIn = (path: string) =>
      this.narrowed() ? countSelected(groups, { kind: 'room', path }) : undefined
    const single = shownIn(group.path)

    if (segments.length === 1) {
      return html`<wa-button
        data-export-room=${group.path}
        size="s"
        appearance="plain"
        ?disabled=${this.exporting}
        @click=${() => void this.onExport({ kind: 'room', path: group.path })}
      >
        <wa-icon slot="start" name="file-pdf"></wa-icon>
        ${
          single !== undefined
            ? msg(str`Export ${single} shown in this room`)
            : hasRoomsBelow(group.path)
              ? msg('Export this room and its sub-rooms')
              : msg('Export this room')
        }
      </wa-button>`
    }

    // The room itself first, then each level above it, nearest first.
    const levels = segments.map((_, index) =>
      segments.slice(0, segments.length - index).join(ROOM_PATH_SEPARATOR),
    )
    return html`<wa-dropdown
      data-export-menu=${group.path}
      @wa-select=${(event: CustomEvent<{ item: Element }>) => {
        const path = event.detail.item.getAttribute('data-export-room')
        if (path !== null) void this.onExport({ kind: 'room', path })
      }}
    >
      <wa-button slot="trigger" size="s" appearance="plain" with-caret ?disabled=${this.exporting}>
        <wa-icon slot="start" name="file-pdf"></wa-icon>
        ${msg('Export…')}
      </wa-button>
      ${levels.map(
        (path) => html`<wa-dropdown-item data-export-room=${path}>
          ${roomBreadcrumb(path)}${
            // A phrase after the name rather than a sentence around it: the name is markup (the
            // breadcrumb), and the check-i18n scan reads text in an html template given to msg
            // as unwrapped.
            hasRoomsBelow(path)
              ? msg(', and its sub-rooms', {
                  desc: 'Follows a room name in the export menu: "Ground Floor, Kitchen, and its sub-rooms".',
                })
              : nothing
          }${
            shownIn(path) === undefined
              ? nothing
              : msg(str` (${shownIn(path)} shown)`, {
                  desc: 'Follows a room in the export menu when the list is filtered.',
                })
          }
        </wa-dropdown-item>`,
      )}
    </wa-dropdown>`
  }

  /**
   * A stable id for a group's heading, for the section's `aria-labelledby`.
   *
   * From the group's position rather than the path, because a path holds spaces and slashes
   * and an id may not. Positions are unique within one render, which is all `aria-labelledby`
   * needs. Prefixed per list instance, so two lists on one page (a test, or a future split view)
   * cannot point a section at the other list's heading — `aria-labelledby` resolves the first
   * match.
   */
  private headingId(index: number): string {
    return `${this.instanceId}-room-${index}`
  }

  /** Distinguishes this list's ids from another's. See {@link headingId}. */
  private readonly instanceId = `device-list-${++DeviceListView.instances}`

  /** How many lists have been made, for {@link instanceId}. */
  private static instances = 0

  /** Ticks or unticks one device. */
  private toggleSelected(id: string): void {
    const next = new Set(this.selected)
    if (!next.delete(id)) next.add(id)
    this.selected = next
  }

  /**
   * What the catalogue says the device is: `IKEA · TRADFRI bulb` (#393).
   *
   * Missing data is stated rather than hidden, because a blank line reads as a rendering fault
   * and says nothing about whether asking again could help: a code that names no product, never
   * asked, asked and not listed, or a test vendor the ledger never lists. Catalogue text is untrusted (it comes from the
   * ledger, or by sync from any client), so it is bound as text and Lit escapes it.
   *
   * @returns the line, or `nothing` for a product found with no names (nothing true to say)
   */
  private renderCatalog(device: StoredDevice) {
    const names = [
      shownManufacturer(manufacturerName(device), msg('Test vendor')),
      device.productName,
    ].filter((name): name is string => name !== undefined && name !== '')
    // Names first, whatever the source says: a device from before `catalogSource` existed can
    // carry names with no source, and what it carries is still true.
    if (names.length > 0) {
      return html`<small class="app-empty" data-catalog="named">${names.join(' · ')}</small>`
    }
    switch (device.catalogSource) {
      case undefined:
        // No vendor id means a code that names no product (an 11-digit manual code, or a draft
        // with no code yet): no lookup will ever happen, so "not yet" would promise one.
        return device.vendorId === undefined
          ? html`<small class="app-empty" data-catalog="unknown">${msg('Manufacturer unknown')}</small>`
          : html`<small class="app-empty" data-catalog="not-looked-up">${msg('Not looked up yet')}</small>`
      case 'missing':
        return html`<small class="app-empty" data-catalog="not-listed">${msg('Not in the CSA ledger')}</small>`
      case 'unusable':
        // The catalogue refused the code (400/422): nothing is known about the ledger (#427).
        return html`<small class="app-empty" data-catalog="unusable">${msg('Couldn’t look this code up')}</small>`
      case 'test-vendor':
        return html`<small class="app-empty" data-catalog="test-vendor">${msg('Test vendor')}</small>`
      default:
        return nothing
    }
  }

  /**
   * One device, as a card (#393): its name, what it is, where it is, and how it pairs.
   *
   * **Never the pairing code.** It stays on the device page, so a screenshot of the list never
   * captures every code in the house (decided 2026-12-16). The pairing *method* is shown,
   * which is decoded from the code but does not reveal it.
   *
   * The name is the link, not the card: the checkbox and the Finish button are targets of their
   * own, and a card-sized link would swallow them, so ticking a device would also open it.
   */
  private renderDevice(device: StoredDevice) {
    const tags = pairingTags(device)
    return html`
      <li ?data-disabled=${device.disabled} data-device-id=${device._id}>
        <wa-card class="app-device">
          <div class="wa-flank wa-align-items-start wa-gap-s">
            <wa-checkbox
              data-select
              ?checked=${this.selected.has(device._id)}
              @change=${() => this.toggleSelected(device._id)}
            >
              <!-- The label is the checkbox's content (wa-checkbox has no label attribute),
                   hidden because the card's heading already says it visibly. -->
              <span class="wa-visually-hidden">${msg(str`Select ${shownName(device)}`)}</span>
            </wa-checkbox>
            <div class="wa-stack wa-gap-2xs">
              <div class="wa-cluster wa-gap-xs">
                <h3 class="app-device-name">
                  <a class="app-device-row" href="#/devices/${uuidOf(device._id) ?? ''}">${shownName(device)}</a>
                </h3>
                ${draftTag(device)}
                ${device.disabled ? html`<wa-tag size="s" variant="neutral" data-disabled-tag>${msg('Disabled')}</wa-tag>` : nothing}
              </div>
              ${this.renderCatalog(device)}
              ${device.spot === undefined ? nothing : html`<small data-spot>${device.spot}</small>`}
              ${
                tags.length === 0
                  ? nothing
                  : html`<div class="wa-cluster wa-gap-2xs" role="group" aria-label=${msg('Pairing')} data-pairing>${tags}</div>`
              }
              <!-- Only for a draft (#358), and only where it can be saved (#55). -->
              ${projectIsEditable() ? finishButton(device) : nothing}
            </div>
          </div>
        </wa-card>
      </li>
    `
  }

  private renderGroup(group: DeviceGroup, index: number, groups: readonly DeviceGroup[]) {
    const count = group.devices.length
    const headingId = this.headingId(index)
    return html`
      <!-- Named by its heading, so the export control inside is announced in context: every
           sub-room's trigger says "Export…", and the section says which room it belongs to. -->
      <section
        class="wa-stack wa-gap-2xs"
        data-room=${group.path}
        aria-labelledby=${headingId}
      >
        <div class="wa-cluster wa-gap-s app-room-heading">
          <h2 id=${headingId}>${this.groupLabel(group)}</h2>
          <wa-badge variant="neutral">${count}</wa-badge>
          <!-- Per room, because "print the labels for the kitchen" is the request people
               actually have, and ticking eleven boxes to make it is not an answer. Absent for
               devices with no room: there is no room there to export. -->
          ${this.renderRoomExport(group, groups)}
        </div>
        <ul class="wa-grid wa-gap-s app-device-list">
          ${group.devices.map((device) => this.renderDevice(device))}
        </ul>
      </section>
    `
  }

  /**
   * The words for a manufacturer value: the name, or what stands in for one (#394).
   *
   * The test vendor's stored name is English, so it is translated here as on the card.
   */
  private makerLabel(value: string): string {
    if (value === MAKER_NOT_LOOKED_UP) return msg('Not looked up yet')
    if (value === MAKER_NOT_LISTED) return msg('Not in the CSA ledger')
    if (value === MAKER_LOOKUP_FAILED) return msg('Couldn’t look this code up')
    if (value === MAKER_UNKNOWN) return msg('Manufacturer unknown')
    if (value === TEST_VENDOR_NAME) return msg('Test vendor')
    return value
  }

  /**
   * One property's choices as a labelled checkbox group (#394).
   *
   * Each box carries its count, so a person sees what ticking it would show before they do.
   * Ticking writes the address; the list follows from there.
   */
  private renderFacetGroup<T extends string>(
    facet: 'maker' | 'product' | 'pairing',
    label: string,
    offered: readonly FacetCount<T>[],
    chosen: readonly T[],
    labelOf: (value: T) => string,
    write: (next: readonly T[]) => ListFacets,
  ) {
    if (offered.length === 0) return nothing
    return html`<wa-checkbox-group data-facet=${facet} label=${label} size="s">
      ${offered.map(
        ({ value, count }) => html`<wa-checkbox
          value=${value}
          .checked=${chosen.includes(value)}
          @change=${(event: Event) => {
            const ticked = (event.target as { checked?: unknown }).checked === true
            const rest = chosen.filter((other) => other !== value)
            this.chooseFacets(write(ticked ? [...rest, value] : rest))
          }}
        >
          ${labelOf(value)} (${count})
        </wa-checkbox>`,
      )}
    </wa-checkbox-group>`
  }

  /**
   * The Filter button and its popover (#394): manufacturer, product, pairing method, and
   * whether disabled devices show: every way of narrowing the list besides search and room.
   *
   * A popover rather than a dialog: it is a quick, non-modal choice beside the list it changes,
   * and Web Awesome's popover closes on Escape and outside clicks. The counts come from
   * `facetCounts`, over everything *but* the property counted, so the products offered narrow
   * to the chosen manufacturers.
   */
  private renderFilter() {
    const counts = facetCounts(this.devices, this.browseOptions())
    const { makers, products, pairing } = this.facets
    const active = this.activeFilterCount()
    return html`
      <wa-button id=${this.filterButtonId} data-filter-button appearance="outlined">
        <wa-icon slot="start" name="filter"></wa-icon>
        ${msg('Filter')}
        ${
          active === 0
            ? nothing
            : html`<wa-badge slot="end" pill aria-hidden="true">${active}</wa-badge>
                <span class="wa-visually-hidden">${msg(str`, active filters: ${active}`)}</span>`
        }
      </wa-button>
      <wa-popover for=${this.filterButtonId} placement="bottom-end" class="app-filter-popover">
        <div class="wa-stack wa-gap-m">
          ${this.renderFacetGroup(
            'maker',
            msg('Manufacturer'),
            counts.makers,
            makers,
            (value) => this.makerLabel(value),
            (next) => ({ ...this.facets, makers: next }),
          )}
          ${this.renderFacetGroup(
            'product',
            msg('Product'),
            counts.products,
            products,
            (value) => value,
            (next) => ({ ...this.facets, products: next }),
          )}
          ${this.renderFacetGroup<PairingFacet>(
            'pairing',
            msg('Pairing method'),
            counts.pairing,
            pairing,
            pairingLabel,
            (next) => ({ ...this.facets, pairing: next }),
          )}
          <wa-checkbox
            data-include-disabled
            size="s"
            .checked=${this.includeDisabled}
            @change=${this.onToggleDisabled}
          >
            ${msg('Show disabled devices')}
          </wa-checkbox>
        </div>
      </wa-popover>
    `
  }

  /** The popover's anchor id, per list instance for the reason {@link headingId} gives. */
  private get filterButtonId(): string {
    return `${this.instanceId}-filter`
  }

  /**
   * The choices in force, as removable tags, with Clear all and how many devices are shown.
   *
   * The count is a polite live region (`role="status"`), so a screen reader hears the result of
   * a tick or a search without leaving the control (WCAG 2.2 4.1.3). It says something only
   * when the list is narrowed: "12 of 12 shown" after every keystroke would be noise.
   */
  private renderActiveFilters(groups: readonly DeviceGroup[]) {
    const { makers, products, pairing } = this.facets
    const remove = (next: ListFacets) => () => this.chooseFacets(next)
    const tag = (facet: string, text: string, onRemove: () => void) =>
      removableChoice(text, onRemove, facet)
    const shown = groups.reduce((sum, group) => sum + group.devices.length, 0)
    const total = this.devices.length
    const anyChoice = this.room !== undefined || this.activeFilterCount() > 0
    return html`
      <div class="wa-cluster wa-gap-xs wa-align-items-center">
        ${this.renderRoomFilter()}
        ${makers.map((value) =>
          tag(
            'maker',
            // "Manufacturer: Manufacturer unknown" would say it twice.
            value === MAKER_UNKNOWN
              ? msg('Manufacturer unknown')
              : msg(str`Manufacturer: ${this.makerLabel(value)}`),
            remove({ ...this.facets, makers: makers.filter((other) => other !== value) }),
          ),
        )}
        ${products.map((value) =>
          tag(
            'product',
            msg(str`Product: ${value}`),
            remove({ ...this.facets, products: products.filter((other) => other !== value) }),
          ),
        )}
        ${pairing.map((value) =>
          tag(
            'pairing',
            msg(str`Pairing: ${pairingLabel(value)}`),
            remove({ ...this.facets, pairing: pairing.filter((other) => other !== value) }),
          ),
        )}
        ${
          this.includeDisabled
            ? tag('disabled', msg('Disabled devices shown'), () => this.chooseDisabled(false))
            : nothing
        }
        ${
          anyChoice
            ? html`<wa-button data-clear-filters size="s" appearance="plain" @click=${this.clearFilters}>
                ${msg('Clear all')}
              </wa-button>`
            : nothing
        }
        <small class="app-empty" role="status" data-shown-count>
          ${this.loaded && shown !== total ? msg(str`${shown} of ${total} devices shown`) : ''}
        </small>
      </div>
    `
  }

  /** Lifts every choice: the room, the facets and "show disabled". The search stays typed. */
  private clearFilters = (): void => {
    this.writeAddress({
      room: undefined,
      facets: { makers: [], products: [], pairing: [] },
      disabled: false,
    })
    // Clear all removes itself, and focus would fall to the page (WCAG 2.2 2.4.3). The Filter
    // button is where the choices it lifted were made, so it is where focus goes.
    void this.updateComplete.then(() => {
      ;(this.querySelector('[data-filter-button]') as HTMLElement | null)?.focus()
    })
  }

  /** Whether anything but "show disabled" narrows the list, so the exports must say so. */
  private narrowed(): boolean {
    const { makers, products, pairing } = this.facets
    return (
      this.room !== undefined ||
      this.query.trim() !== '' ||
      makers.length + products.length + pairing.length > 0
    )
  }

  /**
   * The room the list is filtered to, as a choice that removes the filter when pressed.
   *
   * Removing it goes back to `#/devices` rather than clearing a field, so the address and the
   * list never disagree and Back returns to the filtered list.
   */
  private renderRoomFilter() {
    if (this.room === undefined) return nothing
    // Built outside the template: the i18n scan cannot follow a nested template that itself
    // has a substitution, and would read the rest of the file as unwrapped text.
    const label = msg(str`Room: ${roomPathBreadcrumb(this.room)}`, {
      desc: 'A removable filter above the device list.',
    })
    // The other choices stay: removing the room lifts the room, nothing else.
    return removableChoice(label, () => {
      window.location.hash = devicesHref({ facets: this.facets, disabled: this.includeDisabled })
    })
  }

  /**
   * What to say when there is nothing to show. Three different facts, three sentences.
   *
   * Telling a user with a full catalogue that it is empty because they mistyped a word is the
   * kind of small lie that makes people distrust an application. The third case is the one
   * that is easy to miss and was: with every device disabled and the box unticked, there is
   * nothing to show and *nothing was searched for*, so the search sentence would appear with an
   * empty pair of quotes in it - blaming the user for a filter they did not notice they had on.
   */
  private renderEmpty() {
    if (this.devices.length === 0) return html`<p class="app-empty">${msg('No devices yet.')}</p>`

    // A filter to a room nothing is in any more: a link from before a rename, or typed by hand.
    // Said before the other two, because neither the search nor the disabled box is the cause.
    const { room } = this
    if (
      room !== undefined &&
      browseDevices(this.devices, { room, includeDisabled: true }).length === 0
    ) {
      return html`<p class="app-empty" data-no-devices-in-room>
        ${msg(str`No devices in “${roomPathBreadcrumb(room)}”.`)}
      </p>`
    }

    const query = this.query.trim()
    const { makers, products, pairing } = this.facets
    if (query === '' && makers.length + products.length + pairing.length > 0) {
      return html`<p class="app-empty" data-no-filter-match>
        ${msg('No devices match the chosen filters.')}
      </p>`
    }
    if (query === '') {
      // Reached only when the disabled filter hid everything: `browseDevices` returns nothing,
      // yet there are devices and no search. Naming the control is the point - the remedy is
      // one tick away and the message has to say which one.
      return html`<p class="app-empty">
        ${msg('Every device you have is disabled. Tick "Show disabled devices" under Filter to see them.')}
      </p>`
    }

    if (makers.length + products.length + pairing.length > 0) {
      return html`<p class="app-empty">
        ${msg(str`Nothing matches “${query}” with the chosen filters.`)}
      </p>`
    }
    return html`<p class="app-empty">${msg(str`Nothing matches “${query}”.`)}</p>`
  }

  /**
   * Whether an export has been asked for that this one should abandon.
   *
   * A counter rather than a boolean: a cancelled export and a *newer* export are the same
   * thing to the one being abandoned, and both have to stop the loop that is already running.
   */
  private exportToken = 0

  /**
   * Refuses an export of a project locked on this device, and says so (#303).
   *
   * The same gate as the project archive (`archive/project-export.ts`), for the same reason: a
   * locked read carries no codes, so a PDF or a sheet built from it would be an inventory with
   * every commissioning secret missing — handed to a client, it reads as complete. Checked
   * over every device read rather than the selection: the key state is per project, and an
   * empty selection must not let a locked project through.
   *
   * @returns true when the export must not run
   */
  private refusedAsLocked(): boolean {
    this.exportLocked = this.devices.some(isLockedDocument)
    if (this.exportLocked) this.exportFailed = false
    return this.exportLocked
  }

  /** Stops whatever export is running. */
  private cancelExport(): void {
    this.exportToken += 1
    this.exporting = false
    this.exportProgress = undefined
  }

  /**
   * Exports what is on screen.
   *
   * What is on screen, not what is in the database: the export takes the same groups the list
   * is rendering, so the search and the disabled filter apply to it exactly as the user sees
   * them. M3-2 turns that into a deliberate choice rather than a consequence.
   */
  private async onExport(selection: ExportSelection = { kind: 'all' }): Promise<void> {
    // `!this.loaded` besides the buttons' `disabled`, because a programmatic click does not
    // honour it: before the first read succeeds there is nothing to export, and an empty
    // inventory handed to a client reads as an empty building.
    if (this.exporting || !this.loaded) return
    if (this.refusedAsLocked()) return
    const token = ++this.exportToken
    this.exporting = true
    this.exportFailed = false
    this.exportProgress = { done: 0, total: 0 }

    try {
      // Narrowed from what is on screen, never from the raw device list. That is what makes
      // "disabled devices are excluded unless explicitly included" true for every selection
      // rather than for the default one: a device the user cannot see is not in `groups()`,
      // so no amount of selecting can reach it.
      const chosen = selectForExport(this.groups(), selection)
      const { buildInventoryPdf } = await inventoryBuilder()
      const bytes = await buildInventoryPdf(chosen, {
        labels: inventoryLabels(),
        onProgress: (progress) => {
          if (token === this.exportToken) this.exportProgress = progress
        },
        cancelled: () => token !== this.exportToken,
      })
      if (token !== this.exportToken) return
      ;(this.download ?? offerDownload)(bytes, inventoryFilename())
    } catch (error) {
      // A cancelled export is not a failure, and saying so would be the application
      // complaining about something the user asked for.
      if (error instanceof ExportCancelled) return
      // Not logged: the document being built contains setup passcodes, and an error carrying
      // one into a console is exactly the leak this project keeps saying it will not have.
      if (token === this.exportToken) this.exportFailed = true
    } finally {
      if (token === this.exportToken) {
        this.exporting = false
        this.exportProgress = undefined
      }
    }
  }

  /**
   * Exports what is on screen as an Excel workbook (#295).
   *
   * The same narrowing as {@link onExport}, so the sheet, the PDF and the screen agree about
   * what the project contains. It shares `exporting` and the token with the PDF exports —
   * from the user's side there is one export running or none — but sets no progress: building
   * rows of text is quick enough that a progress callout would only flicker, so the callout
   * (gated on `exportProgress`) stays down.
   */
  private async onExportXlsx(): Promise<void> {
    // The same three refusals as onExport, for the same reasons.
    if (this.exporting || !this.loaded) return
    if (this.refusedAsLocked()) return
    const token = ++this.exportToken
    this.exporting = true
    this.exportFailed = false

    try {
      const chosen = selectForExport(this.groups(), { kind: 'all' })
      const { buildDeviceXlsx, offerXlsxDownload, xlsxFilename } = await xlsxBuilder()
      const bytes = await buildDeviceXlsx(chosen)
      if (token !== this.exportToken) return
      ;(this.download ?? offerXlsxDownload)(bytes, xlsxFilename())
    } catch {
      // Not logged, as in onExport: the workbook carries setup passcodes.
      if (token === this.exportToken) this.exportFailed = true
    } finally {
      if (token === this.exportToken) this.exporting = false
    }
  }

  /**
   * Exports labels for whatever is selected, or for everything when nothing is.
   *
   * Sharing `exporting`, the progress callout and the cancel button with the inventory export,
   * because from the user's side there is one export running or none — two independent
   * "exporting" states would let both start at once and both write a file.
   */
  private async onExportLabels(): Promise<void> {
    // The same three refusals as onExport, for the same reasons. The dialog closes first either
    // way, so the refusal is read on the page rather than hidden behind it.
    if (this.exporting || !this.loaded) return
    this.labelsOpen = false
    if (this.refusedAsLocked()) return
    const token = ++this.exportToken
    this.exporting = true
    this.exportFailed = false
    this.exportProgress = { done: 0, total: 0 }

    const start = {
      row: Number(fieldValue(this, '[data-label-row]')) || FIRST_LABEL.row,
      column: Number(fieldValue(this, '[data-label-column]')) || FIRST_LABEL.column,
    }

    try {
      const chosen = selectForExport(
        this.groups(),
        this.selected.size === 0 ? { kind: 'all' } : { kind: 'devices', ids: this.selected },
      )
      const { buildLabelPdf } = await labelBuilder()
      const bytes = await buildLabelPdf(chosen, {
        stock: this.labelStock,
        start,
        title: msg('Matter Manager labels'),
        noQrCode: msg('Filed from a pairing code'),
        withoutRoom: msg('Without a room'),
        drafts: draftWords(),
        onProgress: (progress) => {
          if (token === this.exportToken) this.exportProgress = progress
        },
        cancelled: () => token !== this.exportToken,
      })
      if (token !== this.exportToken) return
      ;(this.download ?? offerDownload)(bytes, labelsFilename())
    } catch (error) {
      if (error instanceof ExportCancelled) return
      if (token === this.exportToken) this.exportFailed = true
    } finally {
      if (token === this.exportToken) {
        this.exporting = false
        this.exportProgress = undefined
      }
    }
  }

  /** The label-sheet options: which stock, and where on a part-used sheet to begin. */
  private renderLabelDialog() {
    const stock = this.labelStock
    const single = isSingleLabel(stock)
    return html`
      <wa-dialog
        data-label-dialog
        label=${msg('Print labels')}
        ?open=${this.labelsOpen}
        @wa-after-hide=${(event: Event) => {
          // The stock chooser's listbox fires its own wa-after-hide, and it bubbles: read here,
          // choosing a stock closed the dialog.
          if (event.target === event.currentTarget) this.labelsOpen = false
        }}
      >
        <div class="wa-stack wa-gap-m">
          <wa-select
            data-label-stock
            label=${msg('Label stock')}
            value=${stock.code}
            @change=${(event: Event) => {
              const code = (event.target as { value?: string }).value
              this.labelStock =
                LABEL_STOCKS.find((candidate) => candidate.code === code) ?? this.labelStock
            }}
          >
            ${LABEL_STOCKS.map(
              (candidate) => html`
                <wa-option value=${candidate.code}>
                  ${
                    isSingleLabel(candidate)
                      ? msg(str`${candidate.code} — ${labelSize(candidate)}, one per page`)
                      : msg(
                          str`${candidate.code} — ${candidate.columns * candidate.rows} per sheet`,
                        )
                  }
                </wa-option>
              `,
            )}
          </wa-select>

          <!-- The small feature the issue calls disproportionately appreciated, and it is:
               nobody wants to waste most of a sheet to print four labels. A label printer's
               roll has nothing to skip, so it is not asked (#469). -->
          ${
            single
              ? nothing
              : html`<div class="wa-cluster wa-gap-s">
            <wa-input
              data-label-row
              type="number"
              min="1"
              max=${stock.rows}
              value="1"
              label=${msg('Start at row')}
            ></wa-input>
            <wa-input
              data-label-column
              type="number"
              min="1"
              max=${stock.columns}
              value="1"
              label=${msg('and column')}
            ></wa-input>
          </div>`
          }

          <wa-callout variant="neutral">
            <wa-icon slot="icon" name="circle-info"></wa-icon>
            <!-- Not a nicety. The label positions are absolute on the physical sheet, so a
                 printer scaling the page to fit puts every label over its die-cut. -->
            ${
              single
                ? // The driver takes its media size from the print dialog, not from the PDF, on
                  // most label printers: a mismatch is scaled or cropped, and only the user can
                  // set it (#469, ADR 0027).
                  msg(
                    str`Print at 100% and choose ${labelSize(stock)} as the paper size in the print dialog.`,
                  )
                : msg(
                    'Print at 100% — not "fit to page" — or the labels will not line up with the sheet.',
                  )
            }
          </wa-callout>
        </div>

        <wa-button slot="footer" data-dialog="close" appearance="plain">${msg('Cancel')}</wa-button>
        <wa-button
          slot="footer"
          data-print-labels
          variant="brand"
          @click=${() => void this.onExportLabels()}
        >
          ${single ? msg('Create the labels') : msg('Create the sheet')}
        </wa-button>
      </wa-dialog>
    `
  }

  override render() {
    const groups = this.groups()
    // Counted only when narrowed: an un-narrowed list with nothing in it (an empty project, or
    // every device disabled) still exports, as a page saying so, because a zero-page PDF does
    // not open (docs/tasks/todo-32.md). A narrowed list that shows nothing has a filter to
    // change instead, so its exports are refused.
    const shownCount = this.narrowed()
      ? groups.reduce((sum, group) => sum + group.devices.length, 0)
      : undefined
    // Labels take the ticked devices when any are ticked (see onExportLabels), so they count
    // and name those, not everything shown.
    const labelCount =
      this.selected.size === 0
        ? shownCount
        : countSelected(groups, { kind: 'devices', ids: this.selected })

    return html`
      <div class="wa-stack wa-gap-l">
        <div class="wa-split">
          <div class="wa-stack wa-gap-3xs">
            <h1>${msg('Devices')}</h1>
            ${projectLine(this.projectName)}
          </div>
          <div class="wa-cluster wa-gap-s">
            ${
              this.selected.size === 0
                ? ''
                : html`<wa-button
                    data-export-selected
                    appearance="outlined"
                    ?disabled=${this.exporting}
                    @click=${() => void this.onExport({ kind: 'devices', ids: this.selected })}
                  >
                    <wa-icon slot="start" name="file-pdf"></wa-icon>
                    <!-- Says how many, because "Export selection" on a page where the ticks
                         have scrolled out of view is a button whose effect is invisible. -->
                    ${msg(
                      str`Export ${countSelected(this.groups(), { kind: 'devices', ids: this.selected })} selected`,
                    )}
                  </wa-button>`
            }
            <!-- The three export buttons also wait for the first successful read: before it
                 — still reading, or the read failed — there is nothing to export, and a
                 disabled button beats a document of nothing but headers. On loaded, not on
                 failed: a project read once and then failing a refresh still has its data,
                 and exporting that is reading, which is what read access is for. -->
            <wa-button
              data-labels
              appearance="outlined"
              ?disabled=${this.exporting || !this.loaded || labelCount === 0}
              @click=${() => {
                this.labelsOpen = true
              }}
            >
              <wa-icon slot="start" name="tags"></wa-icon>
              ${
                this.selected.size > 0
                  ? msg(str`Labels for ${labelCount} selected`)
                  : shownCount === undefined
                    ? msg('Labels')
                    : msg(str`Labels for ${shownCount} shown`)
              }
            </wa-button>
            <wa-button
              data-export
              appearance="outlined"
              @click=${() => void this.onExport()}
              ?disabled=${this.exporting || !this.loaded || shownCount === 0}
            >
              <wa-icon slot="start" name="file-pdf"></wa-icon>
              ${
                // Says how many when the list is narrowed: the export takes what is shown, and
                // "Export PDF" on a filtered list reads as the whole project (#394).
                shownCount === undefined
                  ? msg('Export PDF')
                  : msg(str`Export ${shownCount} shown as PDF`)
              }
            </wa-button>
            <wa-button
              data-export-xlsx
              appearance="outlined"
              ?disabled=${this.exporting || !this.loaded || shownCount === 0}
              @click=${() => void this.onExportXlsx()}
            >
              <wa-icon slot="start" name="file-excel"></wa-icon>
              ${
                shownCount === undefined
                  ? msg('Export Excel')
                  : msg(str`Export ${shownCount} shown as Excel`)
              }
            </wa-button>
            ${
              // Absent, not disabled. A disabled button says "this is possible and you are
              // doing it wrong"; on a project somebody may only read, neither half is true
              // (#55). Labels and the PDF export stay: reading is what read access is for.
              projectIsEditable()
                ? html`
                    <wa-button data-add-device href="#/devices/new" variant="brand">
                      <wa-icon slot="start" name="plus"></wa-icon>
                      ${msg('Add a device')}
                    </wa-button>
                  `
                : ''
            }
          </div>
        </div>

        ${
          // Gated on the progress, not only on `exporting`: the Excel export shares the flag
          // (one export runs or none) but reports no progress, and only the PDF builders are
          // slow enough to need saying what they are doing.
          this.exporting && this.exportProgress !== undefined
            ? html`
                <wa-callout variant="neutral" data-export-progress>
                  <wa-icon slot="icon" name="file-pdf"></wa-icon>
                  <div class="wa-split wa-gap-m">
                    <span>
                      ${msg(
                        str`Building the PDF: ${this.exportProgress?.done ?? 0} of ${this.exportProgress?.total ?? 0} devices.`,
                      )}
                    </span>
                    <wa-button data-cancel-export size="s" appearance="plain" @click=${this.cancelExport}>
                      ${msg('Cancel')}
                    </wa-button>
                  </div>
                </wa-callout>
              `
            : ''
        }
        ${
          this.failed
            ? html`
                <wa-callout variant="danger" data-read-failed>
                  <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                  ${msg('Your devices could not be read from this browser’s storage. Nothing has been lost — reload to try again.')}
                </wa-callout>
              `
            : ''
        }
        ${
          this.exportLocked
            ? html`
                <wa-callout variant="warning" data-export-locked>
                  <wa-icon slot="icon" name="circle-info"></wa-icon>
                  ${lockedProjectMessage('export')}
                </wa-callout>
              `
            : ''
        }
        ${
          this.exportFailed
            ? html`
                <wa-callout variant="danger" data-export-failed>
                  <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                  ${
                    // Format-neutral, because the PDF, label and Excel exports all report here.
                    msg('The export could not be built. Nothing was saved; try again.')
                  }
                </wa-callout>
              `
            : ''
        }

        <div class="wa-stack wa-gap-s">
          <div class="wa-flank:end wa-gap-s wa-align-items-end">
            <wa-input
              data-search
              type="search"
              with-clear
              label=${msg('Search')}
              placeholder=${msg('Name, room, serial or product')}
              .value=${this.query}
              @input=${this.onSearch}
            ></wa-input>
            ${this.renderFilter()}
          </div>
          ${this.renderActiveFilters(groups)}
        </div>

        ${
          this.loaded && groups.length === 0
            ? this.renderEmpty()
            : html`<div class="wa-stack wa-gap-l">
                ${groups.map((group, index) => this.renderGroup(group, index, groups))}
              </div>`
        }

        ${this.renderLabelDialog()}
      </div>
    `
  }
}

customElements.define('device-list-view', DeviceListView)
