/**
 * The projects page's actions menu and the confirmations behind it, as templates.
 *
 * Kept apart from `projects.ts` so the page stays a page: this module only renders what a row's
 * model permissions say and calls back with what the reader chose. Running an action, and
 * deciding whether it may run, are the page's and `project-actions.ts`'s business.
 *
 * **What is confirmed, and how.** Promoting and downloading put data in a second place and lose
 * nothing, so they run at once; so does putting a removed project back on the server, which undoes
 * a removal and loses nothing either; and so do the owner's two read-only-grace choices (#284),
 * which only move a writable slot from one project to another. Keeping a project on this device
 * (#398) asks first, though it removes nothing: the copy stops syncing, and the confirmation says
 * what becomes of the server project. Every removal asks first, saying
 * what is lost and what is kept; deleting a project from this device — the one act that may destroy data that is nowhere
 * else — is confirmed by typing its name.
 *
 * @module
 */

// Rendered by this menu and by nothing in the shell, so imported here (#214): they travel in
// the projects view's lazy chunk rather than in the entry chunk every visitor parses first.
import '@awesome.me/webawesome-pro/dist/components/divider/divider.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown/dropdown.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown-item/dropdown-item.js'
import { msg, str } from '@lit/localize'
import { html, nothing, type TemplateResult } from 'lit'
import { isLocalOnlyDatabase } from '../../data/index.js'
import type { Row } from '../projects-model.js'
import { actionText, deletionText, type MenuAction, menuReasonText } from './projects-text.js'

/** The menu's actions, in the order offered. */
const MENU_ACTIONS: readonly MenuAction[] = [
  'promote',
  // A Free owner's way to keep a server project's codes (#398): first, as the one that matters.
  'keep',
  'download',
  'restore',
  // The owner's swap during the read-only grace (#284): safe, reversible, so above the removals.
  'keepActive',
  'makeReadOnly',
  // The owner's choice ahead of a scheduled downgrade (#397): reversible, like the swap.
  'chooseWritable',
  'unchooseWritable',
  'export',
  // Who the project is shared with, and inviting somebody (#415).
  'share',
  // The installer's hand-over (#399): shown locked below the plan that includes it.
  'transfer',
  'removeLocal',
  'deleteLocal',
  'removeServer',
]

/** The actions that ask before they run. */
export type ConfirmedAction = Exclude<
  MenuAction,
  | 'promote'
  | 'download'
  | 'restore'
  | 'export'
  | 'keepActive'
  | 'makeReadOnly'
  | 'chooseWritable'
  | 'unchooseWritable'
  | 'transfer'
  | 'share'
>

/** Whether an action asks before it runs. */
export function needsConfirmation(action: MenuAction): action is ConfirmedAction {
  return isRemoval(action) || action === 'keep'
}

/**
 * Whether an action removes something: shown in the danger colour, below a divider. Keeping a
 * project on this device (#398) asks first too, since the copy stops syncing, but removes nothing.
 */
function isRemoval(action: MenuAction): boolean {
  return action === 'removeLocal' || action === 'deleteLocal' || action === 'removeServer'
}

/** A confirmation being asked: which action, on which row. */
export interface Confirmation {
  readonly action: ConfirmedAction
  readonly row: Row
}

/**
 * Whether the typed name confirms deleting `row`. The same rule `deleteLocalProject` enforces;
 * here it only decides whether the button is enabled. An unnamed project cannot be confirmed,
 * so it must be named first.
 */
export function nameConfirmed(row: Row, typed: string): boolean {
  const name = row.name.trim()
  return name !== '' && typed.trim() === name
}

/**
 * A row's actions menu: every action that applies to it, refused ones disabled with their
 * reason beside them, so the reader learns what would make them possible. Nothing at all when
 * no action applies.
 *
 * @param hidden actions the layout leaves out even when they apply: the free plan's card offers
 *   no sync controls, since its upgrade hint already says what syncing takes (ruling C-R14).
 *   Download is not one of them there (#398): on Free it makes a read-only copy, a way to keep
 *   the codes rather than to sync
 */
export function renderActionsMenu(
  row: Row,
  busy: boolean,
  choose: (action: MenuAction) => void,
  hidden: readonly MenuAction[] = [],
): TemplateResult | typeof nothing {
  const offered = MENU_ACTIONS.filter(
    (action) => row.actions[action].reason !== 'not-applicable' && !hidden.includes(action),
  )
  if (offered.length === 0) return nothing
  return html`
    <wa-dropdown
      data-actions
      placement="bottom-end"
      @wa-select=${(event: CustomEvent<{ item: Element }>) => {
        const action = event.detail.item.getAttribute('value') as MenuAction | null
        if (action !== null) choose(action)
      }}
    >
      <wa-button slot="trigger" data-actions-trigger appearance="plain" size="s" ?disabled=${busy}>
        <wa-icon name="ellipsis-vertical" label=${msg('Project actions')}></wa-icon>
      </wa-button>
      ${offered.map((action, index) => {
        const { allowed, reason } = row.actions[action]
        const destructive = isRemoval(action)
        // A divider where the safe actions end and the removals begin, so a removal is never
        // the item next to the one the reader meant.
        const divider = destructive && index > 0 && !isRemoval(offered[index - 1] as MenuAction)
        return html`
          ${divider ? html`<wa-divider></wa-divider>` : nothing}
          <wa-dropdown-item
            value=${action}
            data-action=${action}
            ?disabled=${!allowed || busy}
            variant=${destructive ? 'danger' : 'default'}
          >
            ${actionText(action)}
            ${
              reason !== undefined
                ? html`<span slot="details" class="app-empty">${menuReasonText(action, reason)}</span>`
                : action === 'export'
                  ? // Said where it is chosen: the file is a backup of every setup code in the
                    // project, in plain text, and whoever holds it can commission the devices.
                    html`<span slot="details" class="app-empty" data-export-warning>
                      ${msg('Contains the setup codes. Keep it safe.')}
                    </span>`
                  : action === 'makeReadOnly'
                    ? // What the lock is for, said where it is chosen: it frees a writable slot.
                      html`<span slot="details" class="app-empty">
                        ${msg('Frees its slot for another project')}
                      </span>`
                    : nothing
            }
          </wa-dropdown-item>
        `
      })}
    </wa-dropdown>
  `
}

/** What the confirmation dialog needs from the page. */
export interface ConfirmDialogOptions {
  readonly busy: boolean
  /** What has been typed into the name field so far. */
  readonly typed: string
  readonly onType: (typed: string) => void
  readonly onConfirm: () => void
  readonly onCancel: () => void
}

/**
 * Whether a row is a local-only database whose promotion stopped half way, **and** the server
 * project it was moving into is still listed — the model gives such a row a role only from the
 * server list. Unlisted (archived, deleted, no longer the caller's), nothing on the server stays,
 * and saying so would promise a project the reader cannot find.
 */
function promotingIntoListed(row: Row): boolean {
  return row.projectId !== undefined && isLocalOnlyDatabase(row.dbName) && row.role !== undefined
}

/** The title, the explanation and the confirm button's words for each confirmation. */
function wording({ action, row }: Confirmation): {
  title: string
  body: TemplateResult
  confirm: string
} {
  switch (action) {
    case 'keep':
      return {
        title: msg(str`Keep “${row.name}” on this device?`),
        body: html`
          <p>${msg('A copy becomes your project on this device: editable, offline too. It no longer synchronizes.')}</p>
          <p data-server-stays>
            ${
              // Before a scheduled change to Free (#397) the server project is still writable;
              // after the grace archived it (#421) it waits only for the server's deletion.
              row.lifecycle?.state === 'auto-archived'
                ? [
                    msg(
                      'The archived project on the server stays as it is, readable by you until the server deletes it.',
                    ),
                    row.lifecycle.deleteAfter === undefined
                      ? ''
                      : deletionText(row.lifecycle.deleteAfter),
                  ]
                    .filter((part) => part !== '')
                    .join(' ')
                : row.lifecycle?.state === 'read-only'
                  ? msg(
                      'The project on the server stays as it is: read-only, then archived, and readable by its members until the server deletes it.',
                    )
                  : msg(
                      'The project on the server stays as it is until your plan changes. Then it becomes read-only, is archived later, and stays readable by its members until the server deletes it.',
                    )
            }
          </p>
          ${
            row.actions.keep.warn === 'over-limit'
              ? html`<wa-callout variant="neutral" data-warn="over-limit">
                  <wa-icon slot="icon" name="circle-info"></wa-icon>
                  ${msg('Your plan’s projects on this device are already in use. Keeping this one as well is allowed: everything stays usable, but no new project can be created.')}
                </wa-callout>`
              : nothing
          }
        `,
        confirm: actionText(action),
      }
    case 'removeLocal':
      return {
        title: msg('Remove the local copy?'),
        body: html`<p>${msg('The server keeps it. Changes not yet uploaded are uploaded first.')}</p>`,
        confirm: actionText(action),
      }
    case 'removeServer':
      return {
        title: msg('Remove from the server?'),
        body: html`<p>${msg(
          'Collaborators lose access. Your copy on this device stays editable, and you can put it back on the server within 90 days. After that, the server deletes it.',
        )}</p>`,
        confirm: actionText(action),
      }
    case 'deleteLocal':
      return {
        title: msg('Delete from this device?'),
        body: html`
          <p>${msg(str`“${row.name}” and everything in it is deleted from this device. This cannot be undone.`)}</p>
          ${
            // An orphan or an archived project's copy: the server takes nothing more, so what
            // never left this device goes now.
            row.actions.deleteLocal.warn === 'unpushed-may-be-lost'
              ? html`<wa-callout variant="warning" data-warn>
                  <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
                  ${
                    row.archived
                      ? msg(
                          'This project was removed from the server. Changes not yet uploaded will be lost.',
                        )
                      : msg(
                          'This project is no longer on the server. Changes not yet uploaded will be lost.',
                        )
                  }
                </wa-callout>`
              : nothing
          }
          ${
            // A promotion that stopped half way already made the server project. Deleting this
            // database does not touch it; the page then lists it, where it can be removed.
            promotingIntoListed(row)
              ? html`<p data-server-stays>
                  ${msg('The project already created on the server for it stays there. You can remove it from the server afterwards.')}
                </p>`
              : nothing
          }
        `,
        confirm: msg('Delete'),
      }
  }
}

/**
 * The one confirmation dialog, open while a confirmation is asked. Its confirm button stays
 * disabled while an action runs and, for a delete, until the exact name is typed.
 */
export function renderConfirmDialog(
  confirmation: Confirmation | undefined,
  options: ConfirmDialogOptions,
): TemplateResult {
  const words = confirmation === undefined ? undefined : wording(confirmation)
  const typedName = confirmation?.action === 'deleteLocal'
  const ready =
    confirmation !== undefined &&
    !options.busy &&
    (!typedName || nameConfirmed(confirmation.row, options.typed))
  return html`
    <wa-dialog
      data-confirm-dialog
      label=${words?.title ?? ''}
      ?open=${confirmation !== undefined}
      @wa-after-hide=${(event: Event) => {
        // Only the dialog's own hide: an element inside it can fire the same event.
        if (event.target === event.currentTarget) options.onCancel()
      }}
    >
      ${
        words === undefined
          ? nothing
          : html`<div class="wa-stack wa-gap-m">
              ${words.body}
              ${
                typedName
                  ? html`<wa-input
                      data-field="confirm-name"
                      label=${msg('Type the project name to confirm')}
                      autofocus
                      .value=${options.typed}
                      @input=${(event: Event) =>
                        options.onType(
                          String((event.currentTarget as { value?: unknown }).value ?? ''),
                        )}
                    ></wa-input>`
                  : nothing
              }
            </div>`
      }
      <!-- Focus starts on Cancel, the safe answer, unless a name has to be typed first. -->
      <wa-button
        slot="footer"
        data-cancel-confirm
        appearance="outlined"
        ?autofocus=${!typedName}
        ?disabled=${options.busy}
        @click=${options.onCancel}
      >
        ${msg('Cancel')}
      </wa-button>
      <wa-button
        slot="footer"
        data-confirm
        variant=${confirmation !== undefined && !isRemoval(confirmation.action) ? 'brand' : 'danger'}
        ?disabled=${!ready}
        @click=${options.onConfirm}
      >
        ${words?.confirm ?? ''}
      </wa-button>
    </wa-dialog>
  `
}
