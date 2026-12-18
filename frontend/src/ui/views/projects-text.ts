/**
 * What the projects page says: every reason, location and limit as a sentence, in one place.
 *
 * Pure `msg()` helpers with no DOM, so the wording is tested once, in both languages, and the
 * view only places the sentences. Reasons are the model's and the API's (`projects-model.ts`,
 * `projects.ts`); neither writes English, because the interface is sometimes German (#75).
 *
 * @module
 */

import { msg, str } from '@lit/localize'
import { lowestPlanWith } from '../../domain/plan.js'
import { getLocale } from '../i18n/localization.js'
import type { ActionRefusal } from '../project-actions.js'
import type { UpdateFailure } from '../projects.js'
import type {
  CreateRefusal,
  Lifecycle,
  Location,
  PlanChangeAhead,
  Refusal,
  RowActions,
} from '../projects-model.js'
import { planName } from '../upgrade-dialog.js'

/** Every reason the page may have to say why something is not possible. */
export type Reason = Refusal | CreateRefusal | UpdateFailure | ActionRefusal

/**
 * The sentence for a reason. The one place reasons become words.
 *
 * Kept short: these sit beside a disabled control or under a field, and what the reader needs
 * there is the next step, not the cause. Several reasons share a sentence where the next step
 * is the same — a plan that has no synchronized projects is the same news whether the page
 * predicted it (`plan`) or the server said so (`plan-no-sync`).
 */
export function reasonText(reason: Reason): string {
  switch (reason) {
    case 'not-applicable':
      return ''
    case 'signed-out':
    case 'not-signed-in':
      return msg('Sign in to sync')
    case 'offline':
      return msg('Needs a connection')
    case 'stale':
    case 'offline-server':
      return msg('Waiting for the project list')
    case 'account-pending':
      return msg('Waiting for your account')
    case 'plan':
    case 'plan-no-sync':
    case 'not-entitled':
      return msg('Your plan does not include synchronized projects')
    case 'limit':
    case 'project-limit-reached':
      return msg('Your plan has no room for another project')
    case 'role':
    case 'not-a-manager':
      return msg('Only the owner or a manager can change this')
    case 'not-the-owner':
      return msg('Only the owner can choose this')
    case 'plan-no-transfer':
      return transferUpgradeText()
    case 'member-limit-reached':
      return msg('This project has as many people as its owner’s plan allows')
    case 'read-only':
      return msg('Read-only')
    case 'unreachable':
      return msg('The server could not be reached')
    case 'refused':
      return msg('The server did not accept this')
    case 'conflict':
      return msg('Somebody else changed this at the same time. Please try again in a moment.')
    case 'failed':
      return msg('Something went wrong on the server')
    case 'not-found':
      return msg('This project is no longer on the server')
    case 'escrow-unavailable':
      return msg('The server cannot accept encrypted projects yet. Please try again later.')
    case 'unpushed':
      return msg('Not everything could be uploaded, so the local copy was kept. Please try again.')
    case 'name-mismatch':
      return msg('Type the project name exactly to delete it')
    case 'not-downloaded':
      return msg('The project could not be downloaded completely. Please try again.')
    case 'locked':
      return msg(
        'This device cannot read the project’s setup codes yet, so nothing was changed. Please try again while online.',
      )
  }
}

/**
 * A project created on this device whose way to the server was refused (#326): it exists, here
 * only, and `reason` says why the server did not take it. It can be synchronized later from its
 * menu, which the page shows beside it.
 */
export function keptLocalText(reason: string): string {
  return msg(str`Created on this device only. ${reason}`)
}

/**
 * Why a menu action is refused, beside it. The reason's own sentence, except where the action
 * changes what the reader can do about it: removing from the server is the owner's alone (ruling
 * C-R13), so "the owner or a manager" — right for renaming — would send a manager to try.
 */
export function menuReasonText(action: MenuAction, reason: Refusal): string {
  if (action === 'removeServer' && reason === 'role') {
    return msg('Only the owner can remove this from the server')
  }
  if (action === 'transfer' && reason === 'plan') return transferUpgradeText()
  return reasonText(reason)
}

/**
 * Handing a project over is a feature of a higher plan (#399): the way there, named after the
 * lowest plan that includes it, so the sentence follows `PLAN_FEATURES` (ADR 0009).
 */
export function transferUpgradeText(): string {
  return msg(str`Upgrade to ${planName(lowestPlanWith('transfer'))} to hand a project over`)
}

/**
 * The warning a failed payment gets on the projects page (#429), and its consequence there: if
 * it is never paid, the plan ends at once and the projects on the server become read-only.
 */
export function paymentDueText(): string {
  return msg(
    'Your last payment did not go through. If it stays unpaid, your plan ends and your projects on the server become read-only. Update your payment method under Account, Manage billing.',
  )
}

/** The actions the menu offers: every row action except opening and renaming, in menu order. */
export type MenuAction = Exclude<keyof RowActions, 'open' | 'rename'>

/** What each menu action is called. */
export function actionText(action: MenuAction): string {
  switch (action) {
    case 'promote':
      return msg('Synchronize')
    case 'download':
      return msg('Download')
    case 'removeLocal':
      return msg('Remove local copy')
    case 'deleteLocal':
      return msg('Delete from this device')
    case 'removeServer':
      return msg('Remove from server')
    case 'restore':
      return msg('Put back on the server')
    case 'export':
      return msg('Export project')
    case 'keepActive':
      return msg('Keep this one active')
    case 'makeReadOnly':
      return msg('Make read-only')
    case 'keep':
      return msg('Keep on this device')
    case 'chooseWritable':
      return msg('Keep writable after the plan change')
    case 'unchooseWritable':
      return msg('Don’t keep writable after the plan change')
    case 'transfer':
      return msg('Hand over…')
    case 'share':
      return msg('Share…')
  }
}

/**
 * Why a row cannot be opened. Offline gets its own words: the project is not on this device,
 * so "needs a connection" would read as a delay, when the truth is that there is nothing here.
 */
export function openRefusalText(reason: Refusal): string {
  return reason === 'offline' ? msg('Not available offline') : reasonText(reason)
}

/** What each location is called on the page. */
export function locationText(location: Location): string {
  switch (location) {
    case 'local':
      return msg('On this device')
    case 'server':
      return msg('On the server')
    case 'synced':
      return msg('Synchronized')
  }
}

/**
 * The intro under the page heading: what a project is, then what the plan includes. The
 * allowance is worded as a count rather than "includes N projects", which would read
 * "includes 1 projects" for a plan of one — `@lit/localize` has no plural forms (see
 * {@link overLimitText}).
 *
 * @param limit the limit in force: the account's own; `-1` is unlimited
 * @param syncs whether the plan puts projects on the server; a plan that does not keeps its
 *   projects on this device, and the sentence says so
 * @param legacyPlanLimit what the plan includes today, when the account keeps a higher limit from
 *   before the matrix lowered it (ADR 0020). Both numbers are then said, the account's marked as
 *   a legacy plan, so the reader is not offered more than new accounts get without knowing why.
 */
export function introText(limit: number, syncs: boolean, legacyPlanLimit?: number): string {
  const what = msg('A project holds the rooms and Matter devices of one home or site.')
  return `${what} ${legacyPlanLimit === undefined ? allowanceText(limit, syncs) : legacyText(limit, syncs, legacyPlanLimit)}`
}

/** What the plan includes, when the account holds exactly that. */
function allowanceText(limit: number, syncs: boolean): string {
  if (limit < 0) return msg('Your plan has no project limit.')
  return syncs
    ? msg(str`Projects your plan includes: ${limit}.`)
    : msg(str`Projects your plan includes: ${limit}, kept on this device.`)
}

/**
 * The plan's limit today beside the account's higher one. Only the account's can be unlimited:
 * a legacy limit is above the plan's, and nothing is above unlimited. Exported for the account
 * page, which says the same divergence beside the plan comparison (#263).
 */
export function legacyText(limit: number, syncs: boolean, planLimit: number): string {
  if (limit < 0) {
    return msg(str`Projects your plan includes: ${planLimit}. Yours: no limit (legacy plan).`)
  }
  return syncs
    ? msg(str`Projects your plan includes: ${planLimit}. Yours: ${limit} (legacy plan).`)
    : msg(
        str`Projects your plan includes: ${planLimit}. Yours: ${limit} (legacy plan), kept on this device.`,
      )
}

/**
 * The over-limit sentence. Worded as two counts rather than "allows N projects", which would
 * read "allows 1 projects" for a plan of one, and `@lit/localize` has no plural forms.
 */
export function overLimitText(limit: number, owned: number, syncs = true): string {
  return syncs
    ? msg(
        str`Projects your plan allows: ${limit}. Projects you own: ${owned}. Everything stays usable, but no new project can be created.`,
      )
    : `${localCountsText(limit, owned)} ${msg('Everything stays usable, but no new project can be created.')}`
}

/**
 * The limit on a plan that does not sync, which counts this device's projects only (#398). An
 * unlimited one (`-1`) has no number to name, so only the count is said.
 */
function localCountsText(limit: number, owned: number): string {
  if (limit < 0) return msg(str`Projects on this device: ${owned}.`)
  return msg(
    str`Projects your plan includes on this device: ${limit}. Projects on this device: ${owned}.`,
  )
}

/**
 * The read-only grace on a plan that does not sync (#398): every server project is read-only
 * there, so the plan's limit says nothing about them — it counts this device's projects. Says
 * both counts, when the server projects go, and the three ways to keep their codes.
 *
 * @param readOnly how many of the reader's server projects are read-only
 */
export function freeGraceText(
  limit: number,
  owned: number,
  readOnly: number,
  until: number | undefined,
): string {
  const server = msg(str`Projects on the server, read-only on your plan: ${readOnly}.`)
  const when =
    until === undefined
      ? msg('They are archived, and deleted 90 days later.')
      : msg(str`They are archived on ${dateText(until)}, and deleted 90 days later.`)
  const ways = msg(
    str`To keep one, choose “${actionText('keep')}”, “${actionText('download')}” or “${actionText('export')}” in its menu. Upgrade to keep them all in sync.`,
  )
  const over =
    limit >= 0 && owned > limit
      ? ` ${msg('Everything stays usable, but no new project can be created.')}`
      : ''
  return `${localCountsText(limit, owned)}${over} ${server} ${when} ${ways}`
}

/**
 * A deadline the server set, as a date in the interface's language: "Oct 26, 2026",
 * "26.10.2026". A date rather than a time: the server's job runs once a day, so the hour would
 * promise a precision it does not have.
 *
 * @param seconds seconds since the epoch, as the contract writes deadlines (`graceUntil`,
 *   `deleteAfter`); `projects.ts` has already refused anything that is not whole and positive
 * @param utcDay the moment is the start of a UTC day an operator picked, so it is said as that
 *   day wherever the reader is (#432)
 */
export function dateText(seconds: number, utcDay = false): string {
  return new Intl.DateTimeFormat(getLocale(), {
    dateStyle: 'medium',
    ...(utcDay ? { timeZone: 'UTC' } : {}),
  }).format(seconds * 1000)
}

/**
 * The day the server deletes a project the grace archived, as a sentence of its own (#211,
 * #421): in the row's tooltip, on a row with no copy here, and in the dialog that keeps one.
 *
 * @param seconds `deleteAfter`, in epoch seconds
 */
export function deletionText(seconds: number): string {
  return msg(str`The server deletes it on ${dateText(seconds)}.`)
}

/**
 * The quiet line on a kept copy that still picks up members' changes (#429): until the day a
 * scheduled change to a plan that does not synchronize makes the server project read-only, when
 * the page knows that day, else until it becomes read-only.
 *
 * @param until the scheduled change's day, in epoch seconds
 */
export function keptFollowsText(until?: number): string {
  return until === undefined
    ? msg('Picks up members’ changes until the server project becomes read-only.')
    : msg(str`Picks up members’ changes until ${dateText(until)}.`)
}

/**
 * What follows read-only, said wherever a scheduled change makes projects read-only (#397): the
 * grace archives them 30 days later and deletes them 90 days after that (`GraceLifecycle.GRACE`,
 * `ArchiveReaper.RETENTION`). No dates: the change has not happened, so none is known yet.
 */
export function afterReadOnlyText(): string {
  return msg('Read-only projects are archived 30 days later, and deleted 90 days after that.')
}

/**
 * The page-wide notice of a plan change scheduled for the end of the paid period (#397, ADR
 * 0025): the day and the plan, then what it does to the owner's server projects and what the
 * owner can do about it. Each count is said only when GET /plans `limits` names the new plan's
 * limit (backend #109); the matrix's display copy (ADR 0020) is never counted from.
 */
export function planChangeAheadText(change: PlanChangeAhead): string {
  const date = dateText(change.at, change.utcDay === true)
  const plan = planName(change.plan)
  if (!change.syncs)
    return [
      msg(str`On ${date} your plan changes to ${plan}, which does not synchronize.`),
      msg(str`Your ${change.owned} projects on the server become read-only then.`),
      afterReadOnlyText(),
      msg('Keep one on this device to go on working on it, or export the others.'),
    ].join(' ')
  const head = msg(str`On ${date} your plan changes to ${plan}.`)
  const { limit, readOnlyAfter } = change
  if (readOnlyAfter === 0) return `${head} ${msg('All your projects stay writable.')}`
  // The server's order (backend PR #111): chosen projects first, then the most recently changed.
  const order = msg('Your chosen projects come first, then the most recently changed.')
  if (limit === undefined || readOnlyAfter === undefined)
    return `${head} ${msg(
      'Choose the projects that stay writable; projects over the new plan’s limit become read-only then.',
    )} ${order} ${afterReadOnlyText()}`
  return [
    head,
    msg(str`It includes ${limit} projects; you have ${change.owned} on the server.`),
    msg(str`Choose the ones that stay writable (${change.chosen} of ${limit} chosen).`),
    order,
    readOnlyAfter === 1
      ? msg('The other one becomes read-only then.')
      : msg(str`The other ${readOnlyAfter} become read-only then.`),
    afterReadOnlyText(),
  ].join(' ')
}

/** The tag on a project its owner chose to keep writable after the plan change (#397). */
export function keepWritableTagText(): string {
  return msg('Stays writable')
}

/** The word on a row's read-only-grace tag (#211, #284); the tooltip says the rest. */
export function lifecycleTagText(state: Lifecycle['state']): string {
  return state === 'read-only' ? msg('Read-only') : msg('Archived by plan')
}

/**
 * What a row in the read-only grace says, behind its tag: why, until when, and how it comes
 * back (#211, #284). The owner is told both ways out; anyone it is shared with only that it is
 * the owner's to restore, because nothing they do changes it. Each part is a sentence of its
 * own, so a deadline the server did not name leaves the rest intact rather than "until ."
 *
 * @param owner whether the reader owns the project, whose plan the limit is
 * @param swaps whether the layout offers the swap in the row's menu; see {@link graceText}
 */
export function lifecycleText(lifecycle: Lifecycle, owner: boolean, swaps = true): string {
  if (lifecycle.state === 'read-only') {
    const why = owner
      ? msg('Read-only: this project is over your plan’s project limit.')
      : msg('Read-only: this project is over its owner’s plan limit.')
    const until = lifecycle.until
    const when =
      until === undefined
        ? ''
        : msg(str`On ${dateText(until)} it is archived, and 90 days later deleted.`)
    const restore = !owner
      ? msg('Only the owner can make it writable again.')
      : swaps
        ? msg(
            str`Upgrade to keep it, or make another project read-only and choose “${actionText('keepActive')}” here.`,
          )
        : msg('Upgrade to keep it.')
    return [why, when, restore].filter((part) => part !== '').join(' ')
  }
  const why = owner
    ? msg(
        'Archived: this project was over your plan’s project limit when its read-only period ended.',
      )
    : msg('Archived: this project was over its owner’s plan limit.')
  const at = lifecycle.deleteAfter
  const when = at === undefined ? '' : deletionText(at)
  const restore = owner
    ? msg('Upgrading brings it back.')
    : msg('Only the owner can bring it back, by upgrading.')
  return [why, when, restore].filter((part) => part !== '').join(' ')
}

/**
 * The page-wide sentence while some of the owner's projects are read-only for the grace: the
 * counts, as {@link overLimitText} gives them, then what that means and both ways out. Replaces
 * that sentence, whose "everything stays usable" is no longer true.
 *
 * @param until the earliest grace end among the owner's read-only projects, if the server named
 *   one: a swap takes the earliest running deadline, so it is the one that matters
 * @param swaps whether the layout offers the swap in each project's menu. The free card does
 *   not (C-R14), and on a plan without synchronized projects no slot is ever writable, so
 *   there the only way back is upgrading, and nothing points at a menu item that is not there.
 */
export function graceText(
  limit: number,
  owned: number,
  until: number | undefined,
  swaps = true,
): string {
  const counts = msg(str`Projects your plan allows: ${limit}. Projects you own: ${owned}.`)
  const what =
    until === undefined
      ? msg('Those over the limit are read-only, then archived, and deleted 90 days later.')
      : msg(
          str`Those over the limit are read-only until ${dateText(until)}, then archived, and deleted 90 days later.`,
        )
  const restore = swaps
    ? msg('Upgrade to keep them all, or choose which stay writable from each project’s menu.')
    : msg('Upgrade to keep them all.')
  return `${counts} ${what} ${restore}`
}

/**
 * Why keeping a project active was refused for want of a writable slot (403
 * `project-limit-reached`), and the swap that frees one: lock another project, or archive one.
 * Names the two menu items, so the reader can find them.
 */
export function swapText(): string {
  return msg(
    str`No writable project is free on your plan. Choose “${actionText('makeReadOnly')}” or “${actionText('removeServer')}” on another project first, then try again.`,
  )
}
