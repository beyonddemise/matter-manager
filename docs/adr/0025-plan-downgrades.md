# 25. Plan downgrades: at the period end, chosen in advance, nothing lost

Date: 2026-12-16

## Status

Accepted (amends 0009 and 0020)

## Context

Every plan change goes through `ProfileService.applyPlan`, which fires `PlanChanged`, and
`GraceLifecycle` handles it in the same request. Projects over the new limit become read-only
for 30 days, are then archived, and are deleted 90 days after that. The owner could choose which
projects stay writable, but only after the change had happened. Nothing announced the change
before it took effect, and no mail was sent when it did.

Three cases did not hold up against product principle 1 ("the code must never be lost"):

- **Home → Free.** A plan that does not sync allows 0 writable server projects, so every server
  project was locked, archived and deleted. A Free owner could not download a project that
  existed only on the server, and export needs a local copy. On a new device the codes were
  unreachable, and about 120 days later they were gone.
- **A switch in the Stripe Customer Portal applied at once**, mid-period, while a cancellation
  held until the period end.
- **Transfers were not plan-gated**, though transferring is a Pro feature (`PLAN_FEATURES`).

The full facts and the issue list are in `docs/superpowers/specs/2026-12-16-plan-downgrades-design.md`.

## Decision

1. **A downgrade takes effect at the end of the paid period**, for cancellations and switches
   alike. The Customer Portal is configured to schedule downgrades at the period end. The webhook
   at the period end still changes the plan; nothing else does.
2. **It is known in advance.** `BillingService.sync` records the pending change from Stripe
   (`cancel_at_period_end`, or the next phase of a subscription schedule), and `GET /profile`
   reports it as `billing.pendingChange {plan, at}`. That field is planned, not yet contracted:
   it comes with backend PR #108, and `openapi.yaml` mirrors the backend's contract once that
   merges. The app announces it on the account and projects pages with the numbers. Mails
   (en/de, backend PR #111) go out when the change is scheduled, 7 days before it takes effect,
   and when the grace archives projects.
3. **The owner chooses in advance which projects stay writable** (`keepOnDowngrade` on the
   project pointer; planned like `pendingChange`, with backend PR #111). `GraceLifecycle` takes
   the chosen projects first, then the most recently changed ones; a chosen read-only project
   wins a slot over an unchosen writable one. The grace swap writes the same choice
   (`readOnly: false` sets it, `readOnly: true` clears it), so the later intent wins, and the two
   are never sent in one request.
4. **Home → Free means "keep one project on this device".**
   - The owner keeps one server project: it is downloaded and detached into an editable local
     project (the #290 detach). The server project is untouched and goes through the grace
     lifecycle; its members keep reading it until the server deletes it.
   - Every owned server project can be downloaded read-only until the server deletes it, archived
     ones included (#421). Exporting it to a file needs its codes, so it is offered only while
     this device can read them: nothing exports a locked project (ADR 0022). A locked project's
     codes stay on the server, and escrow recovery restores them once the backend with
     `POST /escrow` is deployed.
   - On a plan that does not sync, the project limit counts only this device's projects. Keeping
     past the limit is allowed: everything stays usable, and only creating is refused.
   - Keeping is refused, with nothing changed, if this device cannot read the project's codes:
     the detached copy has no server side left to recover its key from (ADR 0022).
5. **New transfer offers need Pro**, through an `Entitlements` seam (ADR 0009). Offers made
   before the downgrade can still be accepted, so an installer can still hand houses over. The
   recipient's limit applies as before.
6. **New invites are limited** by a `memberLimit` key in the plan matrix (ADR 0020).
   A downgrade never removes an existing member.

## Consequences

- Nobody loses a code to a downgrade they did not see coming: the date and the effects are shown
  beforehand, and every server project can be downloaded until the server deletes it, and kept
  or exported while this device can read its codes (a locked one recovers them through escrow,
  ADR 0022).
- The client name is kept after leaving Pro. It is read-only below Pro and editable again on Pro.
- A kept project is a new local project. Upgrading later does not merge it back into the server
  project it came from. If both still exist, the owner sees two projects.
- A project the grace has already archived, with no copy on a device, can still be downloaded,
  exported or, on Free, kept until the server deletes it at `deleteAfter`. Its row says that
  day (#421). The server keeps an archived database readable to its participants and still
  recovers its key, so this is the owner's last way to the codes. The download is a single pull,
  never live replication, because the server refuses every write to it.
- We considered applying a switch at once and prorating, as Stripe does by default. We rejected
  it: the owner would lose writable projects mid-period, with no warning, for a plan they had
  already paid for.
- We considered letting a Free owner keep every server project read-only on the server for as
  long as they liked. We rejected it: server storage for accounts that pay nothing, with no end
  date, is the cost the plans exist to cover. One project on the device, plus a file export of
  the rest, keeps every code without that cost.
