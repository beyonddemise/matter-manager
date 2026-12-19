# 26. Account states and complimentary plans

Date: 2026-12-18

## Status

Accepted (amends 0025)

## Context

The account page could not say what an account pays next. `GET /profile` sent `billing`
(`status`, `currentPeriodEnd`, `cancelAtPeriodEnd`, `pendingChange`), and the app inferred a date
from it, with no amount. Every plan change went to the Stripe Customer Portal home, where the user
had to find the option.

Operators set paid plans by hand with `PUT /customer` or `PATCH /profile`. `BillingService.sync`
wrote `plan` from Stripe on every webhook, so the next Stripe event could drop such a plan to Free.
There was no way to give a paid plan for free that survived a sync, and no way to let a paying
subscriber skip payments for a while.

The design, its options and the issue list are in
`docs/superpowers/specs/2026-12-17-billing-and-account-states-design.md` (issue #431).

## Decision

1. **Every account is in exactly one of four states**, and the backend computes it. The clients
   never infer it from `plan` and `billing`. `GET /profile` sends it as `account` (backend #118),
   derived in one place (`AccountState`) from the record's `plan`, `complimentary`, `billing` and
   free extension. Answering it never calls Stripe.
   - `free`: the Free plan, nothing scheduled. An `unpaid` or `canceled` subscription is here too,
     because the sync has already set the plan to Free — unless a complimentary grant holds the
     plan: a grant cancels the subscription and keeps its paid plan through every later sync, so
     that account is `complimentary`.
   - `renewing`: a paid plan that renews. `past_due` stays here; the payment problem is shown from
     `billing.status`. A paid plan with no subscription behind it is `renewing` with no payment
     fields.
   - `changing`: a paid plan with a scheduled change. `change.kind` is `cancel` or `downgrade` when
     Stripe scheduled it, and `comp-end` when an operator scheduled the end of a complimentary plan.
   - `complimentary`: a paid plan an operator granted, with no payments and no end scheduled.

   A free extension is not a state: it is `freeUntil` on `renewing` or `changing`. `nextPayment`
   (amount including tax, currency, date) comes from Stripe's invoice preview, cached on the record
   by every sync.
2. **Each plan change on a paid subscription opens a Stripe Portal deep link for exactly that
   change** (approach A). A Free account's first subscription still goes through Checkout
   (`POST /billing/checkout`).
   Upgrades apply at once and are prorated; downgrades and cancellations wait for the period end
   (ADR 0025). Undoing a scheduled change is a backend call, because no money moves:
   `POST /billing/change` and `POST /billing/undo` (backend #119), used by the account page since
   frontend #433. The Portal home (`POST /billing/portal`) stays, for the payment method and
   invoices. No upgrade is offered while a change is scheduled; "Keep {plan}" comes first.
3. **A complimentary plan survives Stripe sync** (backend #116). The record holds
   `complimentary {plan, grantedBy, grantedAt, note, endsAt?, endsTo?}`. While it is set, `plan`
   equals `complimentary.plan`: the sync still records `billing`, but never changes `plan` and fires
   no `PlanChanged`. The plain plan paths (`PUT /customer {plan}`, an operator's
   `PATCH /profile {plan}`, `POST /billing/checkout`) answer 409 `complimentary`. The plan changes
   only by changing the grant. A one-shot migration made every hand-set paid plan that no
   subscription can charge complimentary, with note `migrated` and no mail.
4. **A grant refunds a paying subscriber** (backend #117). Each Stripe subscription of the account
   that can still charge is cancelled at once, also one already set to cancel at its period end.
   The refund is the amount paid on its last paid invoice times the unused fraction of that
   invoice's period, to the card that paid it. Open invoices are voided and open Checkout sessions
   expired. `?dryRun=true` answers the refund first, for the admin's confirmation.
5. **A complimentary plan ends or is lowered on a day, announced** (backend #117).
   `DELETE /customer/complimentary` sets `endsAt` and `endsTo` (`free` or `home`), by default 30
   days ahead. The account is then `changing` and gets the ADR 0025 notice, mails and project
   pre-choice. An hourly job applies the end within an hour of 00:00Z that day, through the plan
   path that fires `PlanChanged`. This amends ADR 0025, where only Stripe's webhook at the period
   end changes the plan on a downgrade. Raising a grant applies at once. Granting the same plan again
   withdraws the end. A lower grant is refused with 409 `lower-by-ending`.
6. **Operators extend a paying subscription free of charge to a day** (backend #120).
   `PUT /customer/extension {email, until, note}` sets a Stripe trial ending at 00:00Z on `until`,
   without proration. Then the subscription does what it would have done: it renews, or a scheduled
   cancellation or downgrade takes effect on `until`. `until` must be later than the period paid for
   (`paidThrough`). The record holds `extension`, and a sync clears it once `until` has passed.
   Complimentary accounts and accounts with no `active` or `trialing` subscription are refused.
7. **The welcome mail is the operator's choice.** Create-and-comp (`PUT /customer` with
   `complimentary`) and grant (`PUT /customer/complimentary`) take `notify`. With `true` the person
   is mailed the plan, a link to the app, how to sign in, and any refund. With `false` (the default)
   nothing is sent, and the person sees the plan at their first sign-in.

## Consequences

- The account page states the plan, the next payment and its day, or that nothing is paid and
  why, without inferring it (frontend #432). A backend older than #118 sends no `account`, and the
  page falls back to what it showed before.
- A complimentary account has no payment actions. To change its plan, an operator changes the
  grant. A complimentary end is a downgrade like any other: the owner is told in advance and keeps
  the ADR 0025 choices.
- Nobody pays for a complimentary period. A refund failure leaves the grant in place and answers
  503; a repeat finishes the refund and the cancellation without refunding twice.
- Comp routes are keyed by e-mail, so an operator can comp a person who has never signed in. The
  record is keyed by verified address, so every sign-in method finds it.
- A comp end is applied by our job, not by Stripe, because no subscription exists whose webhook
  could switch it. It can lag up to an hour.
- Goal 2 of the design ("one button per action") is met since frontend #433. The Portal flows
  behind the buttons are verified in Stripe's sandbox by the owner (backend #119), not by tests.
- We considered a fully in-app flow (approach B: our own preview and confirm, our own handling of
  SCA and failed charges). We rejected it for now: about twice the backend work, and Stripe's pages
  already confirm money moves. It stays possible later without changing the states.
- We considered a better-configured Portal home with one "Manage billing" button (approach C). We
  rejected it: the user still hunts for the option inside Stripe.
- We considered ending a complimentary plan at once, and its design first listed end dates as a
  non-goal. We rejected an immediate end: it would lock projects with no warning, which ADR 0025
  rules out.
