/**
 * Paid plans through Stripe (#263, backend #60): what this deployment sells, the subscription an
 * account has, and the two Stripe-hosted pages that change it.
 *
 * **Card data never reaches this code.** Subscribing is a Stripe-hosted Checkout, each plan change
 * a Stripe Customer Portal flow for exactly that change (#433), and the payment method and invoices
 * the Portal home: the API answers a URL and
 * the browser is sent there by a top-level navigation. That is why there is no Stripe.js and why
 * the Content-Security-Policy names no Stripe origin: a navigation is not a fetch, so neither
 * `connect-src` nor `form-action` applies to it.
 *
 * **Stripe is the source of truth for the plan.** Nothing here grants anything: a signed webhook
 * sets `plan` on the account, and the page learns of it by reading the profile again.
 *
 * Every `/billing` route answers 404 on a deployment without Stripe; this module reads that as
 * "nothing for sale here" and the page then behaves as it did before billing existed.
 *
 * **It never throws**, like `waitlist.ts`: the status decides the outcome, never the problem's
 * title, and a failure is an outcome to switch on.
 *
 * @module
 */

import { msg } from '@lit/localize'
import type { LocalCache } from '../data/index.js'
import { isWaitlistPlan, type Plan, readPlan } from '../domain/plan.js'
import { accessToken } from './tokens.js'

/** Stripe's subscription status, as the contract's `Billing.status` enumerates it. */
export type BillingStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'incomplete'
  | 'incomplete_expired'
  | 'paused'

/**
 * Whether a subscription in each status can still charge the account. Mirrors the backend's
 * refusal of a second Checkout (`409 already-subscribed`): live (active, trialing, past due),
 * first payment pending (incomplete), an open invoice (unpaid) or resumable (paused). Only an
 * ended subscription leaves room to subscribe again; every other change goes through the portal.
 */
const CHARGES: Readonly<Record<BillingStatus, boolean>> = Object.freeze({
  active: true,
  trialing: true,
  past_due: true,
  unpaid: true,
  incomplete: true,
  paused: true,
  canceled: false,
  incomplete_expired: false,
} satisfies Record<BillingStatus, boolean>)

/**
 * Whether the status grants the plan, so the period end is the next billing date. As the
 * contract says: `active`, `trialing` and `past_due` grant it; the others leave the account free.
 */
const GRANTS: Readonly<Record<BillingStatus, boolean>> = Object.freeze({
  active: true,
  trialing: true,
  past_due: true,
  unpaid: false,
  incomplete: false,
  paused: false,
  canceled: false,
  incomplete_expired: false,
} satisfies Record<BillingStatus, boolean>)

/** The Stripe subscription the account's plan follows, as the profile's `billing` reports it. */
export interface Billing {
  readonly status: BillingStatus
  /** When the current period ends, ISO-8601: the next billing date, or the end date. */
  readonly currentPeriodEnd?: string
  /** True when the subscription ends at {@link currentPeriodEnd} instead of renewing. */
  readonly cancelAtPeriodEnd: boolean
  /**
   * A plan change Stripe has scheduled (#397, backend #98): `{ plan, at }`, `at` an ISO-8601
   * instant; absent when nothing is scheduled, and `null` is read the same way. Left unchecked
   * here, so a malformed one never costs the rest of the subscription: read it through
   * {@link pendingChangeOf}. Absent from a backend older than #108, so nothing is announced there.
   */
  readonly pendingChange?: unknown
}

/**
 * A plan change scheduled for the end of the paid period (ADR 0025), as this client reads it.
 */
export interface PendingChange {
  /** The plan the account changes to. */
  readonly plan: Plan
  /** When, in seconds since the epoch, as the page's other dates are. */
  readonly at: number
  /**
   * `at` is the start of a UTC day an operator picked (a complimentary plan's end, #432), not a
   * moment: it is said as that day everywhere. Formatted locally, midnight UTC is the day before
   * anywhere west of UTC, and the page would name two days for one change.
   */
  readonly utcDay?: true
}

const isStatus = (value: unknown): value is BillingStatus =>
  typeof value === 'string' && Object.hasOwn(CHARGES, value)

/** Whether a value is a {@link Billing}. Checked by shape at the trust boundary, as `isProfile` is. */
export function isBilling(value: unknown): value is Billing {
  if (typeof value !== 'object' || value === null) return false
  const billing = value as Record<string, unknown>
  return (
    isStatus(billing.status) &&
    typeof billing.cancelAtPeriodEnd === 'boolean' &&
    (billing.currentPeriodEnd === undefined || typeof billing.currentPeriodEnd === 'string')
  )
}

/**
 * Whether the subscription's last payment failed while Stripe still retries it (`past_due`,
 * #429). The plan still holds, but an unpaid end comes with no scheduled change to announce it,
 * so the projects page warns on this instead. `unpaid` is not it: by then the plan has lapsed.
 */
export function paymentDueOf(billing: Billing | undefined): boolean {
  return billing?.status === 'past_due'
}

/**
 * The scheduled plan change, when the subscription reports a readable one: a plan this build
 * knows and an instant that parses. Anything else reads as nothing scheduled, since announcing a
 * change on a guess would be worse than announcing none.
 */
export function pendingChangeOf(billing: Billing | undefined): PendingChange | undefined {
  const raw = billing?.pendingChange
  if (typeof raw !== 'object' || raw === null) return undefined
  const { plan: rawPlan, at: rawAt } = raw as Record<string, unknown>
  const plan = readPlan(rawPlan)
  const at = typeof rawAt === 'string' ? Date.parse(rawAt) : Number.NaN
  if (plan === undefined || Number.isNaN(at)) return undefined
  return { plan, at: Math.floor(at / 1000) }
}

/** Whether the account has a subscription that can still charge it; see {@link CHARGES}. */
export function canCharge(billing: Billing | undefined): boolean {
  return billing !== undefined && CHARGES[billing.status]
}

/** Whether the subscription grants the plan; see {@link GRANTS}. */
export function grantsPlan(billing: Billing): boolean {
  return GRANTS[billing.status]
}

/**
 * What coming back from Checkout says: on the account page, and in the shell's live region,
 * which is how a screen reader hears it — the note itself arrives with the page. One `msg()`
 * for both. Not a promise of the plan: Stripe's webhook grants it.
 */
export function checkoutReturnText(how: 'success' | 'cancel'): string {
  return how === 'success'
    ? msg(
        'Thank you. Your plan changes as soon as Stripe confirms the payment, usually within a minute.',
      )
    : msg('Checkout was cancelled. Nothing was charged.')
}

/**
 * What coming back from a Portal plan-change flow says (#433), on the account page and in the
 * shell's live region, as {@link checkoutReturnText} does for Checkout. Not a promise either: the
 * webhook moves the plan, and an upgrade's prorated charge may still be refused.
 */
export function changeReturnText(how: 'success' | 'cancel'): string {
  return how === 'success'
    ? msg(
        'Thank you. Your change is being applied and shows here as soon as Stripe confirms it, usually within a minute.',
      )
    : msg('Your plan was not changed.')
}

/** Which Stripe page the browser came back from, and how it left it. */
export interface BillingReturn {
  /** `checkout` from Checkout (subscribing), `change` from a Portal plan-change flow. */
  readonly flow: 'checkout' | 'change'
  readonly how: 'success' | 'cancel'
}

/**
 * The query keys Stripe's return appends to the account page's URL, one per flow: the backend's
 * `STRIPE_RETURN_URL` with `checkout=…` after Checkout, and `change=…` after a Portal flow (the
 * Portal's own back link sends `change=cancel`).
 *
 * why one table: the Portal flows are not yet verified in Stripe's sandbox (backend #119), and
 * this is the client's whole dependence on how Stripe comes back. If the sandbox shows other
 * words, they change here.
 */
export const BILLING_RETURN_KEYS: readonly BillingReturn['flow'][] = ['checkout', 'change']

/** The return a query carries, or `undefined` when it carries none this build reads. */
export function billingReturnOf(query: URLSearchParams): BillingReturn | undefined {
  for (const flow of BILLING_RETURN_KEYS) {
    const how = query.get(flow)
    if (how === 'success' || how === 'cancel') return { flow, how }
  }
  return undefined
}

/** What `GET /billing` came to. */
export type OfferOutcome =
  /** The plans `POST /billing/checkout` accepts, in plan order. */
  | { readonly kind: 'offer'; readonly plans: readonly Plan[] }
  /** 404: the deployment has no Stripe, so nothing is for sale. */
  | { readonly kind: 'none' }
  /** Signed out, offline, or any other answer: the server could not say. */
  | { readonly kind: 'unknown' }

/** What starting a Checkout or a portal session came to. */
export type SessionOutcome =
  /** The Stripe-hosted page to send the browser to. */
  | { readonly kind: 'redirect'; readonly url: string }
  /** No token held, or 401. */
  | { readonly kind: 'signed-out' }
  /** Checkout's 409: a subscription that can still charge exists; change it in the portal. */
  | { readonly kind: 'already-subscribed' }
  /**
   * Checkout's 409 `complimentary` (backend #116): the account pays nothing, and only an operator
   * changes its plan. There is no subscription, so the portal is no answer either.
   */
  | { readonly kind: 'complimentary' }
  /** The portal's 409: the account never started a Checkout, so there is nothing to manage. */
  | { readonly kind: 'no-billing-account' }
  /** A change's 409 `change-pending`: a lower plan or the end is already scheduled; Keep first. */
  | { readonly kind: 'change-pending' }
  /** A change's 409 `same-plan`: the account already holds the plan; the profile is behind. */
  | { readonly kind: 'same-plan' }
  /** A change's 400 `not-a-billable-plan`: the plan is neither Free nor on sale here any more. */
  | { readonly kind: 'not-billable' }
  /** 429: too many sessions started by this account. */
  | { readonly kind: 'rate-limited' }
  /** 404 or 400: the plan, or billing itself, is no longer sold here; the offer is stale. */
  | { readonly kind: 'not-offered' }
  /** A network error, a 503, any other status, or a 200 without a usable URL. */
  | { readonly kind: 'unavailable' }

/** What taking back a scheduled change (`POST /billing/undo`) came to. */
export type UndoOutcome =
  /** 204: nothing is scheduled any more, also when nothing was; the profile already shows it. */
  | { readonly kind: 'done' }
  | { readonly kind: 'signed-out' }
  /** 409 `complimentary`: the end of a complimentary plan is the operator's to take back. */
  | { readonly kind: 'complimentary' }
  /** 409 `no-billing-account`: no live subscription to take a change back from. */
  | { readonly kind: 'no-billing-account' }
  | { readonly kind: 'rate-limited' }
  /** 404: the deployment has no Stripe. */
  | { readonly kind: 'not-offered' }
  /** A network error, a 503 (part of the undo may be made; repeat it), or any other answer. */
  | { readonly kind: 'unavailable' }

/** The billing calls. Injected so views and the shell test without a server. */
export interface BillingApi {
  /** The plans for sale. */
  offer(): Promise<OfferOutcome>
  /** A Checkout for `plan`. */
  checkout(plan: Plan): Promise<SessionOutcome>
  /** A Customer Portal session on its home: the payment method and invoices. */
  portal(): Promise<SessionOutcome>
  /** A Customer Portal flow for exactly the change to `plan`; `free` cancels (#433). */
  change(plan: Plan): Promise<SessionOutcome>
  /** Takes back the scheduled downgrade or cancellation, with no Stripe page (#433). */
  undo(): Promise<UndoOutcome>
}

/** The calls the account page makes: the shell wraps them to react to what they answer. */
export type BillingActions = Pick<BillingApi, 'checkout' | 'portal' | 'change' | 'undo'>

const UNAVAILABLE: SessionOutcome = { kind: 'unavailable' }
const UNAVAILABLE_UNDO: UndoOutcome = { kind: 'unavailable' }

/** The 409 reasons `POST /billing/change` names besides `complimentary`, read as themselves. */
type ChangeConflict = 'no-billing-account' | 'change-pending' | 'same-plan'

/**
 * A session URL the browser may be sent to: absolute `https` and nothing else. Not narrowed to
 * Stripe's own hosts, because Stripe serves Checkout and the portal from an operator's custom
 * domain when one is configured; the URL comes from our own API either way. The scheme check is
 * what matters: a `javascript:` or `data:` URL handed to `location.assign` would run in the page.
 */
function sessionUrl(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const url = (body as Record<string, unknown>).url
  if (typeof url !== 'string') return undefined
  try {
    return new URL(url).protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

/**
 * The `reason` of a problem body, or `undefined` when there is none to read: a body that is not
 * JSON (a proxy's page) is not a reason, and the caller falls back to what the status means.
 */
async function problemReason(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return undefined
    const reason = (body as Record<string, unknown>).reason
    return typeof reason === 'string' ? reason : undefined
  } catch {
    return undefined
  }
}

/**
 * The API client, in the style of `waitlistApi`: the access token is read when a call is made,
 * and with none held nothing is asked.
 *
 * @param baseUrl `/api`, behind the application's own origin
 * @param fetchImpl injected by tests
 */
export function billingApi(baseUrl: string, fetchImpl: typeof fetch = fetch): BillingApi {
  const base = baseUrl.replace(/\/+$/, '')

  /**
   * POSTs to a billing route with the bearer token. `undefined` when no token is held, so
   * nothing is asked; a network failure is `'unreachable'`.
   */
  const post = async (
    path: string,
    body?: string,
  ): Promise<Response | 'unreachable' | undefined> => {
    const token = accessToken()
    if (token === undefined) return undefined
    try {
      return await fetchImpl(`${base}${path}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          // Only with a body: the portal takes none, and an empty body labelled JSON is a 400.
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body }),
      })
    } catch {
      return 'unreachable'
    }
  }

  /**
   * Starts a session. `conflict` reads this route's 409 from its `reason` (`undefined` when the
   * body has none): each route names its own. `invalid` is what its 400 means.
   */
  const start = async (
    path: string,
    conflict: (reason: string | undefined) => SessionOutcome,
    invalid: SessionOutcome,
    body?: string,
  ): Promise<SessionOutcome> => {
    const response = await post(path, body)
    if (response === undefined) return { kind: 'signed-out' }
    if (response === 'unreachable') return UNAVAILABLE
    if (response.status === 401) return { kind: 'signed-out' }
    if (response.status === 409) return conflict(await problemReason(response))
    if (response.status === 429) return { kind: 'rate-limited' }
    if (response.status === 404) return { kind: 'not-offered' }
    if (response.status === 400) return invalid
    if (!response.ok) return UNAVAILABLE
    let parsed: unknown
    try {
      parsed = await response.json()
    } catch {
      return UNAVAILABLE
    }
    const url = sessionUrl(parsed)
    return url === undefined ? UNAVAILABLE : { kind: 'redirect', url }
  }

  /**
   * A 409 read by its `reason`: `complimentary` on any route, which no route's own conflict
   * describes, then the route's `known` reasons, and `fallback` for anything else.
   */
  const conflictOf =
    (known: readonly ChangeConflict[], fallback: SessionOutcome) =>
    (reason: string | undefined): SessionOutcome => {
      if (reason === 'complimentary') return { kind: 'complimentary' }
      const match = known.find((kind) => kind === reason)
      return match === undefined ? fallback : { kind: match }
    }

  return {
    async offer(): Promise<OfferOutcome> {
      const token = accessToken()
      if (token === undefined) return { kind: 'unknown' }
      let parsed: unknown
      try {
        const response = await fetchImpl(`${base}/billing`, {
          headers: { accept: 'application/json', authorization: `Bearer ${token}` },
        })
        if (response.status === 404) return { kind: 'none' }
        if (!response.ok) return { kind: 'unknown' }
        parsed = await response.json()
      } catch {
        return { kind: 'unknown' }
      }
      const plans = offeredPlans(parsed)
      return plans === undefined ? { kind: 'unknown' } : { kind: 'offer', plans }
    },
    checkout: (plan) =>
      start(
        '/billing/checkout',
        conflictOf([], { kind: 'already-subscribed' }),
        { kind: 'not-offered' },
        JSON.stringify({ plan }),
      ),
    portal: () =>
      start('/billing/portal', conflictOf([], { kind: 'no-billing-account' }), {
        kind: 'not-offered',
      }),
    // An unknown 409 is no conflict this page can explain: "try again" is the honest answer,
    // and the shell rereads the profile behind it.
    change: (plan) =>
      start(
        '/billing/change',
        conflictOf(['no-billing-account', 'change-pending', 'same-plan'], UNAVAILABLE),
        { kind: 'not-billable' },
        JSON.stringify({ plan }),
      ),
    async undo(): Promise<UndoOutcome> {
      const response = await post('/billing/undo')
      if (response === undefined) return { kind: 'signed-out' }
      if (response === 'unreachable') return UNAVAILABLE_UNDO
      if (response.ok) return { kind: 'done' }
      if (response.status === 401) return { kind: 'signed-out' }
      if (response.status === 429) return { kind: 'rate-limited' }
      if (response.status === 404) return { kind: 'not-offered' }
      if (response.status !== 409) return UNAVAILABLE_UNDO
      const reason = await problemReason(response)
      return reason === 'complimentary' || reason === 'no-billing-account'
        ? { kind: reason }
        : UNAVAILABLE_UNDO
    },
  }
}

/**
 * The plans of a `BillingOffer` body, or of a cached one. A body without a `plans` array is
 * refused; a plan in it this build cannot sell (`free`, or a tier from a later version) is left
 * out rather than refusing the rest, because the others are still for sale.
 */
function offeredPlans(body: unknown): readonly Plan[] | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const plans = (body as Record<string, unknown>).plans
  if (!Array.isArray(plans)) return undefined
  // `readPlan` first, so an older server's `member` is offered as home (#384); then
  // `isWaitlistPlan`: a plan with one below it, which is every plan a Checkout can sell.
  return plans.map(readPlan).filter(isWaitlistPlan)
}

/**
 * Loads the offer, preferring the cache and correcting it from the server: the
 * `resolvePlanMatrix` ladder. A 404 is cached as an empty offer, so a deployment that drops
 * Stripe stops offering it on every device that hears so; signed out or offline, the cached
 * answer stands. The offer is the deployment's, the same for every account, so a late answer
 * needs no sign-out guard.
 *
 * Never throws. `onOffer` fires up to twice, cached then corrected, never with the same answer
 * twice, and not at all when neither cache nor server has one.
 */
export async function resolveBillingOffer(
  api: BillingApi,
  cache: LocalCache,
  onOffer: (plans: readonly Plan[]) => void,
  now: () => string = () => new Date().toISOString(),
): Promise<void> {
  let cached: readonly Plan[] | undefined
  try {
    const stored = await cache.readBillingOffer()
    cached = stored === undefined ? undefined : offeredPlans(stored)
  } catch {
    cached = undefined
  }
  if (cached !== undefined) onOffer(cached)

  const outcome = await api.offer()
  if (outcome.kind === 'unknown') return
  const fresh = outcome.kind === 'offer' ? outcome.plans : []
  await cache.writeBillingOffer({ plans: fresh, fetchedAt: now() }).catch(() => {
    // A cache that refuses the write still leaves this session's page correct.
  })
  if (JSON.stringify(fresh) !== JSON.stringify(cached)) onOffer(fresh)
}
