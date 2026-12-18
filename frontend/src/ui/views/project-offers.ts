import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit'
import {
  acceptTransfer,
  type CreateDependencies,
  declineTransfer,
  listTransfers,
  ProjectUpdateError,
  type TransferOffer,
} from '../projects.js'
import { dateText, reasonText } from './projects-text.js'

/**
 * The projects offered to the signed-in user (#419), on the projects page: the recipient's half
 * of the installer hand-over. Each offer can be accepted, which makes the project theirs, or
 * declined.
 *
 * It reads the offers itself whenever it becomes {@link ProjectOffers.active} (signed in and
 * online), and renders nothing while there are none, which is nearly always. A list that cannot
 * be read is not reported: an offer also waits on the server, and the next visit shows it, so
 * a warning about something the reader did not ask for would only alarm them.
 *
 * Accepting ends with an `offer-accepted` event carrying the project's name, for the page to
 * read its project list again (the project is now on it, as the reader's).
 *
 * @module
 */
export class ProjectOffers extends LitElement {
  /** Light DOM, so Web Awesome's global utility classes reach this markup. See `app-shell.ts`. */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    deps: { attribute: false },
    active: { type: Boolean },
    offers: { state: true },
    answering: { state: true },
    problem: { state: true },
  }

  /** The API and the connection, as the page's other project actions use them. */
  declare deps: CreateDependencies | undefined
  /** Signed in and online: only then are the offers read. */
  declare active: boolean
  /** The offers awaiting an answer; empty until read. */
  declare offers: readonly TransferOffer[]
  /** The project whose offer is being answered; every answer button waits for it. */
  declare answering: string | undefined
  /** Why the last answer did not go through, for the offer it was about. */
  declare problem: { readonly projectId: string; readonly text: string } | undefined

  constructor() {
    super()
    updateWhenLocaleChanges(this)
    this.deps = undefined
    this.active = false
    this.offers = []
    this.answering = undefined
    this.problem = undefined
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('active') && this.active) void this.load()
  }

  /** Reads the offers. A failure leaves the list as it was: see the module comment. */
  private async load(): Promise<void> {
    if (this.deps === undefined) return
    try {
      this.offers = await listTransfers(this.deps)
    } catch {
      // Deliberately quiet: see the module comment.
    }
  }

  /**
   * Accepts or declines one offer. Either way the offer leaves the list once the server has
   * answered; a refused acceptance stays, with its reason, because the backend keeps it open.
   * A decline of an offer already gone (`not-found`) leaves the list too: nothing is left to do.
   */
  private async answer(offer: TransferOffer, accept: boolean): Promise<void> {
    const { deps } = this
    if (deps === undefined || this.answering !== undefined) return
    this.answering = offer.projectId
    this.problem = undefined
    try {
      await (accept ? acceptTransfer : declineTransfer)(deps, offer.projectId)
      this.drop(offer)
      if (accept) {
        this.dispatchEvent(
          new CustomEvent('offer-accepted', {
            detail: offer.projectName,
            bubbles: true,
            composed: true,
          }),
        )
      }
    } catch (error) {
      if (!accept && error instanceof ProjectUpdateError && error.reason === 'not-found') {
        this.drop(offer)
      } else {
        this.problem = { projectId: offer.projectId, text: answerFailureText(error, accept) }
      }
    } finally {
      this.answering = undefined
    }
  }

  private drop(offer: TransferOffer): void {
    this.offers = this.offers.filter((each) => each.projectId !== offer.projectId)
  }

  override render(): TemplateResult | typeof nothing {
    if (this.offers.length === 0) return nothing
    return html`
      <section class="wa-stack wa-gap-s" data-offers aria-labelledby="offers-heading">
        <h2 id="offers-heading" class="wa-heading-m">${msg('Offered to you')}</h2>
        ${this.offers.map((offer) => this.renderOffer(offer))}
      </section>
    `
  }

  private renderOffer(offer: TransferOffer): TemplateResult {
    const busy = this.answering !== undefined
    const problem = this.problem?.projectId === offer.projectId ? this.problem.text : undefined
    return html`
      <wa-card data-offer=${offer.projectId}>
        <div class="wa-stack wa-gap-s">
          <h3 class="wa-heading-s">${offer.projectName}</h3>
          <p>
            ${msg(str`Its owner offers you this project. Accept, and it becomes yours: on your plan, among your projects. The offer is open until ${expiryText(offer.expiresAt)}.`)}
            ${
              offer.retainAccess === 'read'
                ? msg('They keep read access.')
                : msg('They leave the project.')
            }
          </p>
          ${
            problem === undefined
              ? nothing
              : html`<wa-callout variant="danger" data-offer-problem role="alert">
                  <wa-icon slot="icon" name="circle-exclamation"></wa-icon>
                  ${problem}
                </wa-callout>`
          }
          <div class="wa-cluster wa-gap-s">
            <wa-button
              data-accept-offer
              variant="brand"
              ?disabled=${busy}
              @click=${() => void this.answer(offer, true)}
            >
              ${msg('Accept')}
            </wa-button>
            <wa-button
              data-decline-offer
              appearance="outlined"
              ?disabled=${busy}
              @click=${() => void this.answer(offer, false)}
            >
              ${msg('Decline')}
            </wa-button>
          </div>
        </div>
      </wa-card>
    `
  }
}

/** An offer's expiry as a date; the server's own text when it is not one. */
function expiryText(expiresAt: string): string {
  const millis = Date.parse(expiresAt)
  return Number.isNaN(millis) ? expiresAt : dateText(millis / 1000)
}

/**
 * A refused answer, in words. A refused acceptance is the recipient's own plan's doing, and the
 * offer stays open, so the sentence says both.
 */
function answerFailureText(error: unknown, accept: boolean): string {
  if (!(error instanceof ProjectUpdateError)) {
    console.error('Answering a project offer failed.', error)
    return msg('Something went wrong. Please try again.')
  }
  if (accept && error.reason === 'not-found') {
    return msg('This offer is no longer open. It may have expired or been withdrawn.')
  }
  if (accept && (error.reason === 'plan-no-sync' || error.reason === 'project-limit-reached')) {
    return msg(
      str`${reasonText(error.reason)}. The offer stays open: upgrade, or archive a project, then accept it.`,
    )
  }
  return reasonText(error.reason)
}

customElements.define('project-offers', ProjectOffers)
