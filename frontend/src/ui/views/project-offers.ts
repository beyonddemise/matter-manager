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
 * online) and whenever the page has read its project list again ({@link ProjectOffers.heard}),
 * and renders nothing while there are none, which is nearly always. Going inactive forgets
 * them, so a sign-out never leaves one account's offers for the next to answer. A list that
 * cannot be read is not reported: an offer also waits on the server, and the next read shows
 * it, so a warning about something the reader did not ask for would only alarm them.
 *
 * Each answer is said in a live region that is always there (one added with its text is missed
 * by many screen readers), and focus moves to the next offer, or to the page's heading when
 * none is left, rather than falling to the body with the button that held it.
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
    heard: { attribute: false },
    offers: { state: true },
    said: { state: true },
    answering: { state: true },
    problem: { state: true },
  }

  /** The API and the connection, as the page's other project actions use them. */
  declare deps: CreateDependencies | undefined
  /** Signed in and online: only then are the offers read. */
  declare active: boolean
  /**
   * The page's project list as last heard. Any value will do: a new one means the page has read
   * the list again, and the offers are read again with it.
   */
  declare heard: unknown
  /** The last answer, in words, for the live region. */
  declare said: string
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
    this.heard = undefined
    this.offers = []
    this.said = ''
    this.answering = undefined
    this.problem = undefined
  }

  /** Counts reads and deactivations, so a read answered after either is dropped. */
  private reads = 0

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('active') && !this.active) {
      this.reads += 1
      this.offers = []
      this.problem = undefined
      this.answering = undefined
      this.said = ''
    } else if ((changed.has('active') || changed.has('heard')) && this.active) {
      void this.load()
    }
  }

  /** Reads the offers. A failure leaves the list as it was: see the module comment. */
  private async load(): Promise<void> {
    if (this.deps === undefined) return
    this.reads += 1
    const read = this.reads
    try {
      const offers = await listTransfers(this.deps)
      if (read === this.reads && this.active) this.offers = offers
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
      if (!this.active) return
      this.said = accept
        ? msg(str`“${offer.projectName}” is now yours.`)
        : msg(str`You declined “${offer.projectName}”.`)
      await this.drop(offer)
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
      if (!this.active) return
      if (!accept && error instanceof ProjectUpdateError && error.reason === 'not-found') {
        await this.drop(offer)
      } else {
        this.problem = { projectId: offer.projectId, text: answerFailureText(error, accept) }
      }
    } finally {
      this.answering = undefined
    }
  }

  /**
   * Takes an answered offer off the list and moves focus on: to the next offer's Accept, or to
   * the page's heading when none is left (made focusable for it, not tabbable).
   */
  private async drop(offer: TransferOffer): Promise<void> {
    // Answered: the other offers' buttons take focus again, which a disabled button cannot.
    this.answering = undefined
    this.offers = this.offers.filter((each) => each.projectId !== offer.projectId)
    await this.updateComplete
    const next = this.querySelector<HTMLElement>('[data-accept-offer]')
    const heading = this.parentElement?.querySelector<HTMLElement>('h1')
    if (next !== null) next.focus()
    else if (heading) {
      heading.tabIndex = -1
      heading.focus()
    }
  }

  override render(): TemplateResult {
    return html`
      <div class="wa-visually-hidden" role="status" data-offers-said>${this.said}</div>
      ${
        this.offers.length === 0
          ? nothing
          : html`<section class="wa-stack wa-gap-s" data-offers aria-labelledby="offers-heading">
              <h2 id="offers-heading" class="wa-heading-m">${msg('Offered to you')}</h2>
              ${this.offers.map((offer) => this.renderOffer(offer))}
            </section>`
      }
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
