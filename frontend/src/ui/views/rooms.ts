import './layout-import-dialog.js'
import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type PropertyDeclarations, type TemplateResult } from 'lit'
import type { DrawingFetch, ProjectRepositories, UnreadableLayout } from '../../data/index.js'
import {
  type LayoutHead,
  type Room,
  type RoomPathProblem,
  renameRoom,
  renameRoomLayouts,
  roomPathKey,
  roomPathProblem,
  roomsOf,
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
import { deviceCountText, draftCountText } from '../i18n/counts.js'
import { displayOrder } from '../i18n/localization.js'
import {
  problemMessage,
  refusedChangeMessage,
  type WriteRefusal,
  writeRefusalOf,
} from '../i18n/problems.js'
import { deleteNeedsConnectionText } from '../layouts/plan-messages.js'
import { fieldValue } from './device-form.js'
import { projectLine } from './project-line.js'
import { roomSpellings } from './room-breadcrumb.js'
import { devicesInRoomHref } from './room-filter.js'

/** What the open dialog is doing: renaming a room, or merging its spellings into one. */
interface Editing {
  readonly room: Room
  readonly merge: boolean
}

/**
 * The rooms of a project, and renaming one (ADR 0021).
 *
 * A room is not a document: it is the path its devices and its layout heads carry (ADR 0021,
 * amended by ADR 0023), so this page lists `roomsOf` both and a rename rewrites both
 * (`renameRoom`, `renameRoomLayouts`). A room appears when the first device or plan is filed
 * under it and goes when the last one leaves, so there is nothing to create, order or delete
 * here.
 *
 * A room whose devices spell it differently (`Kitchen`, `kitchen`) shows every spelling and a
 * Merge button. Merging is a rename to one name, so every spelling ends up the same.
 *
 * Each room lists its plans (#143) and offers **Add a plan**; the page offers it too, for a floor
 * plan imported before the floor's first device. **Download plans for offline use** fetches
 * every drawing of the project in one pull, for the person about to walk into a basement: the
 * routine sync leaves drawings on the server.
 *
 * @module
 */
export class RoomsView extends LitElement {
  /** Light DOM, so Web Awesome's global utility classes reach this markup. See `app-shell.ts`. */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties: PropertyDeclarations = {
    repositories: { attribute: false },
    fetchDrawing: { attribute: false },
    projectName: { attribute: false },
    unreadable: { state: true },
    importing: { state: true },
    downloading: { state: true },
    downloaded: { state: true },
    deleting: { state: true },
    deleteOffline: { state: true },
    devices: { state: true },
    layouts: { state: true },
    loaded: { state: true },
    failed: { state: true },
    refused: { state: true },
    editing: { state: true },
    renameProblem: { state: true },
    busy: { state: true },
  }

  declare repositories?: ProjectRepositories
  /** Bound by a test; otherwise the open project's `drawingFetch`, for downloads and deletions. */
  declare fetchDrawing?: DrawingFetch
  /** The open project's name, from the shell; see `projectLine`. */
  declare projectName: string
  /** Every device: the rooms are derived from them. */
  declare devices: readonly StoredDevice[]
  /**
   * Every readable layout head (#143): a plan keeps its room in existence, and moves with it.
   * Unreadable heads are left out: their room cannot be trusted, so they are not renamed either.
   */
  declare layouts: readonly LayoutHead[]
  /** Heads `readLayoutHead` refused: listed as "This plan cannot be shown", with Delete. */
  declare unreadable: readonly UnreadableLayout[]
  /** The room the import dialog was opened on (`''` from the page's button), or closed. */
  declare importing: string | undefined
  /** "Download plans for offline use" is running. */
  declare downloading: boolean
  /** How the last download ended: every plan here, some still missing, or no connection. */
  declare downloaded: 'all' | 'some' | 'failed' | undefined
  /** The unreadable plan whose deletion is being confirmed. */
  declare deleting: UnreadableLayout | undefined
  /** The confirmed deletion did nothing: its drawing had to be fetched first, and could not be. */
  declare deleteOffline: boolean
  declare loaded: boolean
  /** A read or a rename did not finish. */
  declare failed: boolean
  /**
   * Why the last rename was refused, when the project refused it: locked on this device (#303)
   * or holding data from a newer build (#373). Apart from {@link failed} because the sentence
   * differs: the project refuses the first write, so nothing was saved, and retrying cannot help
   * until the key arrives or the app is updated.
   */
  declare refused: WriteRefusal | undefined
  /** The room in the rename dialog, or `undefined` when it is closed. */
  declare editing: Editing | undefined
  /** Why the name last tried in the dialog is not a room path, until it is changed or closed. */
  declare renameProblem: RoomPathProblem | undefined
  declare busy: boolean

  constructor() {
    super()
    updateWhenLocaleChanges(this)
    this.projectName = ''
    this.devices = []
    this.layouts = []
    this.unreadable = []
    this.downloading = false
    this.loaded = false
    this.failed = false
    this.refused = undefined
    this.deleteOffline = false
    this.busy = false
  }

  private resolved: ProjectRepositories | undefined
  private repos(): ProjectRepositories {
    this.resolved ??= this.repositories ?? projectDatabase()
    return this.resolved
  }

  /** Re-reads when the reader moves to another project (#55). */
  private onProjectChanged = (): void => {
    this.resolved = undefined
    this.devices = []
    this.layouts = []
    this.unreadable = []
    this.editing = undefined
    this.importing = undefined
    this.downloaded = undefined
    this.downloading = false
    this.download += 1
    this.deleting = undefined
    void this.load()
  }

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
  }

  override disconnectedCallback(): void {
    window.removeEventListener(PROJECT_CHANGED, this.onProjectChanged)
    window.removeEventListener(PROJECT_DATA_CHANGED, this.onDataChanged)
    super.disconnectedCallback()
  }

  protected override firstUpdated(): void {
    void this.load()
  }

  /** Counts loads, so one from the previous project cannot land in this one. */
  private loadGeneration = 0

  private async load(): Promise<void> {
    const generation = ++this.loadGeneration
    try {
      const [devices, { heads, unreadable }] = await Promise.all([
        this.repos().devices.list(),
        this.repos().layouts.list(),
      ])
      if (generation !== this.loadGeneration) return
      this.devices = devices
      this.layouts = heads
      this.unreadable = unreadable
      this.loaded = true
      this.failed = false
      // Cleared by every successful read, like `failed`: `onRename` re-reads *before* it sets
      // the flag, so a fresh refusal still shows, and a read after the key arrived ends a stale
      // "after the next sync" (#303). A read still locked keeps nothing stale either: the
      // sentence returns with the next refused rename.
      this.refused = undefined
    } catch {
      // Not logged: a device document carries a setup code. The message says the one thing
      // that is certainly true — the rooms were not read, and nothing has been lost.
      if (generation === this.loadGeneration) this.failed = true
    }
  }

  /** In the interface's locale, so the list sorts as the device list does. */
  private rooms(): readonly Room[] {
    return roomsOf(this.devices, displayOrder(), this.layouts)
  }

  /**
   * Renames a room, or merges its spellings, by rewriting every device and layout head in it.
   *
   * `renameRoom` takes the whole subtree: renaming `Ground Floor` takes `Ground Floor/Kitchen`
   * with it. Renaming onto a room that exists files the devices there too, which is a merge and
   * the intended result. `renameRoomLayouts` does the same for plans, stamping `roomAt`, so an
   * offline rename still wins the head merge against a placement saved elsewhere on the old room
   * (#143), and re-keys the outlines of renamed rooms (#464). Heads are always local, so a plan
   * moves offline too, without its drawing.
   *
   * The documents are saved one at a time, devices first, so a failure can leave some renamed.
   * The page re-reads before reporting it, and a second attempt plans from what was saved: a
   * document already renamed is no longer in the old room, so it is not renamed twice.
   */
  private async onRename(room: Room, to: string): Promise<void> {
    const target = to.trim()
    // Answered in the dialog, which stays open: the footer button saves without the browser's
    // own validation, so returning silently would be a button that does nothing.
    const problem = roomPathProblem(target)
    if (problem !== null) {
      this.renameProblem = problem
      return
    }
    this.renameProblem = undefined
    this.editing = undefined

    const planned = renameRoom(this.devices, room.spellings[0], target)
    // The rename's moment, for `roomAt`. This browser's clock, as the repository's own stamps are.
    const plans = renameRoomLayouts(
      this.layouts,
      room.spellings[0],
      target,
      new Date().toISOString(),
    )
    if (planned.length === 0 && plans.length === 0) return

    this.busy = true
    this.refused = undefined
    let saved = 0
    try {
      for (const device of planned) {
        await this.repos().devices.save(device)
        saved += 1
      }
      for (const head of plans) {
        await this.repos().layouts.save(head)
        saved += 1
      }
      await this.load()
    } catch (error) {
      await this.load()
      // A refusal says "nothing was saved", which is only true of the first write: a key or a
      // newer marker can arrive mid-batch (#408 review). Part-way, the batch is reported as the
      // partial failure it is; the shell's own notice still says why, when it is a newer schema.
      const refusal = writeRefusalOf(error)
      if (refusal !== undefined && saved === 0) this.refused = refusal
      else this.failed = true
    } finally {
      this.busy = false
    }
  }

  /**
   * Fetches every drawing of the project that is not here yet, in one pull.
   *
   * The sanitiser is loaded too: it is reached with `import()`, so it is not in the shell's
   * precache, and a plan downloaded for the basement must also be drawable there.
   */
  private async onDownload(): Promise<void> {
    // A pull can take up to a minute. If the project changes meanwhile, its answer is about the
    // project left behind, so it lands only while this download is still the current one.
    const download = ++this.download
    const current = () => download === this.download
    this.downloading = true
    this.downloaded = undefined
    let outcome: 'all' | 'some' | 'failed'
    try {
      const fetch = this.fetchDrawing ?? drawingFetch(currentProjectDatabaseName())
      const [missing] = await Promise.all([
        this.repos().layouts.fetchDrawings(fetch),
        import('../layouts/sanitise.js'),
      ])
      // Still missing after a fetch that worked: deleted on another device, or written without
      // its plan. No connection would help, so `some` does not ask for one; each plan says
      // which when it is opened.
      outcome = missing.length === 0 ? 'all' : 'some'
    } catch {
      outcome = 'failed'
    }
    if (!current()) return
    this.downloaded = outcome
    this.downloading = false
  }

  /** Counts downloads and project changes, so only the current download reports. */
  private download = 0

  /** Deletes a plan that cannot be shown: its drawing, then its head. */
  private async onDeleteUnreadable(layout: UnreadableLayout): Promise<void> {
    this.busy = true
    this.refused = undefined
    this.deleteOffline = false
    try {
      const fetch = this.fetchDrawing ?? drawingFetch(currentProjectDatabaseName())
      const removal = await this.repos().layouts.remove(layout, fetch)
      // Nothing was written: the dialog stays open with the reason, for another try online.
      if (removal.kind === 'unavailable') {
        this.deleteOffline = true
        return
      }
      this.deleting = undefined
      await this.load()
    } catch (error) {
      this.deleting = undefined
      await this.load()
      const refusal = writeRefusalOf(error)
      if (refusal === undefined) this.failed = true
      else this.refused = refusal
    } finally {
      this.busy = false
    }
  }

  override render(): TemplateResult {
    const rooms = this.rooms()
    const editable = projectIsEditable()

    return html`
      <div class="wa-stack wa-gap-l">
        <div class="wa-stack wa-gap-3xs">
          <h1>${msg('Rooms')}</h1>
          ${projectLine(this.projectName)}
        </div>
        <p data-rooms-intro>${msg('A room appears when you add the first device to a new room.')}</p>
        ${this.renderPlanActions(editable)}

        ${
          this.failed
            ? html`<wa-callout variant="danger" data-rooms-failed>
                <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                ${msg('That did not finish. Some changes may have been saved. Check and try again.')}
              </wa-callout>`
            : ''
        }
        ${
          this.refused === undefined
            ? ''
            : html`<wa-callout
                variant="warning"
                ?data-rooms-locked=${this.refused === 'locked'}
                ?data-rooms-needs-update=${this.refused === 'update'}
              >
                <wa-icon slot="icon" name="circle-info"></wa-icon>
                ${refusedChangeMessage(this.refused)}
              </wa-callout>`
        }

        ${
          rooms.length === 0
            ? nothing
            : html`<ul class="wa-stack wa-gap-2xs" data-rooms>
                ${rooms.map((room) => this.renderRoom(room))}
              </ul>`
        }

        ${this.renderUnreadable(editable)}
        ${this.renderDialog()}
        ${
          this.importing === undefined
            ? nothing
            : html`<layout-import-dialog
                .repositories=${this.repos()}
                .room=${this.importing}
                .rooms=${this.roomPaths()}
                @layout-import-closed=${() => {
                  this.importing = undefined
                }}
              ></layout-import-dialog>`
        }
        ${this.renderDeleteDialog()}
      </div>
    `
  }

  /** Every room path the project spells, for the import dialog's spelling reuse. */
  private roomPaths(): readonly string[] {
    return [
      ...this.devices.flatMap((device) => (device.room === undefined ? [] : [device.room])),
      ...this.layouts.map((head) => head.room),
    ]
  }

  /** "Add a plan" for a new room, and "Download plans for offline use" with its outcome. */
  private renderPlanActions(editable: boolean): TemplateResult | typeof nothing {
    const offer = this.layouts.length > 0
    if (!editable && !offer) return nothing
    return html`
      <div class="wa-stack wa-gap-xs">
        <div class="wa-cluster wa-gap-s">
          ${
            editable
              ? html`<wa-button
                  data-add-plan-page
                  appearance="outlined"
                  @click=${() => {
                    this.importing = ''
                  }}
                >
                  <wa-icon slot="start" name="map"></wa-icon>
                  ${msg('Add a plan')}
                </wa-button>`
              : nothing
          }
          ${
            offer
              ? html`<wa-button
                  data-download-plans
                  appearance="outlined"
                  ?loading=${this.downloading}
                  @click=${() => void this.onDownload()}
                >
                  <wa-icon slot="start" name="download"></wa-icon>
                  ${msg('Download plans for offline use')}
                </wa-button>`
              : nothing
          }
        </div>
        <!-- Always present, so the outcome is announced when it arrives (WCAG 4.1.3). -->
        <p role="status" class="app-empty" data-download-status>
          ${
            this.downloaded === 'all'
              ? msg('Every plan of this project is on this device.')
              : this.downloaded === 'some'
                ? msg(
                    'Some plans could not be downloaded: they were deleted or are incomplete. Open one to see which.',
                  )
                : this.downloaded === 'failed'
                  ? msg('The plans could not be downloaded. Try again when this device is online.')
                  : ''
          }
        </p>
      </div>
    `
  }

  /** Heads that cannot be read: no room to file them under, so listed apart, with Delete. */
  private renderUnreadable(editable: boolean): TemplateResult | typeof nothing {
    if (this.unreadable.length === 0) return nothing
    return html`
      <section class="wa-stack wa-gap-xs">
        <h2 class="app-layout-heading">${msg('Plans that cannot be shown')}</h2>
        <ul class="app-plain-list wa-stack wa-gap-2xs">
          ${this.unreadable.map(
            (layout) => html`<li class="wa-split wa-gap-s" data-unreadable-plan>
              <span class="app-empty">${msg('This plan cannot be shown.')}</span>
              ${
                editable
                  ? html`<wa-button
                      data-delete-unreadable
                      size="s"
                      appearance="outlined"
                      variant="danger"
                      ?disabled=${this.busy}
                      @click=${() => {
                        this.deleting = layout
                      }}
                    >
                      ${msg('Delete')}
                    </wa-button>`
                  : nothing
              }
            </li>`,
          )}
        </ul>
      </section>
    `
  }

  /** Asks before deleting an unreadable plan (DESIGN, Confirm-Before-Destroy). */
  private renderDeleteDialog(): TemplateResult | typeof nothing {
    const layout = this.deleting
    if (layout === undefined) return nothing
    return html`
      <wa-dialog
        open
        label=${msg('Delete this plan?')}
        @wa-after-hide=${(event: Event) => {
          if (event.target !== event.currentTarget) return
          this.deleting = undefined
          this.deleteOffline = false
        }}
      >
        <div class="wa-stack wa-gap-m">
          <p>${msg('The plan and the positions of its devices are deleted on every device. The devices stay.')}</p>
          ${
            this.deleteOffline
              ? html`<wa-callout variant="warning" data-delete-offline>
                  <wa-icon slot="icon" name="circle-info"></wa-icon>
                  ${deleteNeedsConnectionText()}
                </wa-callout>`
              : nothing
          }
        </div>
        <wa-button slot="footer" data-dialog="close" appearance="outlined">${msg('Cancel')}</wa-button>
        <wa-button
          slot="footer"
          data-confirm-delete-unreadable
          variant="danger"
          ?loading=${this.busy}
          @click=${() => void this.onDeleteUnreadable(layout)}
        >
          ${msg('Delete this plan')}
        </wa-button>
      </wa-dialog>
    `
  }

  private renderRoom(room: Room): TemplateResult {
    const mixed = room.spellings.length > 1
    // Filed in exactly this room; a sub-room lists its own. In the locale's title order.
    const compare = displayOrder()
    const plans = this.layouts
      .filter((head) => roomPathKey(head.room) === room.key)
      .sort((a, b) => compare(a.title, b.title))

    return html`
      <li class="wa-split wa-gap-s" data-room data-room-key=${room.key}>
        <div class="wa-stack wa-gap-3xs">
          <!-- The first spelling in the link: the filter matches every spelling (by key), so any
               one of them lists the same devices. -->
          <a href=${devicesInRoomHref(room.spellings[0])} data-room-path>
            ${roomSpellings(room.spellings)}
          </a>
          <small class="app-empty" data-room-count>
            ${deviceCountText(room.deviceCount)}${
              // In words, so a count that includes unfinished work says so (#358).
              room.draftCount === 0
                ? ''
                : html` · <span data-room-drafts>${draftCountText(room.draftCount)}</span>`
            }
          </small>
          ${
            plans.length === 0
              ? nothing
              : html`<ul class="app-plain-list wa-cluster wa-gap-s" aria-label=${msg(str`Plans of ${room.spellings[0]}`)}>
                  ${plans.map(
                    (head) => html`<li>
                      <a data-room-plan href=${`#/layouts/${uuidOf(head._id) ?? ''}`}>
                        <wa-icon name="map"></wa-icon> ${head.title}
                      </a>
                    </li>`,
                  )}
                </ul>`
          }
        </div>

        ${
          // Absent, not disabled, on a project somebody may only read (#55).
          !projectIsEditable()
            ? ''
            : html`
                <div class="wa-cluster wa-gap-2xs">
                  ${
                    mixed
                      ? html`<wa-button
                          data-merge
                          size="s"
                          appearance="outlined"
                          ?disabled=${this.busy}
                          @click=${() => {
                            this.renameProblem = undefined
                            this.editing = { room, merge: true }
                          }}
                        >
                          ${msg('Merge')}
                        </wa-button>`
                      : ''
                  }
                  <wa-button
                    data-add-plan
                    appearance="plain"
                    ?disabled=${this.busy}
                    @click=${() => {
                      this.importing = room.spellings[0]
                    }}
                  >
                    <wa-icon name="map" label=${msg('Add a plan')}></wa-icon>
                  </wa-button>
                  <wa-button
                    data-rename
                    appearance="plain"
                    ?disabled=${this.busy}
                    @click=${() => {
                      this.renameProblem = undefined
                      this.editing = { room, merge: false }
                    }}
                  >
                    <wa-icon name="pen" label=${msg('Rename')}></wa-icon>
                  </wa-button>
                </div>
              `
        }
      </li>
    `
  }

  /**
   * The rename dialog, which is also the merge dialog.
   *
   * Prefilled with the first spelling either way. For a merge it says what saving does, because
   * "Rename" on a room that already looks right would otherwise read as a no-op.
   */
  private renderDialog(): TemplateResult | typeof nothing {
    const editing = this.editing
    if (editing === undefined) return nothing

    const save = (): void => {
      const value = fieldValue(this, '[data-rename-input]')
      void this.onRename(editing.room, value)
    }

    return html`
      <wa-dialog
        data-rename-dialog
        open
        label=${editing.merge ? msg('Merge the spellings') : msg('Rename the room')}
        @wa-after-hide=${(event: Event) => {
          // Only the dialog's own close: a select or tooltip inside it bubbles the same event.
          if (event.target !== event.currentTarget) return
          this.editing = undefined
          this.renameProblem = undefined
        }}
      >
        <form
          class="wa-stack wa-gap-m"
          @submit=${(event: Event) => {
            event.preventDefault()
            save()
          }}
        >
          <wa-input
            data-rename-input
            required
            value=${editing.room.spellings[0]}
            label=${msg('Room name')}
            hint=${
              this.renameProblem !== undefined
                ? renameProblemText(this.renameProblem)
                : editing.merge
                  ? msg('All devices in this room will use this name.')
                  : msg(
                      'Every device in this room, and in the rooms inside it, moves to the new name.',
                    )
            }
          ></wa-input>
        </form>
        <wa-button slot="footer" data-dialog="close" appearance="plain">${msg('Cancel')}</wa-button>
        <wa-button slot="footer" data-save-rename variant="brand" @click=${save}>
          ${editing.merge ? msg('Merge') : msg('Rename')}
        </wa-button>
      </wa-dialog>
    `
  }
}

/**
 * Why a new room name cannot be used, in the dialog's words. The doubled-slash case shares the
 * device form's message; an empty one gets its own, since "a device needs a room" would be the
 * wrong sentence in a dialog about renaming one.
 */
function renameProblemText(problem: RoomPathProblem): string {
  return problem === 'empty' ? msg('A room needs a name.') : problemMessage('roomPathEmptySegment')
}

customElements.define('rooms-view', RoomsView)
