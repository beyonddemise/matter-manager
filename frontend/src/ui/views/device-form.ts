// Rendered by the device forms and by nothing in the shell, so imported here (#214): they
// travel in the forms' lazy chunks rather than in the entry chunk every visitor parses first.
import '@awesome.me/webawesome-pro/dist/components/combobox/combobox.js'
import '@awesome.me/webawesome-pro/dist/components/option/option.js'
import { msg, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, type PropertyDeclarations, type TemplateResult } from 'lit'
import { isConflict, type ProjectRepositories } from '../../data/index.js'
import {
  type CatalogNames,
  type DeviceFields,
  type DraftError,
  type DraftField,
  normaliseRoomPath,
  type Room,
  roomsOf,
  type StoredDevice,
  type Unsaved,
} from '../../domain/index.js'
import { PROJECT_CHANGED, PROJECT_DATA_CHANGED } from '../current-project.js'
import { projectDatabase } from '../db/project-database.js'
import { displayOrder } from '../i18n/localization.js'
import { shownManufacturer } from '../i18n/manufacturer.js'
import {
  lockedProjectMessage,
  needsUpdateMessage,
  problemMessage,
  type WriteRefusal,
  writeRefusalOf,
} from '../i18n/problems.js'

/**
 * Reads a form control's value defensively; controls report through DOM properties.
 *
 * Exported because both forms read their own extra controls with it — the setup code on the
 * add form, and whatever a later story adds.
 */
export function fieldValue(root: ParentNode, selector: string): string {
  const control = root.querySelector(selector) as { value?: unknown } | null
  return typeof control?.value === 'string' ? control.value : ''
}

/**
 * What the add form and the edit form have in common.
 *
 * They differ in one input — the setup code, which only a new device carries — and in what
 * they do on submit. Everything between those is the same: five controls, an error callout
 * that has to name a field, the room combobox's `wa-create` handling, and the rule that values
 * are written to controls imperatively rather than bound.
 *
 * That last one is the subtle one and the reason this is a base class rather than two files
 * that look alike: binding `.value` in the template means Lit rewrites every control on every
 * re-render, so the first validation error silently reverts everything the user had typed.
 *
 * **This defines no custom element.** It is a base, not a component.
 */
export abstract class DeviceFormView extends LitElement {
  /** Light DOM, so Web Awesome's global utility classes reach this markup. See `app-shell.ts`. */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  // Annotated rather than inferred: without it TypeScript pins this to the literal shape, and
  // a subclass adding its own properties is then an incompatible static override. Lit merges
  // the two maps at finalize time, so a subclass declares only what it adds.
  static override properties: PropertyDeclarations = {
    repositories: { attribute: false },
    rooms: { state: true },
    createdRoom: { state: true },
    error: { state: true },
    saving: { state: true },
    saveFailed: { state: true },
    roomsFailed: { state: true },
  }

  /**
   * Where devices are read and written.
   *
   * Bound by a test to an in-memory database; left unset in the application, where it resolves to
   * the real database on first use.
   */
  declare repositories?: ProjectRepositories
  /** The rooms the project's devices are in, for the combobox and for `matchRoom`. */
  declare rooms: readonly Room[]
  /**
   * One more path to offer than the rooms' first spellings: a room the user typed that no
   * device is in yet (see {@link onCreateRoom}), or the edited device's own spelling.
   */
  declare createdRoom: string
  // `| undefined` rather than `?:`: the field is cleared on a successful attempt, and under
  // `exactOptionalPropertyTypes` assigning `undefined` to an optional property is an error.
  declare error: DraftError | undefined
  declare saving: boolean
  /**
   * Why the last write was rejected, if it was. Distinct from a rejected *field*.
   *
   * Three reasons with three sentences: `storage` is worth retrying, `locked` (#303) is not — the
   * project's key has not reached this browser, and every retry is refused until it has — and
   * `changed` (#358) means the document moved on elsewhere while this form saved, so the form
   * has read it again and the next save goes through. Only the add form sets `changed`.
   */
  declare saveFailed: false | 'storage' | 'changed' | WriteRefusal
  /**
   * Whether the last refused write was refused as a conflict (a stale `_rev`), which the add form
   * answers by reading the draft again and retrying once rather than as "storage" (#358).
   */
  protected lastWriteConflicted = false
  /**
   * Whether the existing rooms could not be read.
   *
   * Not fatal — a room can be typed — but worth saying, because offering no suggestions
   * silently invites a second spelling of a room that outlives the failure that caused it.
   */
  declare roomsFailed: boolean

  constructor() {
    super()
    // Every component rendering a `msg()` needs this, and one that forgets keeps its old
    // strings while its neighbours change - a silent failure, hence the locale-switch test.
    updateWhenLocaleChanges(this)
    this.rooms = []
    this.roomsFailed = false
    this.createdRoom = ''
    this.saving = false
    this.saveFailed = false
  }

  /**
   * The repositories to use, resolving the default on first use.
   *
   * The result is cached in a plain field rather than written back to `repositories`, which is
   * reactive: assigning a reactive property from inside an update schedules a second update
   * for no reason, and Lit says so in dev mode.
   */
  private resolved: ProjectRepositories | undefined
  /** Moves on every project switch; see {@link projectSnapshot}. */
  private projectGeneration = 0
  protected repos(): ProjectRepositories {
    this.resolved ??= this.repositories ?? projectDatabase()
    return this.resolved
  }

  /**
   * Leaves the form when the reader moves to another project (#55).
   *
   * **Not a re-read.** Clearing only the repositories would leave every control holding what
   * was typed under the old project, and the next save would write it into the new one — an add
   * form creating a project-B device from input entered under project A, and an edit form
   * saving project A's device into project B's database. Found by review; the first version of
   * this handler did exactly that.
   *
   * The half-typed device is lost, which is the lesser harm: switching project mid-form is a
   * deliberate act, and a device filed in the wrong building is a device nobody finds again.
   */
  protected onProjectChanged = (): void => {
    this.projectGeneration++
    this.resolved = undefined
    this.rooms = []
    this.error = undefined
    this.leaveForList()
  }

  /**
   * Goes to the device list, for a project switch. A method so the add form can take its own
   * history entries with it (#356); the edit form has none and simply navigates.
   */
  protected leaveForList(): void {
    window.location.hash = '#/devices'
  }

  /** Bound once, so the listener removed is the listener added. */
  private readonly onDataChanged = (): void => {
    this.projectDataChanged()
  }

  /**
   * Replication brought documents down, or Refresh was pressed. **Not a re-read of the
   * controls** — that would overwrite what somebody is typing.
   *
   * It does end a locked refusal (#303). The sentence promised the save "after the next sync",
   * and this is that sync: the inbound batch that carries the key also refreshes the key state
   * before views hear of it (`refreshKeyStateOnInboundKeys`). A project still locked says so
   * again on the next submit; leaving the sentence up after the key arrived would be a stale
   * instruction about a save that now works.
   */
  protected projectDataChanged(): void {
    if (this.saveFailed === 'locked') this.saveFailed = false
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

  /** The rooms the devices are in, in the interface's locale order. */
  protected async readRooms(): Promise<readonly Room[]> {
    return roomsOf(await this.repos().devices.list(), displayOrder())
  }

  protected async loadRooms(): Promise<void> {
    try {
      this.rooms = await this.readRooms()
    } catch {
      // The least severe of the three read failures, and still worth saying. The rooms are only
      // suggestions here — the form works without them, because a room can be typed. But
      // silently offering none invites somebody to type "kitchen" for a project that already
      // has a Kitchen, and the second spelling outlives the failure that caused it.
      //
      // Not logged: the form holds a setup code.
      this.roomsFailed = true
    }
  }

  /**
   * Every spelling of every room, in `roomsOf` order: what `matchRoom` reuses a spelling from.
   */
  protected knownRoomPaths(rooms: readonly Room[] = this.rooms): readonly string[] {
    return rooms.flatMap((room) => room.spellings)
  }

  /**
   * Which project the form is on, as a number that moves with every switch.
   *
   * A save captures it **before its first wait** (the room re-read) and hands it to
   * {@link write}. A switch in between moves it, and `write` then refuses: by that point
   * `repos()` resolves the *next* project's database, and the device was typed under the old
   * one.
   */
  protected projectSnapshot(): number {
    return this.projectGeneration
  }

  /**
   * Writes the planned device, and says whether it worked.
   *
   * A rejected write is reported rather than thrown. Left to propagate out of a submit
   * handler it becomes an unhandled rejection: the button un-busies, nothing appears on
   * screen, and the user cannot tell whether their device was saved — which for a form whose
   * whole purpose is not losing a code is the worst possible way to fail.
   *
   * The error itself is deliberately not logged. The document being written contains the
   * setup passcode, and a storage error carrying a copy of it into a console — and from there
   * into whatever a user pastes into a bug report — is the one leak this application must not
   * have. What the user needs is on screen; what a developer needs is the failing operation,
   * which is this one.
   *
   * @param device what to save
   * @param since the {@link projectSnapshot} taken when the save began; after a switch since
   *   then nothing is written (the form has already left for the device list)
   */
  protected async write(device: Unsaved<StoredDevice>, since: number): Promise<boolean> {
    return (await this.writeSaved(device, since)) !== undefined
  }

  /**
   * {@link write}, answering the document as stored rather than whether it worked: the add form
   * keeps a saved draft's new revision, so saving it again updates it instead of conflicting
   * (#358). `undefined` for every refusal `write` reports as `false`.
   */
  protected async writeSaved(
    device: Unsaved<StoredDevice>,
    since: number,
  ): Promise<StoredDevice | undefined> {
    if (since !== this.projectGeneration) return undefined
    this.lastWriteConflicted = false
    try {
      const saved = await this.repos().devices.save(device)
      // Not observable today: a successful save always navigates away from the form, so
      // nothing renders this flag afterwards, and a mutation probe reports the line as a
      // survivor. It stays because it makes the flag a true statement about the last attempt
      // rather than one that happens to be true because of where the caller goes next - the
      // same reason `new-device.ts` keeps its unreachable rethrow.
      this.saveFailed = false
      return saved
    } catch (error) {
      this.saveFailed = writeRefusalOf(error) ?? 'storage'
      this.lastWriteConflicted = isConflict(error)
      return undefined
    }
  }

  /** Writes a value into a control, once. Never bound; see the class comment. */
  protected setControlValue(selector: string, value: string): void {
    const control = this.querySelector(selector) as { value?: string } | null
    if (control) control.value = value
  }

  /**
   * The combobox's own "Create *X*" option, taken over.
   *
   * `preventDefault` matters: left alone, the component appends a `<wa-option>` of its own to
   * DOM that Lit owns and re-renders, so the new room would vanish on the next update. Holding
   * the path in state instead means Lit renders the option and it survives.
   */
  protected async onCreateRoom(event: CustomEvent<{ inputValue: string }>): Promise<void> {
    event.preventDefault()
    this.createdRoom = normaliseRoomPath(event.detail.inputValue)
    await this.selectRoom(this.createdRoom)
  }

  /**
   * Selects a room path in the combobox, waiting for its option to exist first.
   *
   * `<wa-combobox>` rejects a `value` matching no option and leaves itself at `null`, and Lit
   * renders asynchronously — so assigning before the update lands sets nothing at all, silently.
   */
  protected async selectRoom(path: string): Promise<void> {
    await this.updateComplete
    this.setControlValue('[data-field="room"]', path)
  }

  /**
   * The room the user settled on: the text in the room field, which is what they can see.
   *
   * `inputValue`, never `value`. Taking the typed text is deliberate rather than defensive:
   * someone who types "Bathroom" and presses Save has said which room they mean, and refusing
   * them because they did not also pick "Create Bathroom" from a list would be the application
   * being pedantic about its own widget.
   *
   * `value` can disagree with the text in both directions - verified against the component,
   * not assumed. Typing over a pick leaves `value` on the stale option until blur. And with
   * `allow-custom-value` (#355), a typed room becomes a custom `value` that clearing the field
   * does not remove: the component's `selectionChanged` drops only values matching an option.
   * Reading `value` in either state files the device in a room the field no longer shows.
   *
   * Nothing is lost by ignoring `value`: every way an option gets selected (a click, Enter, the
   * edit form's prefill) copies its label into `inputValue`, and options render the path as both
   * their value and their label, which {@link renderPlaceFields} does.
   */
  protected roomValue(): string {
    const combobox = this.querySelector('[data-field="room"]') as { inputValue?: unknown } | null
    return typeof combobox?.inputValue === 'string' ? combobox.inputValue : ''
  }

  /** The five shared controls, read back exactly as the DOM reports them. */
  protected fields(): DeviceFields {
    return {
      name: fieldValue(this, '[data-field="name"]'),
      room: this.roomValue(),
      spot: fieldValue(this, '[data-field="spot"]'),
      serial: fieldValue(this, '[data-field="serial"]'),
      installedAt: fieldValue(this, '[data-field="installed-at"]'),
    }
  }

  /**
   * The message for a field, when that is the field the last attempt failed on.
   *
   * The callout above the form says what went wrong; this puts the same sentence next to the
   * control that caused it, which is what stops the user hunting across six of them.
   * `DraftField` being a closed union is what makes a new field a type error here rather than
   * a silent gap.
   *
   * Translated from the error's `problem` rather than taken from its `message`: the message is
   * English, decided in `core`, which holds no locale (#75).
   */
  protected messageFor(field: DraftField): string | undefined {
    return this.error?.field === field ? problemMessage(this.error.problem) : undefined
  }

  /**
   * The manufacturer and product, read-only, or nothing when neither is known.
   *
   * Read-only on both forms: these come from the catalogue and are replaced whole when it is
   * asked again, so an edit here would be silently undone (spec, Editing). A description list,
   * as on the device page, so each label is tied to its value (WCAG 2.2 1.3.1).
   */
  protected renderCatalogLines(names: CatalogNames): TemplateResult | '' {
    if (names.manufacturer === undefined && names.product === undefined) return ''
    const manufacturer = shownManufacturer(names.manufacturer, msg('Test vendor'))
    return html`
      <dl class="wa-cluster wa-gap-l app-facts" data-catalog>
        ${
          manufacturer === undefined
            ? ''
            : html`<div class="wa-stack wa-gap-3xs">
                <dt><small class="app-empty">${msg('Manufacturer')}</small></dt>
                <dd data-catalog-manufacturer>${manufacturer}</dd>
              </div>`
        }
        ${
          names.product === undefined
            ? ''
            : html`<div class="wa-stack wa-gap-3xs">
                <dt><small class="app-empty">${msg('Product')}</small></dt>
                <dd data-catalog-product>${names.product}</dd>
              </div>`
        }
      </dl>
    `
  }

  /**
   * Every known room, plus one the user just asked to create.
   *
   * De-duplicated because `wa-combobox` keys its options by value, and a room the user typed
   * that turns out to already exist would otherwise appear twice.
   */
  private roomPaths(): readonly string[] {
    // One option per room, its first spelling: offering `Kitchen` and `kitchen` side by side
    // would invite picking either, and `matchRoom` files both under the first anyway.
    const paths = this.rooms.map((room) => room.spellings[0])
    return this.createdRoom === '' || paths.includes(this.createdRoom)
      ? paths
      : [...paths, this.createdRoom]
  }

  /**
   * The callout above the form, or nothing when the last attempt was fine.
   *
   * Two different failures, deliberately two different callouts. "This field is wrong" is
   * something the user can act on by fixing it; "storage refused the write" is not their
   * mistake at all, and dressing the second up as the first sends them hunting through
   * controls that were all correct.
   */
  protected renderError(): TemplateResult | '' {
    if (this.error !== undefined) {
      return html`
        <wa-callout variant="danger" data-error>
          <wa-icon slot="icon" name="circle-exclamation"></wa-icon>
          ${problemMessage(this.error.problem)}
        </wa-callout>
      `
    }

    if (this.saveFailed === 'locked') {
      return html`
        <wa-callout variant="warning" data-save-locked>
          <wa-icon slot="icon" name="circle-info"></wa-icon>
          ${lockedProjectMessage('change')}
        </wa-callout>
      `
    }

    // Its own sentence, not "could not save to storage" (#373): the input is kept, and the
    // update the shell offers is what makes the next save work.
    if (this.saveFailed === 'update') {
      return html`
        <wa-callout variant="warning" data-save-needs-update>
          <wa-icon slot="icon" name="circle-info"></wa-icon>
          ${needsUpdateMessage()}
        </wa-callout>
      `
    }

    if (this.saveFailed === 'changed') {
      return html`
        <wa-callout variant="warning" data-save-changed>
          <wa-icon slot="icon" name="circle-info"></wa-icon>
          ${msg('This was changed somewhere else while you saved. Everything you entered is still here — save again.')}
        </wa-callout>
      `
    }

    if (this.saveFailed === 'storage') {
      return html`
        <wa-callout variant="danger" data-save-failed>
          <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
          ${msg('Could not save to this browser’s storage. Everything you entered is still here — try again. If it keeps failing, the browser may be out of space.')}
        </wa-callout>
      `
    }

    // After every refused or failed save (#408 review): a missing room suggestion is a note,
    // and it must not hide why the save did not happen.
    if (this.roomsFailed) {
      return html`
        <wa-callout variant="warning" data-rooms-failed>
          <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
          ${msg('The rooms already in this catalogue could not be read, so none are suggested below. You can still type a room name.')}
        </wa-callout>
      `
    }

    return ''
  }

  /**
   * What the asterisk on a label means, said once above the controls.
   *
   * `required` on a control makes Web Awesome append the asterisk and set `aria-required`, so a
   * screen reader announces it per field; this line is for everyone reading the asterisks.
   * The forms keep `novalidate`: the planners' own messages name the problem, and the browser's
   * generic "fill in this field" would arrive first and say less.
   */
  protected renderRequiredNote(): TemplateResult {
    return html`<p class="app-empty" data-required-note>${msg('Fields marked * are required.')}</p>`
  }

  /**
   * The five controls both forms have, in the order both forms show them.
   *
   * Composed from the four pieces below rather than written out, so the edit form keeps one page
   * while the add form deals the same controls out across its steps (#349): one definition of
   * each control, whichever way it is laid out.
   */
  protected renderFields(): TemplateResult {
    return html`
      ${this.renderNameField()}
      ${this.renderPlaceFields()}
      ${this.renderSerialField()}
      ${this.renderInstalledField()}
    `
  }

  /** The device's name. */
  protected renderNameField(): TemplateResult {
    return html`
      <wa-input
        data-field="name"
        required
        label=${msg('Name')}
        hint=${this.messageFor('name') ?? msg('What you would call it out loud: "kitchen ceiling light".')}
      ></wa-input>
    `
  }

  /**
   * Where it is: the room, and the spot within it. Together, because a spot means nothing alone.
   *
   * `allow-custom-value` is what lets a typed room survive leaving the field. Without it a
   * single-select combobox puts the picked option's label back on blur, so typing over an
   * earlier pick and tabbing away undid the change before {@link roomValue} could read it
   * (#355). `allow-create` stays for the explicit "Create *X*" option.
   */
  protected renderPlaceFields(): TemplateResult {
    return html`
      <wa-combobox
        data-field="room"
        allow-create
        allow-custom-value
        required
        label=${msg('Room')}
        hint=${this.messageFor('room') ?? msg('Pick a room, or type a new one to create it. Use "/" for floors: "Ground Floor/Kitchen".')}
        @wa-create=${this.onCreateRoom}
      >
        ${this.roomPaths().map((path) => html`<wa-option value=${path}>${path}</wa-option>`)}
      </wa-combobox>

      <wa-input
        data-field="spot"
        label=${msg('Spot')}
        hint=${msg('Where in the room, if that helps: "ceiling, north end".')}
      ></wa-input>
    `
  }

  /** The serial number, which is optional and printed on the same label as the setup code. */
  protected renderSerialField(): TemplateResult {
    return html`<wa-input data-field="serial" label=${msg('Serial number')}></wa-input>`
  }

  /** The installation date. */
  protected renderInstalledField(): TemplateResult {
    return html`
      <wa-input
        data-field="installed-at"
        type="date"
        required
        label=${msg('Installed')}
        hint=${this.messageFor('installedAt') ?? ''}
      ></wa-input>
    `
  }
}
