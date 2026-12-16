# Plan downgrades: Home → Free, Pro → Home or Free

Status: planned 2026-12-16. Issues: listed at the end. Spans this repo and `matter-manager-backend`.

Update 2026-12-17: #398 shipped (PR #410). A Free owner can now download a server-only project
read-only, export it (downloaded first), and keep one on this device. "What happens today" below
records the state before that work, as the reason for it; ADR 0025 describes the decision as
built.

## Goal

A downgrade never costs anyone a pairing code they didn't choose to give up (product principle 1). It is announced before it happens, takes effect when the paid period ends, and offers a way to keep what matters.

## What happens today (facts, as of 2026-12-16)

**Triggers.** Every plan change goes through `ProfileService.applyPlan` / `applyCustomerPlan`, which fires `PlanChanged`. `GraceLifecycle.onPlanChanged` handles it in the same request. The changes come from:
- the Stripe webhook (`BillingService.sync`: `active`, `trialing` and `past_due` keep the plan; everything else becomes Free);
- `PUT /customer`;
- `PATCH /profile`.

**Timing.**
- A cancellation stays `active` until Stripe ends it, so the plan holds to the end of the period.
- A **switch** (Pro → Home) in the Customer Portal applies **at once**.
- `cancelAtPeriodEnd` is stored and shown ("Your subscription ends on …"), but nothing prepares for it.

**Grace.**
- Over the limit, the least recently changed projects are locked read-only for 30 days, then archived (`autoArchived`), then deleted 90 days after that (`ArchiveReaper`). That's about 120 days in total.
- The owner can choose which projects stay writable (`PATCH /projects/{id} {readOnly}`), but only *after* the change.
- Mail: a digest when a grace starts, and a reminder 7 days before deletion. No mail is sent at the downgrade itself or at archiving.

**Home → Free.**
- `writableLimit` is **0** for a plan that doesn't sync, so *every* server project is locked, then archived, then deleted.
- A Free owner **cannot download** a project that exists only on the server (`projects-model.ts`: download is refused with `'plan'`).
- **Export** needs a local copy.
- So on a new device the owner's codes are unreachable, and they're deleted ~120 days later. **This is the case to fix first.**

**Pro → Home.**
- The grace lifecycle handles the limit.
- The client name stays on the server; only the Pro table shows it.
- Transfers aren't plan-gated in the backend, and there's no transfer UI yet.
- Accepting a transfer drops the grace state; the recipient's limit is checked on accept.

**Sharing.**
- No member limit is enforced anywhere ("Sharing: 5 people" in the matrix is display copy).
- On a locked project, invited writers can read but not write.
- `docs/SECURITY-MODEL.md` says invited writers are unaffected, which is wrong for the grace lock.

**Display.** The Free callout can say "Projects your plan allows: 1" while every server project is locked, because the backend allows 0 writable on Free.

## Decisions (2026-12-16)

| Question | Decision |
|---|---|
| When a downgrade applies | **At the end of the paid period**, for cancellations and switches alike. The Stripe Customer Portal is configured to schedule downgrades at period end. |
| Home → Free | **The owner keeps one project on this device**: an editable local copy becomes their Free project. The others stay read-only on the server until deleted, and each can be downloaded read-only or exported to a file at any time. |
| Transfers after leaving Pro | **New offers need Pro** (enforced in the backend). Offers made before the downgrade stay acceptable, so an installer can still hand houses over. |

## Design

### 1. Know the change in advance (backend)
- `BillingService.sync` records a **pending change** from Stripe: `cancel_at_period_end` means Free at `current_period_end`; a scheduled switch (subscription schedule's next phase) means its plan at the phase start.
- `GET /profile` reports it as `billing.pendingChange {plan, at}`.
- It's cleared when it's undone in the portal or when it takes effect.
- No change to *when* the plan changes: that is still the webhook at the period end.

### 2. Prepare before the date (both)
- From the moment a change is pending, the app shows **"On {date} your plan changes to {plan}"** on the account page and the projects page, stating what happens: how many projects the new plan allows, how many the owner has, and which become read-only.
- The owner can **pre-choose which projects stay writable**. The backend stores the choice on the pointer (`keepOnDowngrade`), and `GraceLifecycle.planChanged` takes chosen projects first, then the most recently changed.
- Mail: **"Your plan changes on {date}: what happens"** when the change is scheduled and again 7 days before. Plus a mail when projects are **archived** (missing today). All in formal German *Sie*.

### 3. Home → Free: keep one on this device (frontend, plus a backend check)
- **Keep on this device** is a project action for a Free (or soon-to-be-Free) owner. It downloads the project and detaches it into an editable **local** project (the orphan-detach path of #290), which becomes the Free project. The server copy follows the grace lifecycle as before, and members keep reading it until it's archived. The confirmation names that consequence.
- Downloading a read-only copy is allowed for every owned project on Free (today refused with `'plan'`). The copy is marked read-only locally, since pushes would be refused anyway.
- **Export to file** works for server-only rows (download first, behind the scenes).
- If the owner already has a local project, keeping another puts them over the Free limit. That's allowed: everything stays usable and only *creating* is refused (existing over-limit behaviour), and the dialog says so.
- The Free callout states the real numbers: server projects are read-only on Free, and the local project count is what the limit applies to.

### 4. Pro → Home or Free (both)
- The limit and grace work as above, with the pre-choice from section 2.
- **Client names are kept**, shown read-only in the project's details on Home, and editable again on Pro. The Home slot layout (see the session-first spec) shows Read-only and Archived tags the way the Pro table does.
- **Transfers:** `TransferService.offer` requires Pro (an `Entitlements` seam per ADR 0009). Pending offers survive and can be accepted; the recipient's limit applies as today.

### 5. Member limit for new invites (backend; lower priority)
- Add a numeric `memberLimit` key to the plan matrix (like `projectLimit`, ADR 0020).
- **New invites** beyond it are refused. **Existing members are never removed** by a downgrade.

### 6. Docs
- A new ADR for downgrades: period-end timing, pre-choice, keep-on-device, and transfer gating.
- Fix the outdated grace paragraph in ADR 0020 and the invited-writers statement in `docs/SECURITY-MODEL.md`.

## Verification
- Backend: unit and integration tests for pending-change parsing (cancel, scheduled switch, undo), the pre-choice order in `planChanged`, the transfer gate (new offers refused, pending accepted) and the archive mail.
- Frontend: browser tests for the pending-change notice, the pre-choice, Keep on this device (editable local copy, server copy untouched), read-only download and export on Free, and client names kept read-only.
- End to end in the Stripe sandbox: Home → Free with a cancellation at period end (use a test clock to advance to the period end), then check the projects and the mails.

## Issues

Priority order: the data-loss fix first.

- [x] beyonddemise/matter-manager#398 Home → Free: Keep on this device, read-only download and export (**first: data loss**)
- [ ] beyonddemise/matter-manager-backend#98 Pending plan change from Stripe, on `/profile` (with the Portal set to schedule downgrades at period end)
- [ ] beyonddemise/matter-manager-backend#99 Pre-choice `keepOnDowngrade`; mails for a scheduled change and for archiving
- [ ] beyonddemise/matter-manager#397 "Plan change ahead" notice and choose-which-stay-writable (needs backend #98, #99)
- [ ] beyonddemise/matter-manager-backend#100 New transfer offers require Pro; pending offers stay acceptable
- [ ] beyonddemise/matter-manager#399 Pro → Home: client names read-only; grace tags in the Home layout
- [ ] beyonddemise/matter-manager#396 ADR for downgrades; fix the ADR 0020 and SECURITY-MODEL text
- [ ] beyonddemise/matter-manager-backend#101 Member limit for new invites (lower priority)
