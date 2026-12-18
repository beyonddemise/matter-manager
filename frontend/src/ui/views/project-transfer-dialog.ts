import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type TemplateResult } from 'lit'
import type { OfferTransferRequest } from '../projects.js'

/**
 * The hand-over dialog on the projects page (#399): the installer offers a project to its new
 * owner, the homeowner, and may keep read access.
 *
 * It decides only what the reader asked for. It ends with a `transfer-confirm` event carrying
 * the offer, or a `transfer-cancel` when the reader backs out; the page sends it. Nothing moves
 * until the recipient accepts by signing in with the address given, and the dialog says so,
 * because a reader who thinks the project is gone the moment they press the button would be
 * surprised to still own it.
 *
 * @module
 */

/** The value a Web Awesome field holds, as a string. */
const fieldText = (event: Event): string =>
  String((event.currentTarget as { value?: unknown }).value ?? '')

/**
 * Whether a typed address is worth sending. Only the shape the server would refuse outright
 * (400) is caught here: something before and after one `@`. Whether it reaches anybody is the
 * mail's business.
 */
export function plausibleEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+$/.test(value.trim())
}

/** The dialog. See the module comment. */
export class ProjectTransferDialog extends LitElement {
  /** Light DOM, so Web Awesome's global utility classes reach this markup. See `app-shell.ts`. */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    open: { type: Boolean },
    projectName: { attribute: false },
    busy: { type: Boolean },
    email: { state: true },
    retain: { state: true },
  }

  declare open: boolean
  /** The name the page shows for the project being handed over. */
  declare projectName: string
  /** Whether the page is running an action; the send button waits for it. */
  declare busy: boolean
  declare email: string
  /** Whether the reader keeps read access once the offer is accepted. */
  declare retain: boolean

  constructor() {
    super()
    updateWhenLocaleChanges(this)
    this.open = false
    this.projectName = ''
    this.busy = false
    this.reset()
  }

  /** Forgets what was typed, so each opening starts empty. Run on every way out. */
  private reset(): void {
    this.email = ''
    this.retain = false
  }

  /** Hands the offer over. Reached only while the address is plausible and the page idle. */
  private confirm(): void {
    const detail: OfferTransferRequest = {
      toEmail: this.email.trim(),
      ...(this.retain ? { retainAccess: 'read' as const } : {}),
    }
    this.reset()
    this.dispatchEvent(
      new CustomEvent('transfer-confirm', { detail, bubbles: true, composed: true }),
    )
  }

  private cancel(): void {
    this.reset()
    this.dispatchEvent(new CustomEvent('transfer-cancel', { bubbles: true, composed: true }))
  }

  override render(): TemplateResult {
    const ready = plausibleEmail(this.email) && !this.busy
    return html`
      <wa-dialog
        data-transfer-dialog
        label=${msg(str`Hand “${this.projectName}” over?`)}
        ?open=${this.open}
        @wa-after-hide=${(event: Event) => {
          // Only the dialog's own hide: a field inside it can fire the same event.
          if (event.target === event.currentTarget && this.open) this.cancel()
        }}
      >
        ${this.open ? this.renderBody(ready) : nothing}
        <wa-button slot="footer" data-cancel-transfer appearance="outlined" @click=${() => this.cancel()}>
          ${msg('Cancel')}
        </wa-button>
        <wa-button
          slot="footer"
          data-confirm-transfer
          variant="brand"
          ?disabled=${!ready}
          @click=${() => this.confirm()}
        >
          ${msg('Send offer')}
        </wa-button>
      </wa-dialog>
    `
  }

  private renderBody(ready: boolean): TemplateResult {
    return html`
      <div class="wa-stack wa-gap-m">
        <p>
          ${msg('The new owner accepts by signing in with this address. Until then nothing changes, and the project stays yours.')}
        </p>
        <wa-input
          data-field="email"
          type="email"
          autocomplete="email"
          autofocus
          label=${msg('New owner’s email')}
          .value=${this.email}
          @input=${(event: Event) => {
            this.email = fieldText(event)
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key === 'Enter' && ready) this.confirm()
          }}
        ></wa-input>
        <wa-checkbox
          data-field="retain"
          .checked=${this.retain}
          hint=${msg('Without it, you leave the project once the offer is accepted.')}
          @change=${(event: Event) => {
            this.retain = (event.currentTarget as { checked?: boolean }).checked === true
          }}
        >
          ${msg('Keep read access')}
        </wa-checkbox>
      </div>
    `
  }
}

customElements.define('project-transfer-dialog', ProjectTransferDialog)
