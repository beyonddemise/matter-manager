# Billing and account states: see what you pay next, easy plan changes, complimentary and free extensions

Status: designed 2026-12-17. Source: issue #431, copied here as written. Spans this repo,
`matter-manager-backend` and `matter-manager-admin`.

As-built notes, dated, mark where the build differs from the design. They do not rewrite it.
ADR 0026 describes the decision as built.

## Why

An account holder should see at a glance **which plan they are on, what they pay next and when**, or that they pay nothing and why. Changing plan must be easy and safe: **upgrades immediate and prorated**, **downgrades and cancellations at the end of the paid period**. Operators need to make accounts **complimentary** and to **extend a subscription free of charge**, from the admin UI rather than curl.

## Account states

Every account is in exactly one, computed by the backend:

| State | Meaning |
|---|---|
| `free` | Free, no subscription, no expiry |
| `renewing` | Paid through Stripe, renews (shows next payment amount + date) |
| `changing` | Paid, a downgrade/cancellation (or a comp end) is scheduled (shows date, Undo, project consequences) |
| `complimentary` | Paid plan granted by an operator, no payments |

Free extensions and payment problems are shown on `renewing`/`changing`, not separate states.

## Decisions (2026-12-17)

- **Approach A:** the app shows state and next payment; each change button opens a Stripe Customer Portal **deep-link flow** for exactly that change; Portal configured for `always_invoice` upgrades and period-end downgrades/cancels. Undo is a backend call. (B: fully in-app; C: Portal home only — rejected.)
- **Comp on a paying subscriber:** the subscription is cancelled at once and the unused part refunded (option A).
- **Usual comp flow:** operator creates a new account by e-mail and makes it complimentary Home or Pro in one step.
- **Welcome mail:** the operator decides per grant whether a welcome mail is sent.
- **Free extension:** operator moves a Stripe subscription's next charge to a later date (e.g. 31 Dec → 30 Apr) free of charge; the subscription then does what it would have done (renew, or end).
- A comped account has no payment actions; to change, the operator changes the comp.

### Confirmed (2026-12-17)

- **Ending or lowering a comp is announced** on a date (default 30 days ahead) with the ADR 0025 notice, mails and project pre-choice, rather than applied at once.
- **Migration:** accounts with a curl-set paid plan and no Stripe subscription become complimentary (note "migrated", no mail).

## Depends on (existing)

- beyonddemise/matter-manager-backend#97, beyonddemise/matter-manager-admin#3 — rename `member` → `home`
- beyonddemise/matter-manager-backend#98, beyonddemise/matter-manager-backend#110 — pending plan change from Stripe

## Work

The child issues are linked as sub-issues below, in build order.

(On GitHub, the sub-issues of #431. The full design follows; in the issue it sat in a
collapsed "Full design" section.)

---

## Intent

An account holder opens the account page and sees, without reading twice, **what plan they are on,
what they will pay next and when** — or that they pay nothing and why. Changing plan is easy and
feels safe:

- **Upgrade** applies **immediately**, charged **prorated** to the end of the current period; the
  next renewal is at the new price.
- **Downgrade** (Pro → Home, paid → Free) applies **at the end of the paid period**.
- **Cancellation** applies **at the end of the paid period**, and can be undone until then.

Operators can make an account **complimentary** from the admin UI. The usual case (user,
2026-12-17): the operator **creates a new account by e-mail** (Free, the person may never have
signed in), makes it complimentary and sets it to Home or Pro. Comping an account that already
pays through Stripe is the rarer edge case.

Operators can also **extend a paid subscription free of charge** to a chosen date (user,
2026-12-17): e.g. it is paid to 31 Dec 2026 and is extended to 30 Apr 2027. Nothing is charged
until then; the subscription keeps what it would have done (renews then, or ends then if it was
cancelled).

## The four account states

Every account is in exactly one state. The backend computes it; the clients never infer it.

| State | Meaning | Account page leads with |
|---|---|---|
| `free` | Free plan, no subscription, no expiry | "Free plan" and what an upgrade adds |
| `renewing` | Paid through Stripe, renews | "Home plan · next payment €9.00 on 14 Jan 2027" |
| `changing` | Paid through Stripe, a downgrade or cancellation is scheduled | "Pro until 14 Jan 2027, then Home" + **Undo** + what happens to projects |
| `complimentary` | Paid plan granted by an operator, no expiry, no payments | "Pro plan · complimentary" — no payment line, no payment actions |

A **free extension** is not a state either: it is shown on `renewing` ("Free until 30 Apr 2027,
then €9.00 per month") and on `changing` ("Pro, free until 30 Apr 2027, then Free").

A payment problem (`past_due`, `unpaid`) is not a fifth state: it is a warning shown on `renewing`
or `changing` (today's callout, unchanged).

> **As built (2026-12-18, backend #118, PR #449).** The four states hold, with three
> differences. A scheduled end or lowering of a complimentary plan makes the account `changing`,
> with `change.kind` `comp-end`; the design names only `cancel` and `downgrade`. An `unpaid` or
> `canceled` subscription leaves the account on `free`, because the sync already sets the plan to
> Free — unless a complimentary grant holds the plan (a grant cancels the subscription and keeps
> its paid plan), which makes it `complimentary`; only `past_due` stays on `renewing` or
> `changing`. A paid plan with no subscription
> behind it (an operator's plan without a grant, rare after the migration) is `renewing` with no
> payment fields.

Sketch of the account page's Plan card, `renewing`:

```
┌ Plan ─────────────────────────────────────────────┐
│ Home                                    [Your plan]│
│ Next payment €9.00 on 14 Jan 2027                  │
│                                                    │
│ [Upgrade to Pro]   Cancel subscription             │
│ Manage payment method and invoices →               │
└────────────────────────────────────────────────────┘
```

`changing` (downgrade scheduled):

```
┌ Plan ─────────────────────────────────────────────┐
│ Pro until 14 Jan 2027, then Home        [Your plan]│
│ No further payment for Pro. From 14 Jan: €9.00/mo  │
│ ⚠ 2 projects become read-only then. Choose which → │
│ [Keep Pro]                                         │
└────────────────────────────────────────────────────┘
```

## Goals

1. The next payment (amount incl. tax, currency, date) is always visible on a renewing account.
2. One button per action — Upgrade to X, Change to Y, Cancel, Undo — each doing exactly that.
3. Upgrades immediate and prorated; downgrades and cancellations at period end; undo of a scheduled
   change in one click without leaving the app.
4. Complimentary is a first-class, durable state that Stripe syncs never overwrite.
5. Operators grant, change and end complimentary in the admin UI, without curl.
6. Operators extend a Stripe subscription free of charge to a date; the account holder sees the
   free period and the date of the next payment.

## Non-goals

- Our own payment or confirm UI for charges (approach B below). Stripe's pages confirm money moves.
- Complimentary end dates. Complimentary has no expiry; an operator ends it by hand.
- Annual billing, coupons, trials, multiple seats.
- Receipts and renewal mails: Stripe sends them.
- A complimentary account buying a higher plan: the operator changes the comp instead.

> **As built (2026-12-18, backend #117).** The second non-goal predates the decision "Ending or
> lowering a comp is announced" above, and that decision won. A complimentary plan never ends by
> itself, but an operator schedules its end or lowering on a day (`DELETE
> /customer/complimentary`, default 30 days ahead). It is not ended at once.

## Anti-goals (failure even if it works)

- A user is charged while complimentary, or charged twice.
- A complimentary account drops to Free because of a Stripe webhook.
- A button lands the user on the Portal home page to hunt for the option.
- A downgrade or cancellation surprises the user: it is always announced with its date and its
  consequences for projects (ADR 0025).

## Constraints and facts (2026-12-17)

- Backend `BillingService.sync` overwrites `plan` from Stripe on every webhook
  (`BillingService.java:407`); an operator-set plan is lost on the next event.
- The only non-Stripe plan path is operator curl: `PUT /customer`, `PATCH /profile`. The admin app
  never writes a plan (`src/api/accounts.ts:125`).
- `GET /profile` returns `billing {status, currentPeriodEnd, cancelAtPeriodEnd}`; `pendingChange`
  is on unmerged backend branches (#98, #110).
- The account page shows "Next billing date" / "Your subscription ends on" without an amount
  (`frontend/src/ui/views/account-billing.ts:107`), and sends every change to the Portal home.
- The plan is still `member` in the backend (#97 backend, #3 admin): the rename lands first.
- Entitlements go through the seam (ADR 0009); limits from the plan matrix (ADR 0020); downgrade
  grace, pre-choice and keep-on-device per ADR 0025.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | The app shows state and next payment (from Stripe's invoice preview); each change button opens a **Portal deep-link flow** for exactly that change; Portal configured for immediate prorated upgrades and period-end downgrades/cancels. Undo is a backend call. | Least code; Stripe handles SCA, failed prorated charges, receipts. Confirm screens look like Stripe. |
| B | Fully in-app: backend previews and applies changes, app confirm dialog. | One look, full control; we own SCA, failed charges, schedule sync. About twice the backend work. |
| C | Better-configured Portal home, one "Manage billing" button. | Almost free; the user hunts inside Stripe. Fails goal 2. |

Chosen: **A** (user, 2026-12-17). B stays possible later without changing the states.

## Design

### 1. Backend: the account state on `/profile`

`GET /profile` gains `account`:

```jsonc
"account": {
  "state": "renewing",              // free | renewing | changing | complimentary
  "plan": "home",                   // the plan in force now
  "nextPayment": { "amount": 900, "currency": "eur", "at": "2027-01-14T00:00:00Z" }, // renewing; changing when the new plan is paid
  "change": { "plan": "free", "at": "2027-01-14T00:00:00Z", "kind": "cancel" },     // changing only; kind: cancel | downgrade
  "periodEnd": "2027-01-14T00:00:00Z"  // renewing, changing
}
```

- `state` is derived in one place (an `AccountState` in the billing module) from `plan`, the new
  `complimentary` field and `billing` (incl. `pendingChange` from #98/#110).
- `nextPayment` comes from Stripe's invoice preview (`invoices.createPreview` for the
  subscription). It is **cached on the record** and refreshed by `sync` (every subscription and
  invoice webhook), so `/profile` never calls Stripe on read. Add `invoice.upcoming`,
  `invoice.paid` and `invoice.finalized` to the handled events if needed to keep it fresh.
- `amount` is in minor units, total including tax, as Stripe states it.
- `freeUntil` (ISO date) is present while an operator's free extension runs; `nextPayment.at`
  is then that date.
- `billing` stays for the payment-problem callout; the client stops inferring dates from it.

> **As built (2026-12-18, backend #118, `openapi.yaml` `Account`).** `account` is on every
> profile answer. It also carries `freeUntil` and `complimentary {endsAt, endsTo}`; the latter
> only on a `changing` account whose `change.kind` is `comp-end`, which is a third kind beside
> `cancel` and `downgrade`. Days an operator picks (`freeUntil`, `complimentary.endsAt`) are
> dates meaning that UTC day; moments Stripe sets are date-times. `nextPayment` is cached on the
> record as `billing.nextPayment` by every sync; no extra webhook events were added for it. The
> sync asks Stripe only for an account that will pay again, so `nextPayment` is absent on `free`,
> `complimentary` and cancelling accounts.

### 2. Backend: change-plan endpoints (Portal deep links)

`POST /billing/change {plan}` → `{url}`: a Portal session with `flow_data`:
- higher plan: `subscription_update_confirm` with the target price — Stripe shows the prorated
  charge and charges it at once;
- lower paid plan: the same flow; the Portal configuration schedules it at period end;
- `free`: `subscription_cancel` (cancel at period end).
- `free` → paid stays `POST /billing/checkout` (today).
- 409 `complimentary` on a complimentary account; 409 `no-billing-account` as today.

`POST /billing/undo` → 204: removes the scheduled change directly in Stripe (clears
`cancel_at_period_end`, or releases the subscription schedule). No money moves, so no Stripe page.
Then `sync`.

`POST /billing/portal` stays, relabelled in the app as "Payment method and invoices".

**Portal configuration** (as code or a documented script, both Stripe modes):
`subscription_update.proration_behavior = always_invoice`;
`subscription_update.schedule_at_period_end.conditions = [decreasing_item_amount]`;
`subscription_cancel.mode = at_period_end`. This is the "Portal set to schedule downgrades at
period end" item of #98, made explicit.

> **Not built yet (2026-12-18).** `POST /billing/change`, `POST /billing/undo` and the Portal
> configuration are backend #119. Until then `POST /billing/portal` opens the Portal home, and
> the account page sends every change there.
>
> **Built (2026-12-19).** Backend #119 added both routes; the account page uses them since
> frontend #433 (see the as-built note under §4).

### 3. Backend: complimentary

- `UserRecord` gains `complimentary: { plan, grantedBy, grantedAt, note }` (absent = not comp).
  `plan` remains the field in force; while `complimentary` is set, `plan == complimentary.plan`.
- `sync` **never changes `plan` while `complimentary` is set**; it still records `billing`.
- Operator endpoints (`customerservice` role), all audited by `grantedBy`/`grantedAt`:
  - **Create and comp in one step** (the usual case): `PUT /customer {email, complimentary: {plan,
    note}}` extends today's upsert, which already creates the record by e-mail when missing. The
    person sees the complimentary plan at their first sign-in, whichever sign-in method they use
    (records are keyed by verified e-mail).
  - Comp routes are keyed by **e-mail**, like `PUT /customer`, because an account created for
    comp has no `sub` until the person first signs in (designer's call).
  - `PUT /customer/complimentary {email, plan, note}` — grant on an existing account, or change the
    comp plan (Home ↔ Pro). If a Stripe subscription
    can still charge, it is **cancelled immediately and the unused part refunded to the card**
    (option A, user 2026-12-17). The response states the refunded amount. A preview call
    (`?dryRun=true` or a `GET`) returns the refund amount first so the admin can show it.
  - `DELETE /customer/complimentary?email=&at=&to=` — schedules the end (or a lowering, Pro →
    Home) at `at` (default 30 days ahead), see "Ending or lowering a comp is announced" below.
    At `at` the plan becomes `to` via `applyPlan`, so the normal `PlanChanged` grace applies.
    Raising Home → Pro takes effect at once. The user can subscribe again once it has ended.
- Old plan paths on a comped account: `PUT /customer {plan}` without `complimentary` and operator
  `PATCH /profile {plan}` are refused with 409 `complimentary`, so `plan == complimentary.plan`
  always holds (designer's call). Checkout is refused the same way.
- Granting comp on a subscription already set to cancel at period end still cancels it at once
  and refunds the unused part (designer's call: the user should never pay for a comped period).
- **Welcome mail is the operator's choice** (user, 2026-12-17): create-and-comp and grant take
  `notify: boolean`. When set, a welcome mail goes out at once: the complimentary plan, a link to
  the app, and how to sign in with that e-mail address (and the refund amount, if a subscription
  was cancelled). When not set, nothing is sent; the person sees the plan at sign-in.
- **Ending or lowering a comp is announced** (user, 2026-12-17): the operator picks
  an end date, default 30 days ahead. `complimentary.endsAt` + `endsTo` (Free or Home) make the
  account `changing` ("Pro, complimentary until {date}, then Free") with the ADR 0025 notice,
  mails and project pre-choice. The plan changes at `endsAt` by a scheduled job.
- **Migration** (user, 2026-12-17): accounts whose paid plan was set by operator curl
  and that have no Stripe subscription become complimentary with note "migrated", no mail.
- Mails (formal *Sie*, like the grace mails): the welcome mail above, and the ADR 0025 change
  mails for a scheduled comp end.
- `GET /customer` and the admin's account view include `account.state` and the Stripe
  subscription status.

> **As built (2026-12-18, backend #116, #117).**
>
> - The record's grant is `complimentary {plan, grantedBy, grantedAt, note, endsAt?, endsTo?}`.
>   `grantedBy` is `migration` and `note` is `migrated` for converted records.
> - The preview is `?dryRun=true` on `PUT /customer/complimentary`; there is no `GET`.
> - `PUT /customer/complimentary` on a complimentary account: a higher plan is raised at once;
>   the same plan withdraws a scheduled end and replaces the note; a lower plan is refused with
>   409 `lower-by-ending`, because lowering is scheduled with `DELETE`. It is 404 for an unknown
>   address; only `PUT /customer` creates an account.
> - The refund is the amount paid on the last paid invoice times the unused fraction of its
>   service period, rounded down, refunded to the card that paid it. Open invoices are voided,
>   the subscription is cancelled at once without proration, and open Checkout sessions are
>   expired. The grant is written first; if Stripe fails the answer is 503, the grant stands,
>   and a repeat finishes without refunding twice.
> - A grant clears a running free extension.
> - `DELETE /customer/complimentary` takes `email`, `at` (a UTC day after today, default today +
>   30 days), `to` (`free` or `home`, below the granted plan, default `free`) and an optional
>   `note`. An hourly job applies the end within an hour of 00:00Z on that day. `to: home` keeps
>   the account complimentary on Home. The account is not complimentary: 409 `not-complimentary`.
> - The welcome mail is sent after the grant when `notify` is true, in the person's language, or
>   in German and English when it is not known. A mail that cannot be sent does not fail the
>   request.
> - The migration's marker document is `migration:complimentary`. It holds `state: pending` with
>   the addresses still undecided, then `state: done` and `completedAt`.
> - `GET /customer` entries carry `complimentary`, but not `account.state` or the Stripe status.
>   The e-mail search and filters of section 5 are not in the contract yet.

### 3a. Backend: free extension

- Operator endpoint `PUT /customer/extension {email, until, note}` (`customerservice` role):
  sets the subscription's free period to end at `until` in Stripe (`trial_end = until`,
  `proration_behavior = none`), so no invoice is raised until then. `until` must be later than
  the current period end. Re-applying with a later date extends further; with an earlier date
  (still in the future) shortens it.
- A subscription scheduled to cancel keeps ending, now at `until` (its cancel date moves with it).
  A scheduled downgrade moves to `until` too.
- Recorded on the record: `extension: { until, grantedBy, grantedAt, note }`, cleared once
  `until` has passed. `sync` must treat Stripe's `trialing` from an extension like `active`
  (it already grants the plan).
- Refused (409) on `free` and `complimentary` accounts: there is nothing to extend.
- Mail (formal *Sie*): "Your subscription is free until {date}" with what happens then.

> **As built (2026-12-18, backend #120).** `until` is a date (a UTC day). It must be in the future
> and later than `paidThrough`: the end of the period paid for, recorded on the first extension.
> A re-apply is compared against `paidThrough`, not against the previous `until`. The record is
> `extension {until, paidThrough, grantedBy, grantedAt, note}`. A sync clears it once `until`
> has passed. The refusals are 409 `complimentary`, and 409 `not-extendable` when Stripe lists no
> `active` or `trialing` subscription; a `free` account falls under the second. The owner is
> mailed after each apply.

### 4. Frontend: account page

Rework `account-billing.ts` around `account.state`:
- Header line per state, as in the table and sketches above. Amounts formatted with `Intl.NumberFormat`
  in the user's locale.
- Actions per state:
  - `free`: "Upgrade to {plan}" per plan on sale → Checkout (today).
  - `renewing`: "Upgrade to {higher}" (loud), "Change to {lower paid plan}" and "Cancel
    subscription" (quiet; cancelling *is* the change to Free, so there is no separate "Change to
    Free") → `POST /billing/change`; "Payment method and invoices" → Portal home.
  - `changing`: the change line, its consequences (today's #397 callout content), "Keep {plan}"
    → `POST /billing/undo`. **No upgrade button while a change is scheduled** (designer's call):
    Stripe's update flow can't run on a scheduled subscription, and dropping the schedule before
    the user confirms would silently lose their downgrade if they abandon the page. After "Keep",
    the account is `renewing` and the upgrade buttons are back.
  - `complimentary`: "Complimentary — no payments"; no billing actions.
  - With `freeUntil`: "Free until {date}" in the header; the next payment line names that date.
    Upgrading during a free extension is offered as usual (Stripe ends the free period at the
    change; the confirm screen shows the charge).
- Returning from a Portal flow shows a note like the Checkout return note; the state updates when
  the webhook lands (refresh `/profile` on return, then poll briefly as Checkout does).
- The plan comparison's price row reads "Complimentary" for a comped account instead of
  "Subscription".
- Header Upgrade button hidden for `complimentary`.

> **As built (2026-12-18, PR #449, frontend #432).** The Plan card leads with `account.state`:
> the headline, the next payment and, while a change is scheduled, its day and consequences. A
> complimentary account gets no payment actions and no upgrade offers. The per-change buttons and
> "Keep {plan}" wait for backend #119; until then the card keeps "Manage billing", which opens
> the Portal home. Without `account` (a backend older than #118) the card is as before.

> **As built (2026-12-19, frontend #433, backend #119).** The Plan card's buttons come from one
> pure function, `planActions` (`frontend/src/ui/plan-actions.ts`), per state: `free` Checkout
> per plan on sale; `renewing` "Upgrade to {higher}", "Change to {lower paid}", "Cancel
> subscription" and "Payment method and invoices"; `changing` "Keep {plan}" and "Payment method
> and invoices"; complimentary (and `comp-end`) nothing. Two builder's calls: a renewing or
> changing account with `past_due` leads with "Payment method and invoices" and is offered no
> upgrade (charging more at once to the card that just failed is no way out); and change
> buttons need a subscription that grants the plan, so a paid plan with no subscription behind
> it gets none. The Portal flow returns with `change=success|cancel`: success shows a "being
> applied" note and rereads the profile on the Checkout schedule (all three reads, since no one
> field tells the new state from the old); cancel says quietly "Your plan was not changed."
> Keep calls `POST /billing/undo` and rereads the profile in place. The query keys are read in
> one place (`billingReturnOf` in `billing.ts`), the only client dependence on the Portal flows,
> which are not yet verified in Stripe's sandbox.

### 5. Admin: accounts

- **New complimentary account** (the main entry point): e-mail, plan (Home or Pro), required
  note, **"Send welcome mail"** checkbox → creates the account and comps it. If the e-mail already has an account, the form says
  so and continues as a grant on that account.
- Search accounts by e-mail; an account view shows plan, `account.state`, Stripe subscription
  status, period end, next payment and complimentary details.
- **Grant complimentary** on an existing account: plan picker + required note; if a subscription can charge, the dialog
  shows "Cancels the subscription now and refunds €X.XX" before confirming.
- **Change complimentary plan** (raising: at once; lowering: on a date) and **End
  complimentary** on a date (default 30 days ahead; the confirm states the projects consequence
  and that the user is notified per ADR 0025). A scheduled end can be withdrawn.
- **Extend free of charge** (Stripe-paid accounts): a date picker (later than the current
  period end) and a required note; the confirm states "No charge until {date}; then {renews at
  €X | ends}". Shows an active extension and allows changing its date.
- `GET /customer` gains an e-mail search and a `complimentary` / `extended` filter (it is only
  paged in plan order today).
- A list filter: complimentary accounts; accounts with a free extension.

> **Note (2026-12-18).** The admin app lives in `matter-manager-admin`; its state is not recorded
> here. The backend contract has the grant, end and extension routes it needs. It does not yet
> have the `GET /customer` search, the filters or `account.state` per entry.

### 6. Docs

ADR 0026 "Account states and complimentary plans": the four states, the backend-computed state,
Portal deep links (approach A), comp durability over sync, refund on grant. Update
`DATA-MODEL.md` (`complimentary`, `account`) and the backend `openapi.yaml`.

## Order and dependencies

1. Backend #97 / admin #3 (plan rename) and backend #98 / #110 (pending change) — existing.
2. Backend: complimentary model + sync guard + operator endpoints (+ mails).
3. Backend: `account` on `/profile` with next payment; change and undo endpoints; Portal config.
4. Admin: accounts view, grant / change / end complimentary.
5. Frontend: account page by state (after 3); complimentary display (after 2).
6. Docs: ADR 0026, data model.

## Verification

- Backend: create-and-comp for an e-mail with no record, then first sign-in (by each method)
  lands on the complimentary plan.
- Backend unit and integration tests: state derivation for all four states and payment problems;
  sync leaves a complimentary plan untouched; grant with an active subscription cancels and
  refunds; end comp fires the grace; change/undo endpoints build the right Portal flow and
  Stripe calls (Stripe mocked as today).
- Stripe sandbox end to end with a test clock: Home → Pro mid-period (prorated invoice paid at
  once, next payment shows Pro price); Pro → Home (scheduled, shown as `changing`, undo works,
  applies at period end); cancel and undo; grant comp to a paying Home user (refund issued, no
  further invoices); end comp.
- Sandbox: extend a renewing Home subscription from its period end to a later date (no invoice
  at the old date, invoice at the new one); extend a cancelled one (ends at the new date).
- Frontend browser tests per state (fixture profiles), the return-from-Portal note, locale
  formatting of amounts.
- Admin browser tests for new complimentary account, grant on existing (with refund preview),
  change, end.

## Left to the builder

- Whether an upgrade during a free extension should keep the free period for the new plan instead
  (default: Stripe's behaviour, which ends it and charges prorated from the change).
- Exact Stripe API calls for refund on grant (e.g. refund against the latest paid invoice's charge
  for the prorated unused amount vs crediting the balance and refunding it).
- Whether `nextPayment` refresh needs extra webhook events or can piggyback on `sync`.
- Wording and German translations, within the tone of existing billing copy.
- Admin layout, within the Web Awesome conventions.




