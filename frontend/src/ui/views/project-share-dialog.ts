import '@awesome.me/webawesome-pro/dist/components/option/option.js'
import '@awesome.me/webawesome-pro/dist/components/select/select.js'
import { msg, str, updateWhenLocaleChanges } from '@lit/localize'
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit'
import {
  type CreateDependencies,
  listMembers,
  type Member,
  type MemberChange,
  type MemberRole,
  ProjectUpdateError,
  setMember,
} from '../projects.js'
import { plausibleEmail } from './project-transfer-dialog.js'
import { reasonText } from './projects-text.js'

/**
 * The share dialog on the projects page (#415): who is on a project, and inviting somebody.
 *
 * It reads the members when it opens and sends each invitation itself, saying what went wrong
 * inside the dialog rather than on the page behind it, so the projects page only opens it. It
 * ends with `share-close`, and asks for the upgrade path with `share-upgrade` (the event's
 * target is the button, for the upgrade dialog to return focus to).
 *
 * The count ("2 of 5 people") is shown only for a project the reader owns, because the limit is
 * the owner's plan's and the profile reports only the reader's own. The people counted are the
 * listed members besides the owner. The server also counts open invitations, which it does not
 * list; this deployment sends none (it refuses an address with no account), so the two agree.
 * A count that is ever behind is still safe: the server refuses with `member-limit-reached`.
 *
 * Changing or removing somebody's role is not offered yet.
 *
 * @module
 */

/** The value a Web Awesome field holds, as a string. */
const fieldText = (event: Event): string =>
  String((event.currentTarget as { value?: unknown }).value ?? '')

/** The roles an invitation can give, in the order offered: least access first. */
const INVITE_ROLES: readonly MemberRole[] = ['read', 'write', 'manage']

/** What a role is called on the page. */
export function roleText(role: Member['role']): string {
  switch (role) {
    case 'owner':
      return msg('Owner')
    case 'manage':
      return msg('Manager')
    case 'write':
      return msg('Can edit')
    case 'read':
      return msg('Can view')
  }
}

/** The people a project holds against its owner's member limit: everybody but the owner. */
export function countedMembers(members: readonly Member[]): number {
  return members.filter((member) => member.role !== 'owner').length
}

/**
 * A failed read or invitation, in words. A 404 on an invitation is nearly always an address
 * with no account, since this deployment invites only people who have one; on a read it is the
 * project that is gone, which {@link reasonText} says.
 */
function shareFailureText(error: unknown, inviting: boolean): string {
  if (error instanceof ProjectUpdateError) {
    return inviting && error.reason === 'not-found'
      ? msg(
          'Nobody has a Matter Manager account with this address. Ask them to sign in once, then invite them again.',
        )
      : reasonText(error.reason)
  }
  console.error('Sharing a project failed.', error)
  return msg('Something went wrong. Please try again.')
}

/** The dialog. See the module comment. */
export class ProjectShareDialog extends LitElement {
  /** Light DOM, so Web Awesome's global utility classes reach this markup. See `app-shell.ts`. */
  protected override createRenderRoot(): HTMLElement {
    return this
  }

  static override properties = {
    open: { type: Boolean },
    projectId: { attribute: false },
    projectName: { attribute: false },
    deps: { attribute: false },
    limit: { attribute: false },
    canUpgrade: { attribute: false },
    members: { state: true },
    busy: { state: true },
    problem: { state: true },
    invited: { state: true },
    email: { state: true },
    role: { state: true },
  }

  declare open: boolean
  /** The project being shared; the members are read for it each time the dialog opens. */
  declare projectId: string | undefined
  /** The name the page shows for the project being shared. */
  declare projectName: string
  /** The API and the connection, as the page's other project actions use them. */
  declare deps: CreateDependencies | undefined
  /**
   * People besides the owner the project may hold (`-1` unlimited), for a project the reader
   * owns; `undefined` when it is not theirs or the server never said, and then no count shows.
   */
  declare limit: number | undefined
  /** Whether the reader's plan has a higher one to move to, so the full state offers it. */
  declare canUpgrade: boolean
  /** Everybody on the project, the owner included; `undefined` while being read or unread. */
  declare members: readonly Member[] | undefined
  /** Whether an invitation is on its way; the invite button waits for it. */
  declare busy: boolean
  /** What went wrong with the last read or invitation, already in words. */
  declare problem: string | undefined
  /** The address last invited, said until the next action. */
  declare invited: string | undefined
  declare email: string
  declare role: MemberRole

  constructor() {
    super()
    updateWhenLocaleChanges(this)
    this.open = false
    this.projectId = undefined
    this.projectName = ''
    this.deps = undefined
    this.members = undefined
    this.limit = undefined
    this.canUpgrade = false
    this.busy = false
    this.problem = undefined
    this.invited = undefined
    this.reset()
  }

  /** Forgets what was typed. Run on every way out and after each invitation sent. */
  private reset(): void {
    this.email = ''
    this.role = 'write'
  }

  /** Reads the members afresh whenever the dialog opens, so nothing of another project shows. */
  protected override willUpdate(changed: PropertyValues<this>): void {
    if ((changed.has('open') || changed.has('projectId')) && this.open) {
      this.members = undefined
      this.problem = undefined
      this.invited = undefined
      void this.load()
    }
  }

  /** Reads who is on the project; a failure is said in the dialog, and nothing can be sent. */
  private async load(): Promise<void> {
    const { deps, projectId } = this
    if (deps === undefined || projectId === undefined) return
    try {
      const members = await listMembers(deps, projectId)
      // The reader may have closed the dialog, or opened another project's, meanwhile.
      if (this.open && this.projectId === projectId) this.members = members
    } catch (error) {
      if (this.open && this.projectId === projectId) this.problem = shareFailureText(error, false)
    }
  }

  /** Whether the project holds as many people as the owner's plan allows, as far as known. */
  private full(): boolean {
    const { limit, members } = this
    return limit !== undefined && limit >= 0 && members !== undefined
      ? countedMembers(members) >= limit
      : false
  }

  /**
   * Sends the invitation, then reads the members again, so the list and the count show the
   * server's answer rather than a guess. What was typed stays when it is refused, to correct.
   */
  private async invite(): Promise<void> {
    const { deps, projectId } = this
    if (deps === undefined || projectId === undefined) return
    const change: MemberChange = { email: this.email.trim(), role: this.role }
    this.busy = true
    this.problem = undefined
    this.invited = undefined
    try {
      await setMember(deps, projectId, change)
      this.reset()
      this.invited = change.email
      await this.load()
    } catch (error) {
      this.problem = shareFailureText(error, true)
    } finally {
      this.busy = false
    }
  }

  private close(): void {
    this.reset()
    this.dispatchEvent(new CustomEvent('share-close', { bubbles: true, composed: true }))
  }

  override render(): TemplateResult {
    return html`
      <wa-dialog
        data-share-dialog
        label=${msg(str`Share “${this.projectName}”`)}
        ?open=${this.open}
        @wa-after-hide=${(event: Event) => {
          // Only the dialog's own hide: a field inside it can fire the same event.
          if (event.target === event.currentTarget && this.open) this.close()
        }}
      >
        ${this.open ? this.renderBody() : nothing}
        <wa-button slot="footer" data-close-share appearance="outlined" @click=${() => this.close()}>
          ${msg('Done')}
        </wa-button>
      </wa-dialog>
    `
  }

  private renderBody(): TemplateResult {
    return html`
      <div class="wa-stack wa-gap-l">
        ${this.renderMembers()} ${this.renderInvite()}
        ${
          this.invited === undefined
            ? nothing
            : html`<wa-callout variant="success" data-share-invited>
                <wa-icon slot="icon" name="circle-check"></wa-icon>
                ${msg(str`${this.invited} can now open the project.`)}
              </wa-callout>`
        }
        ${
          this.problem === undefined
            ? nothing
            : html`<wa-callout variant="danger" data-share-problem role="alert">
                <wa-icon slot="icon" name="circle-exclamation"></wa-icon>
                ${this.problem}
              </wa-callout>`
        }
      </div>
    `
  }

  private renderMembers(): TemplateResult {
    const { members, limit } = this
    if (members === undefined) {
      return this.problem === undefined
        ? html`<p class="app-empty" data-members-loading>${msg('Reading who has access…')}</p>`
        : html``
    }
    const counted = countedMembers(members)
    return html`
      <section class="wa-stack wa-gap-s" aria-labelledby="share-members-heading">
        <div class="wa-split wa-align-items-baseline">
          <h3 id="share-members-heading" class="wa-heading-s">${msg('People with access')}</h3>
          ${
            limit !== undefined && limit >= 0
              ? html`<span data-member-count class="wa-caption-m">
                  ${msg(str`${counted} of ${limit} people`)}
                </span>`
              : nothing
          }
        </div>
        <ul class="wa-stack wa-gap-xs app-member-list" data-members>
          ${members.map(
            (member) => html`<li class="wa-split wa-gap-s" data-member=${member.email}>
              <span class="wa-stack wa-gap-3xs">
                <span>${member.displayName || member.email || msg('Unknown address')}</span>
                ${
                  member.displayName && member.email
                    ? html`<span class="wa-caption-s">${member.email}</span>`
                    : nothing
                }
              </span>
              <wa-tag size="s" appearance="outlined" data-role=${member.role}>
                ${roleText(member.role)}
              </wa-tag>
            </li>`,
          )}
        </ul>
      </section>
    `
  }

  private renderInvite(): TemplateResult {
    if (this.members === undefined) return html``
    if (this.full()) {
      return html`<wa-callout variant="warning" data-member-limit>
        <wa-icon slot="icon" name="lock"></wa-icon>
        <div class="wa-stack wa-gap-s">
          <span>${msg('This project has as many people as your plan allows. Nobody loses access; to invite somebody new, upgrade your plan.')}</span>
          ${
            this.canUpgrade
              ? html`<div>
                  <wa-button
                    data-share-upgrade
                    variant="brand"
                    size="s"
                    @click=${(event: Event) =>
                      event.currentTarget?.dispatchEvent(
                        new CustomEvent('share-upgrade', { bubbles: true, composed: true }),
                      )}
                  >
                    ${msg('Upgrade')}
                  </wa-button>
                </div>`
              : nothing
          }
        </div>
      </wa-callout>`
    }
    const ready = plausibleEmail(this.email) && !this.busy
    return html`
      <section class="wa-stack wa-gap-s" aria-labelledby="share-invite-heading">
        <h3 id="share-invite-heading" class="wa-heading-s">${msg('Invite somebody')}</h3>
        <p class="wa-caption-m">
          ${msg('They need a Matter Manager account with this address. No email is sent: tell them the project is waiting.')}
        </p>
        <wa-input
          data-field="invite-email"
          type="email"
          autocomplete="off"
          label=${msg('Email')}
          .value=${this.email}
          @input=${(event: Event) => {
            this.email = fieldText(event)
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key === 'Enter' && ready) void this.invite()
          }}
        ></wa-input>
        <wa-select
          data-field="invite-role"
          label=${msg('Access')}
          .value=${this.role}
          @change=${(event: Event) => {
            this.role = fieldText(event) as MemberRole
          }}
        >
          ${INVITE_ROLES.map((role) => html`<wa-option value=${role}>${roleText(role)}</wa-option>`)}
        </wa-select>
        <div>
          <wa-button data-send-invite variant="brand" ?disabled=${!ready} @click=${() => void this.invite()}>
            ${msg('Invite')}
          </wa-button>
        </div>
      </section>
    `
  }
}

customElements.define('project-share-dialog', ProjectShareDialog)
