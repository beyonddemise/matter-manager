/**
 * The account page's billing (#263, phase 2): the subscription's dates, Subscribe for each plan
 * on sale above the account's, and Manage billing for the Stripe portal.
 *
 * Since #432 the Plan card leads with the account's state when the backend sends one
 * (`renderAccountState`): the plan, what is paid next and when, or that nothing is paid and why.
 * The state then replaces the dates this part reads from the subscription, a complimentary
 * account is offered no payment action, and only the payment-problem warning still comes from
 * the subscription. Without a state (a backend older than #118) everything is as before.
 *
 * Since #433 each change has its own button (`planActions`): Upgrade to, Change to, Cancel
 * subscription and Keep, beside the Portal home for the payment method and invoices.
 *
 * Plain functions over plain values, like `upgrade-dialog.ts`: `<account-view>` owns the state
 * and subscribes to locale changes, so every `msg()` here follows the language with it.
 *
 * **Nothing here decides the plan.** Stripe is the source of truth: a webhook sets `plan`, and
 * the page only shows what the profile says and sends the browser to Stripe's own pages. On a
 * deployment without Stripe (`GET /billing` 404, an empty offer) none of this renders, and the
 * page is what it was before billing existed.
 *
 * **No plan literals** (ADR 0009): the plans offered come from `plansForSale`, names from a
 * table keyed by `Plan`.
 *
 * @module
 */

import { msg, str } from '@lit/localize'
import { html, nothing, type TemplateResult } from 'lit'
import { type Plan, planSyncs } from '../../domain/plan.js'
import {
  type Account,
  amountText,
  isComplimentary,
  type NextPayment,
  planChangeOf,
  utcDayText,
} from '../account-state.js'
import {
  type Billing,
  type BillingReturn,
  changeReturnText,
  checkoutReturnText,
  grantsPlan,
  type PendingChange,
  type SessionOutcome,
  type UndoOutcome,
} from '../billing.js'
import { getLocale } from '../i18n/localization.js'
import { type PlanAction, planActions } from '../plan-actions.js'
import type { SessionState } from '../session.js'
import { planName } from '../upgrade-dialog.js'
import { afterReadOnlyText, dateText } from './projects-text.js'

/** Why the last billing request did not do what its button said. */
export type BillingProblem =
  | 'signed-out'
  | 'already-subscribed'
  | 'complimentary'
  | 'no-billing-account'
  | 'change-pending'
  | 'same-plan'
  | 'not-billable'
  | 'rate-limited'
  | 'unavailable'

/**
 * The problem an outcome is, or `undefined` for a redirect or a kept plan. `not-offered` reads as
 * unavailable: the shell reloads the offer behind it, and the button that was pressed goes if the
 * plan is no longer sold, so the reader is told only that this attempt did not work.
 */
export function problemOf(outcome: SessionOutcome | UndoOutcome): BillingProblem | undefined {
  if (outcome.kind === 'redirect' || outcome.kind === 'done') return undefined
  return outcome.kind === 'not-offered' ? 'unavailable' : outcome.kind
}

/** What a problem's words depend on: the plan held, and whether the page has a state (#432). */
interface ProblemContext {
  readonly plan: Plan
  readonly stated: boolean
}

/**
 * What each problem says, in DESIGN.md's error style: what happened, and what to do. The shell
 * rereads the profile behind every refusal that means the page is behind the server, so "the
 * page now shows" is true by the time it is read.
 */
const PROBLEMS: Readonly<Record<BillingProblem, (context: ProblemContext) => string>> = {
  'signed-out': () => msg('Your session has ended. Please sign in again.'),
  // With a state there is no "Manage billing": the reread puts the subscription's own changes
  // on the page.
  'already-subscribed': ({ stated }) =>
    stated
      ? msg('You already have a subscription. The page now shows how to change it.')
      : msg('You already have a subscription. Change it under Manage billing.'),
  complimentary: () =>
    msg('Your plan is complimentary, so there is nothing to pay. To change it, please contact us.'),
  'no-billing-account': () => msg('There is no subscription to manage yet.'),
  'change-pending': ({ plan }) => {
    const keep = keepText(plan)
    return msg(
      str`A change to your plan is already scheduled. Press “${keep}” first, then choose again.`,
    )
  },
  'same-plan': () =>
    msg('Your account is already on this plan. The page now shows your current plan.'),
  'not-billable': () =>
    msg('That plan cannot be chosen any more. The page now shows the plans on offer.'),
  'rate-limited': () => msg('Too many attempts. Please wait a minute and try again.'),
  unavailable: () => msg('Billing could not be reached. Please try again.'),
}

/** The Keep button's words, which the change-pending problem points to. */
function keepText(plan: Plan): string {
  return msg(str`Keep ${planName(plan)}`)
}

/** What the page says once a scheduled change has been taken back (#433). */
export function keptText(plan: Plan): string {
  return msg(str`Your plan stays ${planName(plan)}. The scheduled change was taken back.`)
}

/**
 * Which button a request is on its way for: a plan's Subscribe or change (one or the other is
 * offered per plan, never both; Free is Cancel subscription), the portal, or Keep.
 */
export type BillingPending = Plan | 'portal' | 'undo'

/** What the billing part of the page shows. */
export interface BillingState {
  /** The account's plan, from the cached profile. */
  readonly plan: Plan
  /** The plans the deployment sells; `undefined` until heard, empty when it sells nothing. */
  readonly offer: readonly Plan[] | undefined
  /** The Stripe subscription, from the cached profile. */
  readonly billing: Billing | undefined
  readonly session: SessionState | undefined
  readonly online: boolean
  /** The request on its way, if any: every action waits for it. */
  readonly pending: BillingPending | undefined
  readonly problem: BillingProblem | undefined
  /** How the browser came back from Checkout or a Portal flow, when it just did. */
  readonly billingReturn: BillingReturn | undefined
  /**
   * The account's state (#432), from the cached profile; `undefined` from a backend that sends
   * none, and the part then shows what it did before.
   */
  readonly account?: Account | undefined
}

/** What the billing part calls back with. */
export interface BillingHandlers {
  readonly onSubscribe: (plan: Plan) => void
  readonly onManage: () => void
  /** A change to `plan` on the subscription; `free` cancels it (#433). */
  readonly onChange: (plan: Plan) => void
  /** Keep: take the scheduled change back (#433). */
  readonly onKeep: () => void
}

/**
 * A date in the current language. A value this build cannot read is shown as it is:
 * `Intl.DateTimeFormat#format` throws a `RangeError` on an invalid date.
 */
function day(iso: string): string {
  const time = Date.parse(iso)
  if (Number.isNaN(time)) return iso
  return new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium' }).format(time)
}

/**
 * Whether the reader is an account the actions can be offered to: signed in, or a stored
 * session the server has not confirmed yet (`offline-held`, #215), whose actions show disabled.
 */
function knownAccount(session: SessionState | undefined): boolean {
  return session === 'signed-in' || session === 'offline-held'
}

/**
 * The subscription's dates: the day it ends when cancelled, else the next billing date while it
 * grants the plan. An ended or unpaid subscription has no next billing date to state.
 */
function dates(billing: Billing): TemplateResult | typeof nothing {
  const end = billing.currentPeriodEnd
  if (end === undefined) return nothing
  // First: Stripe keeps `cancelAtPeriodEnd` on a subscription that has already ended, whose
  // "ends on" would name a day in the past.
  if (!grantsPlan(billing)) return nothing
  const date = day(end)
  if (billing.cancelAtPeriodEnd)
    return html`<p data-billing-ends>${msg(str`Your subscription ends on ${date}.`)}</p>`
  return html`<p data-billing-next>${msg(str`Next billing date: ${date}`)}</p>`
}

/**
 * A plan change scheduled for the end of the period (#397, ADR 0025): the day, the plan, and
 * where the owner acts on it. A warning, because on that day projects may stop taking writes;
 * the counts and the choices are the projects page's, which has the list. The change is the
 * account's (#432) — a complimentary plan's end included — or, from an older backend, Stripe's.
 */
function planChange(change: PendingChange | undefined): TemplateResult | typeof nothing {
  if (change === undefined) return nothing
  const date = dateText(change.at, change.utcDay === true)
  const what = msg(str`On ${date} your plan changes to ${planName(change.plan)}.`)
  // What becomes read-only, then what the grace does to it (#397), then what the owner can do.
  const next = planSyncs(change.plan)
    ? [
        msg(
          'Choose on the Projects page which projects stay writable; those over the new plan’s limit become read-only then.',
        ),
        afterReadOnlyText(),
      ]
    : [
        msg('Your projects on the server become read-only then.'),
        afterReadOnlyText(),
        msg('On the Projects page, keep one on this device, or export the others.'),
      ]
  return html`<wa-callout variant="warning" data-plan-change>
    <wa-icon slot="icon" name="calendar"></wa-icon>
    ${what} ${next.join(' ')}
  </wa-callout>`
}

/** What the account pays next, as the renewing state says it: the amount and the day. */
function nextPaymentText(payment: NextPayment): string {
  const amount = amountText(payment)
  const date = day(payment.at)
  return msg(str`Next payment ${amount} on ${date}`)
}

/**
 * The line the Plan card leads with (#432, design #431): which plan, and for how long when that
 * is decided. Every state names its plan; a scheduled change names its day and the plan after.
 */
function headlineText(account: Account): string {
  const plan = planName(account.plan)
  if (account.state === 'free') return msg('Free plan')
  if (account.state === 'complimentary') return msg(str`${plan} · complimentary`)
  const change = account.state === 'changing' ? account.change : undefined
  if (change === undefined) return plan
  const next = planName(change.plan)
  // why: the days an operator picks are UTC days; `change.at` is midnight UTC of the same day,
  // which a local formatter would show as the day before anywhere west of UTC.
  if (change.kind === 'comp-end') {
    const until =
      account.complimentary === undefined
        ? day(change.at)
        : utcDayText(account.complimentary.endsAt)
    return msg(str`${plan}, complimentary until ${until}, then ${next}`)
  }
  if (account.freeUntil !== undefined) {
    // The change's own moment, as the warning below says it: one event, one day. `freeUntil`
    // only says why nothing is paid until then (review of #449).
    const until = day(change.at)
    return msg(str`${plan}, free until ${until}, then ${next}`)
  }
  const until = day(change.at)
  return msg(str`${plan} until ${until}, then ${next}`)
}

/**
 * The payment line under the headline, or `undefined` when the state pays nothing to announce:
 * free and complimentary accounts, and a complimentary plan's end.
 *
 * - **Renewing:** the next payment, or during a free extension the day it ends and the price
 *   after it.
 * - **Changing:** that nothing more is paid for the current plan; and, when the new plan is
 *   paid, its price from the day of the change (`nextPayment` is then the new plan's).
 */
function paymentText(account: Account): string | undefined {
  const payment = account.nextPayment
  if (account.state === 'renewing') {
    if (account.freeUntil !== undefined) {
      const until = utcDayText(account.freeUntil)
      if (payment === undefined) return msg(str`Free until ${until}`)
      const amount = amountText(payment)
      return msg(str`Free until ${until}, then ${amount} per month`)
    }
    return payment === undefined ? undefined : nextPaymentText(payment)
  }
  if (account.state !== 'changing' || isComplimentary(account)) return undefined
  const plan = planName(account.plan)
  if (payment === undefined) return msg(str`No further payment for ${plan}.`)
  const from = day(payment.at)
  const amount = amountText(payment)
  return msg(str`No further payment for ${plan}. From ${from}: ${amount} per month.`)
}

/**
 * The account's state at the head of the Plan card (#432): what plan, what is paid next and when,
 * or that nothing is paid and why; and, while a change is scheduled, its consequences (#397).
 * Rendered whatever the deployment sells: a complimentary account on a deployment without Stripe
 * still has a state to state. Nothing from a backend that sends no state.
 */
export function renderAccountState(account: Account | undefined): TemplateResult | typeof nothing {
  if (account === undefined) return nothing
  const payment = paymentText(account)
  return html`<div data-account-state=${account.state} class="wa-stack wa-gap-xs">
    <p data-account-headline class="wa-heading-m">${headlineText(account)}</p>
    ${payment === undefined ? nothing : html`<p data-account-payment>${payment}</p>`}
    ${planChange(planChangeOf(account, undefined))}
  </div>`
}

/**
 * A payment that did not go through: past due (Stripe retries, the plan still holds) or unpaid
 * (the plan has lapsed). Either way the remedy is the portal's payment method, so it says so.
 */
function paymentProblem(billing: Billing, stated: boolean): TemplateResult | typeof nothing {
  if (billing.status !== 'past_due' && billing.status !== 'unpaid') return nothing
  const due = billing.status === 'past_due'
  // The remedy is named as its button reads: "Payment method and invoices" since #433, and
  // "Manage billing" on the page an older backend gets.
  const text = stated
    ? due
      ? msg(
          'Your last payment did not go through. If it stays unpaid, your plan ends and your projects on the server become read-only. Update your payment method under Payment method and invoices.',
        )
      : msg(
          'Your last payment did not go through. Update your payment method under Payment method and invoices.',
        )
    : due
      ? msg(
          'Your last payment did not go through. If it stays unpaid, your plan ends and your projects on the server become read-only. Update your payment method under Manage billing.',
        )
      : msg(
          'Your last payment did not go through. Update your payment method under Manage billing.',
        )
  return html`<wa-callout variant="warning" data-billing-payment>
    <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
    ${text}
  </wa-callout>`
}

/**
 * What coming back from Stripe says. Not a promise of the plan: the webhook moves it. A success
 * is a callout, because the page may not show the change for a moment and the reader should not
 * think it lost; leaving without confirming is a quiet line, because nothing happened.
 */
function returnNote({ flow, how }: BillingReturn): TemplateResult {
  const text = flow === 'checkout' ? checkoutReturnText(how) : changeReturnText(how)
  // One attribute per flow, so a test and the e2e suite tell the two notes apart.
  const checkout = flow === 'checkout'
  return how === 'success'
    ? html`<wa-callout
        variant="success"
        ?data-checkout-return=${checkout}
        ?data-change-return=${!checkout}
      >
        <wa-icon slot="icon" name="circle-check"></wa-icon>
        ${text}
      </wa-callout>`
    : html`<p ?data-checkout-return=${checkout} ?data-change-return=${!checkout}>${text}</p>`
}

/** What the page shows for an action, and which press it answers to. */
interface ActionView {
  readonly label: string
  /** The request the press starts, as {@link BillingState.pending} marks it. */
  readonly pending: BillingPending
  /** The attribute the button carries, for the page's own focus and for tests. */
  readonly attribute: 'data-subscribe' | 'data-change' | 'data-keep-plan' | 'data-manage-billing'
  readonly value: string
  /** The look when it is not the first, loud, action. */
  readonly quiet: {
    readonly variant: 'brand' | 'neutral'
    readonly appearance: 'outlined' | 'plain'
  }
  readonly press: (handlers: BillingHandlers) => void
}

/**
 * How each action reads and what it calls. `stated` is whether the backend sent a state: the
 * older page keeps its own words ("Subscribe to", "Manage billing").
 */
function actionView(action: PlanAction, stated: boolean): ActionView {
  switch (action.kind) {
    case 'subscribe':
      return {
        label: stated
          ? msg(str`Upgrade to ${planName(action.plan)}`)
          : msg(str`Subscribe to ${planName(action.plan)}`),
        pending: action.plan,
        attribute: 'data-subscribe',
        value: action.plan,
        quiet: { variant: 'brand', appearance: 'outlined' },
        press: (handlers) => handlers.onSubscribe(action.plan),
      }
    case 'upgrade':
      return {
        label: msg(str`Upgrade to ${planName(action.plan)}`),
        pending: action.plan,
        attribute: 'data-change',
        value: action.plan,
        quiet: { variant: 'brand', appearance: 'outlined' },
        press: (handlers) => handlers.onChange(action.plan),
      }
    case 'downgrade':
      return {
        label: msg(str`Change to ${planName(action.plan)}`),
        pending: action.plan,
        attribute: 'data-change',
        value: action.plan,
        quiet: { variant: 'neutral', appearance: 'outlined' },
        press: (handlers) => handlers.onChange(action.plan),
      }
    case 'cancel':
      // Free is the plan a cancellation leads to: the same route, `{plan: 'free'}` (#433).
      return {
        label: msg('Cancel subscription'),
        pending: 'free',
        attribute: 'data-change',
        value: 'free',
        quiet: { variant: 'neutral', appearance: 'plain' },
        press: (handlers) => handlers.onChange('free'),
      }
    case 'keep':
      return {
        label: keepText(action.plan),
        pending: 'undo',
        attribute: 'data-keep-plan',
        value: action.plan,
        quiet: { variant: 'brand', appearance: 'outlined' },
        press: (handlers) => handlers.onKeep(),
      }
    case 'portal':
      return {
        label: stated ? msg('Payment method and invoices') : msg('Manage billing'),
        pending: 'portal',
        attribute: 'data-manage-billing',
        value: '',
        quiet: { variant: 'brand', appearance: 'outlined' },
        press: (handlers) => handlers.onManage(),
      }
  }
}

/**
 * The billing part of the account page's Plan card, or nothing on a deployment that sells
 * nothing to an account without a subscription.
 *
 * The actions are `planActions`' (#433): the first is the one loud button (DESIGN.md's
 * Commissioning Blue Rule), the rest quiet. Offline, mid-request, or with the session merely
 * held, they show disabled, and the reader is told a connection is needed.
 */
export function renderBilling(
  state: BillingState,
  handlers: BillingHandlers,
): TemplateResult | typeof nothing {
  const known = knownAccount(state.session)
  const billing = known ? state.billing : undefined
  const stated = state.account !== undefined
  const actions = known
    ? planActions({
        plan: state.plan,
        offer: state.offer ?? [],
        billing,
        account: state.account,
      }).map((action) => actionView(action, stated))
    : []
  const note = state.billingReturn === undefined ? nothing : returnNote(state.billingReturn)
  // The problem counts: a refused Checkout can empty the offer behind it (`not-offered` reloads
  // it), and the reader must still hear why the press did nothing.
  if (
    billing === undefined &&
    actions.length === 0 &&
    note === nothing &&
    state.problem === undefined
  )
    return nothing

  const disabled = !state.online || state.pending !== undefined || state.session !== 'signed-in'
  const problem =
    state.problem === undefined
      ? nothing
      : html`<wa-callout variant="danger" data-billing-problem>
          <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
          ${PROBLEMS[state.problem]({ plan: state.plan, stated })}
        </wa-callout>`
  const buttons = actions.map((action, index) => {
    const look = index === 0 ? { variant: 'brand', appearance: 'accent' } : action.quiet
    // One marking attribute per kind; Lit drops an attribute bound to `nothing`.
    const mark = (name: ActionView['attribute']) =>
      action.attribute === name ? action.value : nothing
    return html`<wa-button
      data-subscribe=${mark('data-subscribe')}
      data-change=${mark('data-change')}
      data-keep-plan=${mark('data-keep-plan')}
      data-manage-billing=${mark('data-manage-billing')}
      variant=${look.variant}
      appearance=${look.appearance}
      ?disabled=${disabled}
      ?loading=${state.pending === action.pending}
      @click=${() => action.press(handlers)}
    >
      ${action.label}
    </wa-button>`
  })
  const offline =
    actions.length > 0 && !state.online
      ? html`<p data-billing-offline data-note>${msg('Needs a connection')}</p>`
      : nothing

  // One outer template for every state, so the status region is the same element before and
  // after a request: a live region that arrives together with its content is not announced.
  return html`<div data-billing class="wa-stack wa-gap-s">
    ${note}
    ${
      billing === undefined
        ? nothing
        : // With a state, its headline says the dates and the change (`renderAccountState`).
          stated
          ? paymentProblem(billing, stated)
          : html`${dates(billing)}${planChange(planChangeOf(undefined, billing))}${paymentProblem(billing, stated)}`
    }
    <div data-billing-status role="status" class="wa-stack wa-gap-s">${problem}</div>
    ${actions.length > 0 ? html`<div class="wa-cluster wa-gap-s">${buttons}</div>` : nothing}
    ${offline}
  </div>`
}
