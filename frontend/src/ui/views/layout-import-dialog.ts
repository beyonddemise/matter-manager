import '../layouts/plan-canvas.js'
import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type TemplateResult } from 'lit'
import type { ProjectRepositories } from '../../data/index.js'
import { type NewLayoutProblem, planNewLayout, splitRoomPath } from '../../domain/index.js'
import { problemMessage, refusedChangeMessage, writeRefusalOf } from '../i18n/problems.js'
import { type PlanChoice, type PreparedPlan, preparePlan } from '../layouts/import.js'
import type { PlanCanvas } from '../layouts/plan-canvas.js'
import { planProblemText, removedText } from '../layouts/plan-messages.js'
import { weave, wovenFromOf } from '../layouts/weave.js'
import { fieldValue } from './device-form.js'

/** The longest title a layout may have, in characters: `readLayoutHead` refuses longer. */
const TITLE_MAX = 120

/** Fired when the dialog closes without importing, so its host can take it away. */
export const IMPORT_CLOSED = 'layout-import-closed'

/**
 * "Add a plan" (#143, spec *Import*): a file, a title and a room, checked, previewed and saved.
 *
 * The file goes through the import checks as soon as it is chosen (`preparePlan`), so the
 * dialog can show the **sanitised** plan, say what was removed, and refuse with the check's own
 * sentence. Only what passed is saved: the drawing, then the head, the repository's all-or-nothing
 * order. After saving the new layout opens.
 *
 * The room is preset from the room it was opened on, and a typed room reuses the spelling of a
 * room that exists (`planNewLayout`), as the device form does, so `ground floor` files the plan under
 * `Ground Floor` rather than starting a second spelling.
 *
 * Shown to writers only; the repository refuses a locked or newer project anyway, and the dialog
 * says so in the shared words.
 *
 * @module
 */
export class LayoutImportDialog extends LitElement {
  /** Light DOM, so Web Awesome's global utility classes reach this markup. */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    repositories: { attribute: false },
    room: { attribute: false },
    rooms: { attribute: false },
    choice: { state: true },
    fileName: { state: true },
    reading: { state: true },
    saving: { state: true },
    problem: { state: true },
    failure: { state: true },
  }

  declare repositories: ProjectRepositories | undefined
  /** The room the dialog was opened on; `''` from the page's own button. */
  declare room: string
  /** The project's room paths, for spelling reuse. */
  declare rooms: readonly string[]
  /** What the chosen file came to, or `undefined` before one is chosen. */
  declare choice: PlanChoice | undefined
  declare fileName: string
  declare reading: boolean
  declare saving: boolean
  /** Why the room or title last tried cannot be stored, until the next try. */
  declare problem: NewLayoutProblem | undefined
  /** Why the last save failed, in words. */
  declare failure: string | undefined

  constructor() {
    super()
    updateWhenLocaleChanges(this)
    this.repositories = undefined
    this.room = ''
    this.rooms = []
    this.choice = undefined
    this.fileName = ''
    this.reading = false
    this.saving = false
    this.problem = undefined
    this.failure = undefined
  }

  /** Counts chosen files, so a slow check of an earlier file cannot replace a later one. */
  private chosen = 0

  private async onFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    // Cleared at once, so choosing the same file again fires `change` again.
    input.value = ''
    if (file === undefined) return
    const turn = ++this.chosen
    this.reading = true
    this.fileName = file.name
    try {
      const choice = await preparePlan(file)
      if (turn === this.chosen) this.choice = choice
    } catch {
      // `preparePlan` answers its own failures; anything left is a file that could not be read.
      if (turn === this.chosen) this.choice = { ok: false, problem: { kind: 'unreadable' } }
    } finally {
      if (turn === this.chosen) this.reading = false
    }
  }

  /** The plan the preview canvas holds, so a re-render does not import it again. */
  private previewed: PreparedPlan | undefined

  /** Hands the preview canvas the sanitised tree; it is already sanitised, so no second pass. */
  protected override updated(): void {
    const choice = this.choice
    const canvas = this.querySelector<PlanCanvas>('[data-plan-preview] mm-plan-canvas')
    if (choice?.ok && canvas !== null && this.previewed !== choice.plan) {
      canvas.show(choice.plan.svg, choice.plan.viewBox)
      this.previewed = choice.plan
    }
  }

  private async save(): Promise<void> {
    const choice = this.choice
    const repositories = this.repositories
    if (!choice?.ok || repositories === undefined || this.saving) return
    const uuid = crypto.randomUUID()
    const planned = planNewLayout(
      {
        uuid,
        room: fieldValue(this, '[data-import-room]'),
        title: fieldValue(this, '[data-import-title]'),
        now: new Date().toISOString(),
        viewBox: choice.plan.viewBox,
        bytes: choice.plan.bytes.length,
        digest: choice.plan.digest,
      },
      this.rooms,
    )
    this.problem = planned.ok ? undefined : planned.problem
    if (!planned.ok) return

    this.saving = true
    this.failure = undefined
    try {
      // Woven now, with no device yet: the plan plus an empty group (spec, *Who writes what*).
      // Woven from the tree the import stores, so it is current the moment it is written and
      // opening the layout does not rewrite a 1 MB attachment straight away.
      const woven = weave(choice.plan.svg, { uuid, viewBox: choice.plan.viewBox }, [])
      await repositories.layouts.create(planned.head, {
        plan: choice.plan.bytes,
        woven: new TextEncoder().encode(woven),
        wovenFrom: await wovenFromOf(choice.plan.digest, [], []),
      })
      // Straight into placing mode: placing devices is why a plan is imported.
      window.location.hash = `#/layouts/${uuid}?place`
    } catch (error) {
      const refusal = writeRefusalOf(error)
      this.failure =
        refusal === undefined
          ? msg('The plan was not saved. Check that this device has space, and try again.')
          : refusedChangeMessage(refusal)
    } finally {
      this.saving = false
    }
  }

  override render(): TemplateResult {
    const defaultTitle =
      this.room === ''
        ? msg('Plan')
        : msg(str`${splitRoomPath(this.room).at(-1) ?? this.room} plan`, {
            desc: 'The default title of a plan for a room: "Kitchen plan".',
          })
    const choice = this.choice

    return html`
      <wa-dialog
        data-import-dialog
        open
        label=${msg('Add a plan')}
        @wa-after-hide=${(event: Event) => {
          if (event.target !== event.currentTarget) return
          this.dispatchEvent(new Event(IMPORT_CLOSED, { bubbles: true }))
        }}
      >
        <form
          class="wa-stack wa-gap-m"
          @submit=${(event: Event) => {
            event.preventDefault()
            void this.save()
          }}
        >
          <p class="app-empty">
            ${msg('Choose an SVG drawing, up to 2 MB. Anything that could run or load from elsewhere is removed before it is saved.')}
          </p>
          <div class="wa-cluster wa-gap-s wa-align-items-center">
            <wa-button
              data-choose-plan
              appearance="outlined"
              ?loading=${this.reading}
              @click=${() => {
                this.querySelector<HTMLInputElement>('[data-plan-file]')?.click()
              }}
            >
              <wa-icon slot="start" name="file-import"></wa-icon>
              ${msg('Choose a file')}
            </wa-button>
            <span class="app-empty" data-plan-file-name>${this.fileName}</span>
          </div>
          <!-- Hidden: the button above opens it. "accept" only filters the picker; the file is
               still checked when it is read. -->
          <input
            type="file"
            accept=".svg,image/svg+xml"
            hidden
            data-plan-file
            @change=${(event: Event) => void this.onFile(event)}
          />
          ${this.renderChoice(choice)}
          <wa-input
            data-import-title
            required
            maxlength=${TITLE_MAX}
            label=${msg('Title')}
            value=${defaultTitle}
            hint=${this.problem === 'title' ? msg('A plan needs a title of up to 120 characters.') : ''}
          ></wa-input>
          <wa-input
            data-import-room
            required
            label=${msg('Room')}
            value=${this.room}
            hint=${
              this.problem === 'room-empty'
                ? msg('A room needs a name.')
                : this.problem === 'room-segment'
                  ? problemMessage('roomPathEmptySegment')
                  : msg('The plan covers this room and the rooms inside it.')
            }
          ></wa-input>
          ${
            this.failure === undefined
              ? nothing
              : html`<wa-callout variant="danger" data-import-failed>
                  <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                  ${this.failure}
                </wa-callout>`
          }
        </form>
        <wa-button slot="footer" data-dialog="close" appearance="outlined">${msg('Cancel')}</wa-button>
        <wa-button
          slot="footer"
          data-save-plan
          variant="brand"
          ?disabled=${!choice?.ok}
          ?loading=${this.saving}
          @click=${() => void this.save()}
        >
          ${msg('Add plan')}
        </wa-button>
      </wa-dialog>
    `
  }

  /** The preview and what was removed, or why the file was refused. */
  private renderChoice(choice: PlanChoice | undefined): TemplateResult | typeof nothing {
    if (choice === undefined) return nothing
    if (!choice.ok) {
      return html`<wa-callout variant="danger" data-plan-problem>
        <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
        ${planProblemText(choice.problem)}
      </wa-callout>`
    }
    const removed = removedText(choice.plan.removed)
    return html`
      <div class="app-plan-preview" data-plan-preview>
        <mm-plan-canvas .label=${msg('Preview of the plan')}></mm-plan-canvas>
      </div>
      ${
        removed === undefined
          ? nothing
          : html`<wa-callout variant="neutral" data-plan-removed>
              <wa-icon slot="icon" name="circle-info"></wa-icon>
              ${removed}
            </wa-callout>`
      }
    `
  }
}

customElements.define('layout-import-dialog', LayoutImportDialog)
