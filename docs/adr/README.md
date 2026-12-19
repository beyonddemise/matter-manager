# Architecture Decision Records

Short documents recording decisions that were expensive to make and would be expensive to
reverse, in the [Nygard format](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions).

An ADR captures **why**, at a moment when the alternatives were still live. Code shows what
was decided; it never shows what was rejected, or what would have to change for the
decision to be wrong. That is the part people need eighteen months later.

| # | Decision | Status |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](0002-offline-first-pouchdb-couchdb.md) | Offline-first with PouchDB and CouchDB | Accepted |
| [0003](0003-database-per-project.md) | One CouchDB database per project | Accepted (verified); discovery amended by 0012 |
| [0004](0004-typescript-backend-openapi-contract.md) | TypeScript backend behind an OpenAPI contract | Accepted; amended by 0015, reasoning superseded by 0017 |
| [0005](0005-plaintext-payload-storage.md) | Store Matter payloads unencrypted | Accepted; amended by 0019 and 0022 |
| [0006](0006-materialised-path-rooms.md) | Rooms as materialised paths | Accepted; storage superseded by 0021 |
| [0007](0007-client-side-pdf.md) | Generate PDFs in the browser | Accepted (QR passage superseded by 0018) |
| [0008](0008-lit-and-web-awesome.md) | Lit and Web Awesome, no SPA framework | Accepted (QR passage superseded by 0018) |
| [0009](0009-entitlement-seam-billing-deferred.md) | Entitlement seam now, billing later | Accepted |
| [0010](0010-embedded-remarks-conflict-merge.md) | Embedded remarks with deterministic merge | Accepted; room merge removed by 0021 |
| [0011](0011-user-owned-org-ready-tenancy.md) | User-owned projects, org-ready schema | Accepted |
| [0012](0012-central-project-registry.md) | Central project registry + local cache | Accepted (amends 0003) |
| [0013](0013-minimal-runtime-dependencies.md) | Minimal runtime dependencies | Accepted (QR passage superseded by 0018) |
| [0014](0014-cloudflare-pages-deployment.md) | Cloudflare Pages by direct upload, caching contract pinned | Accepted |
| [0015](0015-openapi-checked-not-executed.md) | The OpenAPI contract is checked against, not executed from | Accepted (amends 0004) |
| [0016](0016-in-process-rate-limiting.md) | Rate limiting is in-process, which constrains how the API is deployed | Accepted |
| [0017](0017-two-halves-one-contract.md) | Two halves and one contract, not a shared package | Accepted (supersedes 0004's reasoning) |
| [0018](0018-own-qr-encoder.md) | Our own QR encoder, so the code matches the label | Accepted (supersedes the QR passages of 0007, 0008, 0013) |
| [0019](0019-setup-code-to-own-api.md) | A setup code may travel to our own API for the catalogue lookup | Accepted (amends 0005) |
| [0020](0020-project-limits-from-the-published-matrix.md) | Project limits come from the published matrix; accounts keep theirs | Accepted (amends 0009) |
| [0021](0021-room-is-a-device-property.md) | A room is a property of the device | Accepted (supersedes 0006's storage, amends 0010) |
| [0022](0022-field-encryption-with-key-escrow.md) | Setup codes are encrypted per project, with the key escrowed on the server | Accepted (amends 0005) |
| [0023](0023-layouts-inline-svg-drawings-on-demand.md) | Layouts: inline SVG behind a sanitiser, drawings fetched on demand | Proposed (amends 0013, 0021, 0022) |
| [0024](0024-session-first-startup.md) | Session-first startup: the app always knows its user | Accepted (reverses "every view works signed out") |
| [0025](0025-plan-downgrades.md) | Plan downgrades: at the period end, chosen in advance, nothing lost | Accepted (amends 0009, 0020) |
| [0026](0026-account-states-and-complimentary-plans.md) | Account states and complimentary plans | Accepted (amends 0025) |
| [0027](0027-label-printers-through-the-print-dialog.md) | Label printers through the print dialog, one label per page | Proposed |

## Writing one

Copy the shape of 0001. Keep it to a page. Record what was actually true when you decided,
including the option you nearly took and why you did not. If a decision is later reversed,
do not edit the old record — supersede it, so the reasoning trail stays intact.
