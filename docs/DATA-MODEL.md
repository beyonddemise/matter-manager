# Data model

Four stores. Three live in CouchDB; one lives only in the browser.

```mermaid
flowchart TB
  subgraph SERVER["CouchDB — server side"]
    U[("matter_manager<br/><i>user records</i><br/>admin access only")]
    R[("projects<br/><i>registry</i><br/>admin access only")]
    P[("project_uuid × N<br/><i>the shared unit</i><br/>per-project _security")]
  end
  subgraph CLIENT["Browser — PouchDB"]
    L[("mm-local<br/><i>cache, never replicated</i>")]
    PR[("project_uuid replicas")]
  end
  API["Fastify API"]
  API -->|GET /profile| U
  API -->|GET /projects| R
  API -->|writes result into| L
  P <-->|replication| PR
  classDef srv fill:#eef,stroke:#557
  classDef cli fill:#efe,stroke:#575
  class U,R,P srv
  class L,PR cli
```

**Only `project_<uuid>` is ever replicated to a browser.** The other two CouchDB databases
are reachable through the API alone, and the fourth exists only on the client. That split is
the whole authorisation design — see [ADR 0003](adr/0003-database-per-project.md) and
[ADR 0012](adr/0012-central-project-registry.md).

---

## `matter_manager` — user records, not an authentication store

One record per person, keyed by verified address (`user:<base64url of the lower-cased address>`)
and **created on demand**: by accepting an invitation, `PATCH /profile`, `PUT /waitlist`, or an
operator's `PUT /customer`. A plain sign-in creates none; such a user is `free` and their profile
is built from their token. Admin access only; never replicated. This replaces the earlier use of
CouchDB's built-in `_users`.

**It is not what authenticates anyone.** Under JWT authentication CouchDB does not consult any
user database: the token's `sub` claim becomes `userCtx.name` and roles come from
`_couchdb.roles`, which the API fills with the record's plan at each mint. The browser cannot
read this database, so profiles are served by `GET /profile` and cached client-side.

```jsonc
{
  "_id": "user:c29tZW9uZUBleGFtcGxlLmNvbQ",
  "type": "user",
  "sub": "auth0|abc123",        // absent until the owner first signs in, if an operator created it
  "email": "someone@example.com",
  "displayName": "Stephan",
  "locale": "auto",             // "auto" | "en" | "de"
  "plan": "free",               // "free" | "home" | "pro"; absent means free (ADR 0009)
  "planRequested": "pro",       // waitlist (#224): "home" | "pro"; a request, not a plan
  "requestedAt": "2026-10-09T08:00:00.000Z", // set and cleared together with planRequested
  "roles": [],                  // set by hand in Fauxton; only "customerservice" is read
  "refreshTokens": [{ "hash": "<sha256(jti)>", "exp": 1790000000, "createdAt": 1787400000 }],
  "deviceKeys": [{                 // one per registered browser (ADR 0022); absent means none
    "kid": "<SHA-256 of the SPKI, 64 lowercase hex>",
    "publicKey": "<base64 SPKI, RSA ≥ 3072 bits>",
    "label": "Laptop",              // optional; the browser sends none today
    "createdAt": "2026-10-28T08:00:00Z",
    "lastUsedAt": "2026-10-28T09:00:00Z"   // absent until a re-registration or escrow use
  }],
  "complimentary": {                // #116, #117; absent means not complimentary
    "plan": "pro",                  // "home" | "pro"; while set, the record's plan is this one
    "grantedBy": "operator@example.com", // or "migration" for a converted record
    "grantedAt": "2026-12-18T08:00:00Z",
    "note": "Partner installer",    // "migrated" for a converted record
    "endsAt": "2027-04-30T00:00:00Z", // a scheduled end or lowering; absent while none is
    "endsTo": "free",               // "free" | "home"; present exactly when endsAt is
    "announcedAt": 1797000000,      // epoch seconds the end was mailed (#99); internal
    "remindedAt": 1797600000        // epoch seconds of the reminder in the week before; internal
  }
}
```

The fields above are shown together for brevity; a real record is consistent. With
`complimentary` set, `plan` equals `complimentary.plan` (here `"pro"`), and a grant removes any
`extension`. A paying subscriber's free extension looks like this instead:

```jsonc
{
  "plan": "home",
  "billing": { /* a Stripe subscription that can charge */ },
  "extension": {                    // free extension (#120); absent means none is running
    "until": "2027-04-30",          // the UTC day Stripe charges again
    "paidThrough": "2026-12-31T00:00:00Z", // the paid period's end at the first extension
    "grantedBy": "operator@example.com",   // who last applied it
    "grantedAt": "2026-12-18T08:00:00Z",
    "note": "Goodwill after an outage"
  }
}
```

Writes name their fields, so no request body can set `roles`, `plan` (other than through the
operator-gated routes), `sub`, `email` or `refreshTokens`. (The waitlist routes write only
`planRequested` and `requestedAt`, which are a request and never an entitlement.)
A `by_sub` view resolves a record by subject and skips records without one. A
`by_plan_requested` view lists waiting records by `[planRequested, requestedAt]`, valued by
address, for operators (the query is in `backend/README.md`); the API never reads it. See
[SECURITY-MODEL.md](SECURITY-MODEL.md), *User records and tokens*.

**`deviceKeys`** are the public halves of this person's browser device keys, written only by
`PUT /profile/devicekeys`. The body carries the public key and no kid: the server parses the
SPKI, refuses an RSA key under 3072 bits, and derives the kid itself, so no one can register
under another person's kid. Registering a key already present refreshes `lastUsedAt`, and never
moves it backward. The list is capped at 10, evicting the least recently used, as
`refreshTokens` is. `POST /escrow` wraps a project key only for a kid on the **caller's own**
record. Removing a member is to delete the `key:<kid>` documents of the kids listed here
(matter-manager-backend#40, not yet shipped). That is best effort: a kid already evicted from
the list can no longer be matched to its wraps, which then stay behind. They open only for a
device that already held the key.

**`complimentary`** is a paid plan an operator granted free of charge (#116). While it is set,
`plan` equals `complimentary.plan`: `BillingService.sync` still records `billing` but never
changes `plan`, and `PUT /customer {plan}`, an operator's `PATCH /profile {plan}` and
`POST /billing/checkout` answer 409 `complimentary`. It changes only through the operator's
complimentary routes (#117): `PUT /customer` with `complimentary`, `PUT /customer/complimentary`
and `DELETE /customer/complimentary`, which sets `endsAt` and `endsTo`. An hourly job applies a
due end: `endsTo: free` removes the grant, `endsTo: home` keeps it on Home. A grant reads as
absent unless its `plan` is readable; other fields of the wrong type read as absent.
`announcedAt` and `remindedAt` mark the mails about a scheduled end, and go with it.

**`extension`** is the operator's record of a free extension (#120). Stripe holds the extension
itself, as a trial ending at 00:00Z on `until`. A re-applied `until` must be later than
`paidThrough`. A sync removes the field once `until` has passed, and a complimentary grant
removes it too.

**`billing`** is the Stripe linkage, written only by the billing service from Stripe's answers.
Since #118 it also caches `nextPayment {amount, currency, at}` from Stripe's invoice preview at
the last sync, so `GET /profile` never calls Stripe. `nextPayment` is absent when the account will
not pay again (free, cancelling, complimentary); `billing` itself stays while a subscription
exists, a cancelling one included.

A record merge moves `plan`, `billing`, `complimentary` and `extension` together, from one side.

### `account` on `GET /profile` — derived, never stored

The account state (#118, [ADR 0026](adr/0026-account-states-and-complimentary-plans.md)) is
computed from the record's `plan`, `complimentary`, `billing` and `extension` on every read. It
is not a field of the record. Clients read it and never infer it.

```jsonc
"account": {
  "state": "changing",              // "free" | "renewing" | "changing" | "complimentary"
  "plan": "pro",                    // the plan in effect now; equal to the profile's plan
  "nextPayment": { "amount": 900, "currency": "eur", "at": "2027-01-14T00:00:00Z" },
                                    // renewing, and changing to a paid plan; minor units, incl. tax
  "change": { "plan": "home", "at": "2027-01-14T00:00:00Z", "kind": "downgrade" },
                                    // changing only; kind: "cancel" | "downgrade" | "comp-end"
  "periodEnd": "2027-01-14T00:00:00Z", // renewing and changing accounts Stripe bills
  "freeUntil": "2027-04-30",        // while a free extension runs; nextPayment.at falls on it
  "complimentary": { "endsAt": "2027-04-30", "endsTo": "free" }
                                    // only with change.kind "comp-end"
}
```

Only `state` and `plan` are always present; every other field is absent when it does not apply.
Moments Stripe sets are date-times. Days an operator picks (`freeUntil`,
`complimentary.endsAt`) are dates, meaning that UTC day. `GET /customer` lists the grant
(`complimentary`), not `account`.

### `migration:complimentary` — the one-shot migration's marker

Also in `matter_manager`. When #116 was deployed, every paid plan set by hand that no Stripe
subscription can charge became complimentary (`grantedBy: "migration"`, `note: "migrated"`, no
mail). A subscription can charge in any status but `canceled` and `incomplete_expired`.

```jsonc
{
  "_id": "migration:complimentary",
  "type": "migration",
  "state": "done",                  // "pending" while some addresses are undecided
  "remaining": [{ "email": "someone@example.com", "plan": "home" }],
                                    // only while pending: the records still to decide
  "completedAt": "2026-12-18T08:00:00Z" // only once done
}
```

Once it is `done`, no later start looks at any record again.

### `escrow:keys` — the escrow key pair

Also in `matter_manager`, one per deployment, written by the API at its first start with an
`ESCROW_KEK` ([ADR 0022](adr/0022-field-encryption-with-key-escrow.md)):

```jsonc
{
  "_id": "escrow:keys",
  "type": "escrowKey",
  "kid": "<SHA-256 of the SPKI, 64 lowercase hex>",
  "alg": "RSA-OAEP-256",
  "publicKey": "<base64 SPKI, RSA-3072>",
  "privateKeyWrapped": { "iv": "<base64, 12 bytes>", "ct": "<base64: PKCS#8, AES-256-GCM under the KEK, AAD \"escrow:keys\">" },
  "createdAt": "2026-10-28T08:00:00Z"
}
```

Every later start reads it and unwraps the private key into memory. **A KEK that cannot unwrap it
stops the start**; the API never generates a replacement, because a new pair would orphan every
`key:escrow` wrap in every project. `GET /escrowkey` (public) answers `{kid, alg, publicKey}`
from it. The KEK rotation command re-seals `privateKeyWrapped` and changes nothing else. The
runbook is in [SECURITY.md](../SECURITY.md).

---

## `matter_catalog` — the DCL cache

What the CSA's Distributed Compliance Ledger said about each vendor and model, and when.
**Admin access only; never replicated.** Created by the API on the first lookup, with
`_security` written before anything else. A cache, not a source of truth: every document can
be fetched again. Document IDs use **decimal** IDs, as the DCL's own paths do.

Each document keeps the DCL record **raw**, minus `creator`, so a field the app starts using
later needs no re-fetch. `dcl` is present exactly when `status` is `found`.

```jsonc
{ "_id": "vendor:4447", "type": "vendor", "vid": 4447, "status": "found",
  "fetchedAt": "2026-10-05T16:20:00.000Z", "network": "mainnet",
  "dcl": { "vendorID": 4447, "vendorName": "Aqara", "companyLegalName": "Lumi United Technology Co., Ltd.",
           "companyPreferredName": "", "vendorLandingPageURL": "https://www.aqara.com/", "schemaVersion": 0 } }

{ "_id": "model:4447:9999", "type": "model", "vid": 4447, "pid": 9999, "status": "missing",
  "fetchedAt": "2026-10-05T16:20:00.000Z", "network": "mainnet" }
```

A found entry is refreshed after 90 days, a miss after one day, and an old entry is served
with `stale: true` when the DCL cannot be reached. `network` is `mainnet`, `testnet` or
`other`, from `DCL_BASE_URL`. The view `_design/catalog/by_fetched` emits `fetchedAt`, for a
future "refresh all".

**The setup code is never stored here**, or anywhere else on the server. Only the two IDs
decoded from it survive the request.

---

## `projects` — the registry

One document per project, listing who may access it. **Admin access only; never replicated
to a client, and never made a member-readable database.**

That constraint is not a precaution, it is the design. CouchDB has no row-level read
permission, so a `projects` database readable by authenticated users would disclose *every*
project's name, address and participant list to *every* user. Project names here are street
addresses, and `participants` is a map of who has access to whose home.

`dbName` keeps the uuid's hyphens. CouchDB permits them — the backend repository's
`infra/couchdb/verify-access-model.sh` creates `verify-access-model-$$` against a real server —
and an earlier version of this example replaced them with underscores, which disagreed with
ADR 0003 and with the OpenAPI contract. One representation, produced by one function:
`projectDatabaseName()` in `backend/src/projects/names.ts`, which refuses anything that is
not a lower-case v4 uuid.

```jsonc
{
  "_id": "project:8f14e45f-ceea-467a-9c0e-1b2c3d4e5f60",
  "type": "projectPointer",
  "projectId": "8f14e45f-ceea-467a-9c0e-1b2c3d4e5f60",
  "dbName": "project_8f14e45f-ceea-467a-9c0e-1b2c3d4e5f60",
  "projectName": "Musterstraße 12",
  "client": "Familie Muster",       // optional free text, at most 200 characters; absent when none
  "archived": false,                // absent reads as false
  "archivedAt": 1790000000,         // seconds since the epoch; present only while archived
  "participants": [
    // role: owner | manage | write | read
    { "role": "owner", "userid": "auth0|abc123" },
    { "role": "read", "userid": "auth0|def456" }
  ],
  "addedAt": "2026-08-19T08:00:00.000Z"
}
```

`client` is who the project is for, in the owner's words: trimmed, bounded like a name, absent
rather than empty. It is accepted by `POST /projects` and `PATCH /projects/:id`, and a `null` on
PATCH removes it. `archivedAt` is stamped once by the `archived: true` event (a repeat does not
move it), removed by `archived: false`, and is what the 90-day hard delete reads
(`ArchiveReaper`, matter-manager-backend #26). An archived summary carries the date as
`deleteAfter`.
`ProjectSummary` carries `client` when present and `archivedAt` when archived, and always
carries `archived`. Archived projects do not count toward the plan limit.

### Listing a user's projects needs a view

Answering "which projects may this user see?" without an index means scanning every project
document on the server. A view emitting one row per participant is required:

```js
// projects/_design/by_participant, view "by_user"
function (doc) {
  if (doc.type === 'projectPointer' && doc.participants) {
    // The owner is emitted with every row. `ProjectSummary` in the contract requires one, and
    // a row describes a single participant - without this the API would read every pointer
    // again to render a list.
    var ownerId = null
    doc.participants.forEach(function (p) {
      if (p.role === 'owner' && ownerId === null) ownerId = p.userid
    })
    doc.participants.forEach(function (p) {
      emit(p.userid, { projectId: doc.projectId, dbName: doc.dbName,
                       projectName: doc.projectName, role: p.role,
                       ownerId: ownerId })
    })
  }
}
```

`GET /projects` is then `_view/by_user?key="<sub>"`. Verified working against CouchDB 3.5.2.

### One document per project means membership writes contend

All participants live in a single document, so two concurrent membership changes to the same
project conflict. The API is the only writer, so this is handled with `_rev` and a retry on
`409` — not with the merge strategies used for device documents. Volume is low; it simply
must not be forgotten.

---

## `mm-local` — the client's cache

A PouchDB database that exists **only in the browser and is never given a remote
counterpart.** Written solely by the client, from the result of `GET /projects` and
`GET /profile`.

It exists because removing the per-user database removed the client's ability to discover
projects offline. Everything else in the application works without connectivity; this keeps
project discovery in that category.

```jsonc
{
  "_id": "cache:project:8f14e45f-ceea-467a-9c0e-1b2c3d4e5f60",
  "type": "cachedProject",
  "dbName": "project_8f14e45f-ceea-467a-9c0e-1b2c3d4e5f60",
  "projectName": "Musterstraße 12",
  "myRole": "owner",
  "fetchedAt": "2026-08-19T08:00:00.000Z",   // when the server last confirmed this
  "localState": "downloaded",                 // not-downloaded | syncing | downloaded
  "lastSyncedAt": "2026-08-19T09:12:00.000Z"
}
```

**`fetchedAt` and `localState` answer different questions, and both are needed.** The server
list says what you *may* access; `localState` says what you *actually have* on this device.
They diverge constantly — a project granted on your phone is not downloaded on your laptop —
and only the second answers "what can I open on a train", which is what the UI needs. It also
gives an honest indicator: *3 of 5 projects available offline*.

Three properties to preserve:

- **Single writer.** Only this browser writes it, so it has no conflicts and needs no merge
  logic — uniquely among the stores here.
- **It is a cache, not a source of truth.** Nothing reads it to make an authorisation
  decision. It decides only what to *attempt*; CouchDB's `_security` decides what succeeds.
- **It goes stale in the permissive direction.** A project whose access was revoked stays
  listed until the next successful fetch. That is not a new exposure — the local replica
  already holds the data ([SECURITY.md](../SECURITY.md)) — but replication will begin
  returning `403`, and the UI must show *access removed* rather than appearing broken.

**The cached list doubles as the last-known server list.** The projects page is built from what
this device holds plus what the server said. When the server cannot be asked (offline, a failed
request, or the token exchange not yet answered, the `checking` session) the page reads these
`cache:project:*` documents instead and flags the list stale: counts, roles and archived state
are taken from it, so an offline Home account with five server projects still cannot create a sixth,
but every act that needs the server is refused. The list can be up to a session old.

**`cache:escrowkey`** holds the escrow public key as `GET /escrowkey` last answered it,
`{kid, alg, publicKey, fetchedAt}`. It is written at each signed-in start and replaced, never
added to. A project created offline is given its `key:escrow` wrap from this copy; with none
cached, the wrap waits for the promotion, which fetches the key if it must.

Cleared on sign-out, along with the project replicas.

**The device key is not in `mm-local`.** It lives in `mm-keys`, a raw IndexedDB database with a
single record: `{id: "device", kid, publicKeySpki, privateKey}`, where `privateKey` is a
non-extractable `CryptoKey`. PouchDB cannot hold one, because it JSON-encodes documents. It
**survives sign-out**: the key belongs to the browser profile, not to the account. A lost key is
recovered through escrow ([ADR 0022](adr/0022-field-encryption-with-key-escrow.md)) **only for
projects on the server**, and only once the backend with `POST /escrow` (merged) is deployed with
`ESCROW_KEK`: the re-wrap needs the server's copy of the project. **A local-only project has no
recovery.** Its `key:escrow`, if it has one, is never sent anywhere before promotion, and one
born without it can only be given one by this device's key. If `mm-keys` is lost before the
project is promoted, its codes survive only in a project export the user made.

### The local index: `local:project:<dbName>`

Also in `mm-local`, also never replicated: one document per project database **this device
holds**, whether local-only or a downloaded copy of a server project. IndexedDB cannot be
enumerated everywhere (`indexedDB.databases()` is missing from Firefox before 126), so what the
browser holds has to be written down. Addressed by database name, so the index is a listable key
range and one database has exactly one entry (`LocalProjectEntry`, `frontend/src/data/local-cache.ts`).

```jsonc
{
  "_id": "local:project:project_local_5b1c0c9e-3a52-4f0e-9b5b-6f0f6e1d2a77",
  "dbName": "project_local_5b1c0c9e-3a52-4f0e-9b5b-6f0f6e1d2a77",
  "name": "Musterstraße 12",
  "client": "Familie Muster",     // absent rather than empty
  "projectId": "8f14e45f-...",    // the server's id; absent while local-only
  "role": "owner",                // owner | manage | write | read; meaningless while local-only
  "account": "google-oauth2|1",   // whose copy: the profile sub that indexed it; absent = everyone's
  "createdAt": "2026-10-03T08:00:00.000Z"
}
```

- **A project's location is derived, never stored:** in the index only is `local`, in the server
  list only is `server`, in both is `synced`. An archived project's copy reads `local` (it can no
  longer be written), as does a copy the fresh list no longer names (an orphan).
- **`role` is recorded on download and promote** so an offline device can tell a downloaded
  *shared* project from an owned one: owned ones count against the plan limit. Missing on an
  entry with a `projectId` reads as owner, because miscounting a project as owned can only
  refuse a create that would have fitted.
- **The index is not authority for "is the data elsewhere".** A promotion records `projectId` on
  the local entry the moment `POST /projects` answers, before any data has moved, so the
  *database name* decides (`isLocalOnlyDatabase`): `project_local` and `project_local_<uuid>`
  are local-only whatever the entry says.
- **`account` is whose copy it is, not who owns the project** (`role` speaks to ownership on the
  server): the signed-in profile's `sub` at create/index time, absent on entries created signed
  out and on entries that predate the field. The stored refresh token alone says whether anyone
  is signed in — neither a cached profile nor its absence does, and neither does the shell's
  session state, which is unknown until the refresher answers. Storing a *different* refresh
  token forgets the cached profile first (`pouchRefreshTokenStore` → `clearProfile`): every
  sign-in method ends there, and the new token may be somebody else's, since an expired session
  keeps local data. A refresh stores the same token and forgets nothing. Signed in with no
  profile cached, creating fetches it first, and refuses (`unreachable`) rather than write an
  entry with no owner (`resolveAccount`). Indexing a server copy never refuses — the server
  already holds the project — so when it learns no account (signed out, or not resolvable) it
  keeps the entry's existing stamp, and a new entry stays unstamped.
- **An unstamped local-only entry is claimed by the first account signed in here (#391).** Each
  read of the projects, signed in with the profile cached, stamps every local-only entry that has
  no `account` with that profile's `sub` (`claimUnstampedProjects`). The stamp is written only if
  the entry, as stored at the write, is still unstamped (`claimLocalProject`, compare-and-swap on
  its `_rev`), so a stamp is never overwritten. Downloaded server copies are never claimed.
- **The projects page hides — and does not count — another account's entries.** Signed in, it
  shows unstamped entries and those stamped with the cached profile's `sub`; with no profile
  cached yet, unstamped entries only — and the stored current project is opened from a fallback
  but not overwritten (`accountPending`), since it may be this account's, hidden only until the
  profile arrives. When nothing this account may see is on the device and `project_local` is
  another account's, the views open an empty read-only `mm-no-project` rather than that
  catalogue (`catalogueHidden`). Signed out, it hides every stamped entry and shows unstamped
  ones only; a stamped entry shows again once its account signs back in. Hiding is listing
  only: the data stays on the device, and removal remains a sign-out's decision. Not a security
  boundary — anyone with the browser profile can read IndexedDB.
- Rewritten by the same revision-retry loop as the rest of `mm-local`. On sign-out the index is
  destroyed with `mm-local`, and the entries of the local-only projects that were kept are
  written again into the fresh one — their `account` stamps included, so a later different
  account does not see them.

### Database naming on the device

| Name | What it is |
|---|---|
| `project_<uuid>` | A synchronized project. **The local name equals the server's `dbName`**, so replication pairs the two by name. Downloading creates it; promoting copies into it. |
| `project_local_<uuid>` | A local-only project created on this device (`createLocalProject`). |
| `project_local` | The first-run catalogue from before projects had ids. Never renamed, so nothing moves; adopted into the index at first launch. |

A **promote** copies `project_local_<uuid>` into `project_<id>`, pushes, and only then destroys
the source. The destroy is guarded by the source's `update_seq` (unchanged since the copy, or the
transfer is repeated once and then refused), so an edit that lands mid-transfer is not destroyed
unsent. A step refused midway leaves an unindexed, partial `project_<id>` and keeps the source.
The views wrote into the survivor from the moment the copy began, so before they move back the
survivor is replicated into the source (without its `project` document): an edit made during a
refused promote is in the source, not stranded in the unindexed copy. If only the source's
destroy fails, both entries carry the project id and the page shows the server-named copy alone.

**First run adopts `project_local` only on a device that never knew a project:** nothing indexed
and no server list ever remembered. Then every device has one project to name ("Name your
project"). A device that once knew projects and has none left shows the create prompt instead.
"Empty" means no user content: `key:*` and `_design/*` documents do not count, because the
catalogue keys itself whenever it is opened, adopted or not.

## `project_<uuid>` — one per project

The unit of sharing. See [ADR 0003](adr/0003-database-per-project.md).

### `project` — the database describes itself

```jsonc
{ "_id": "project", "type": "project", "name": "Musterstraße 12", "client": "Familie Muster",
  "serverDb": "project_8f14e45f-ceea-467a-9c0e-1b2c3d4e5f60" }
```

Replicated to every device with the data, so a replica can name and locate itself without asking
the registry. **On a device it is also the truth for local-only projects:** the frontend writes it into
`project_local_<uuid>` (without `serverDb`), and the `mm-local` index entry mirrors its name so a
list renders without opening a database per row. Every rename writes the document first, then the
entry, so a failure between the two leaves the truth ahead. On a server database only the service
writes it. Fixed `_id` (`PROJECT_DOCUMENT_ID`). `client` is absent when the project has none.
Written by the API as server admin (which bypasses the validator) at provisioning, before the
pointer, so a half-made project is rolled back whole. **It is kept in step with the pointer by
every `PATCH /projects/:id`**, after the pointer is written: the document is compared with
itself, not with the pointer, so a repeated PATCH heals one whose earlier write failed, and a
database provisioned before the document existed gets one. A failed sync is a 500 rather than
swallowed, and the pointer stays the source of truth for listing. A document with the right
name but a wrong or missing `type` counts as stale and is rewritten too. **Only the service may
write it:** `_design/access` refuses any non-admin create, update or deletion of `_id: "project"`,
so a participant cannot rename the project on every replica behind the registry's back.

### `_security` — who the database lets in

Built only by `securityFor` (`backend/src/domain/membership.ts`), from the pointer's
participants:

```jsonc
{ "members": { "names": ["<everybody>"], "roles": [] },
  "writers": { "names": ["<owner, manage, write>"] },
  "owners":  { "names": ["<owner>"] },
  "archived": true }                // only while the pointer says archived; absent otherwise
```

`writers`, `owners` and `archived` are custom keys CouchDB preserves and `_design/access` reads.
`owners` lets the validator refuse writes from an owner whose plan has neither the `member` nor
the `pro` role (see SECURITY-MODEL.md); it moves with every membership change and transfer in the
same write. `archived` makes an archived project read-only for everybody but the server admin.
`securityFor(participants, { archived })` takes the pointer's archived state as a required
argument, so every writer (provisioning, membership changes, accepting a transfer, archiving and
unarchiving) carries it through: a membership change or transfer of an archived project keeps it
archived. A `PATCH` that names `archived` writes `_security` — before the pointer when archiving,
after it when unarchiving (the `narrowsAccess` rule) — and a repeated PATCH heals a failed write.

### `meta:project`

```jsonc
{
  "_id": "meta:project",
  "type": "projectMeta",
  "name": "Musterstraße 12",
  "address": "12 Musterstraße, 12345 Musterstadt",
  "ownerType": "user",       // "user" | "org" — polymorphic from day one (ADR 0011)
  "ownerId": "auth0|abc123",
  "createdAt": "2026-08-19T08:00:00.000Z",
  "schemaVersion": 1
}
```

`schemaVersion` here is not what a build checks: nothing writes `meta:project` today, and the
schema a project holds is recorded by the markers below.

### `schema:<n>` — what a project holds, for older builds (#373)

```jsonc
{ "_id": "schema:2", "type": "schema", "version": 2 }
```

A marker says that some client has written documents of schema `n` into this project. The
numbering is the project archive's: 1 is devices as they have always been (no marker is written
for it), 2 adds drafts (#358). The project's schema is the highest `n` present; an id under the
prefix that is not a whole positive number reads as newer than any build.

- **Written before the document that needs it**, by the repository, on the first save of a draft,
  so the database it is written in never holds the draft without the marker. Replication does not
  carry that order everywhere: a CouchDB with several shards keeps no global order in its changes
  feed, so another replica can receive a draft before its marker. Until the marker arrives there,
  a build there still writes, the conflict resolver included, and what it writes in that window
  stands. Once the marker is present, the gate refuses every write that has not yet reached its
  commit point; only a write already committing as it lands can still complete (see below).
- **One document per version**, not a counter: two clients raising one counter would conflict,
  and CouchDB's winner could be the lower value. Markers only accumulate, and two clients writing
  the same one write the same content.
- **A build that finds a marker above its own `SCHEMA_VERSION`** (`domain/documents/schema.ts`)
  stops writing to the project. The repositories ask on every operation, and again at the commit
  point, after every await, so a marker that replication delivers even while a save is under way
  stops it: saves and deletes throw `ProjectNeedsUpdateError`, and reads, and the conflict watch,
  answer the winning revision without resolving it, because resolution writes. The resolver asks
  before its merge and before its prune as well. What remains is a write already committing when
  the marker lands: PouchDB has no transaction that makes the check and the write one step, and
  such a write is indistinguishable from one made a moment before the marker arrived. The views remove their editing controls and
  the shell says why and offers the update. Replication keeps running: what it pulls is read, and
  nothing this build writes is left to push.
- Not the `project` document, which only the service may write, and outside every repository's
  id range, so no list and no export reads one. A project copied by replication (promotion,
  download) carries its markers with it.
- Builds from before #373 do not read markers. They are the risk recorded under *Drafts*; every
  build since is protected against the next schema.

`ownerType`/`ownerId` are never compared directly. Every check goes through
`isOwner(principal, project)` in `core`, which is what makes organisations a later addition
rather than a later migration.

### Rooms

There is no room document (ADR 0021). Each device carries its room's materialised path in
`room`, and the rooms a project has are derived from its devices in memory. Hierarchy is
derived by splitting the path on `/` (ADR 0006); there is no `parentId`, so there are no
reparenting conflicts to resolve under offline sync.

A room is identified by its folded key (`roomPathKey`: spacing collapsed, case folded and
Unicode composed per segment; accents are kept, so `Küche` and `Kuche` are two rooms), so
`Kitchen` and `kitchen` on two devices are one room with two spellings. The Rooms page lists
both and offers to merge them; renaming rewrites `room` on every device in the subtree.

Databases written before ADR 0021 may still hold `room:<uuid>` documents and devices with
`roomId`. They are not migrated: the documents are ignored, and such a device is listed under
"Without a room".

### `device:<uuid>`

```jsonc
{
  "_id": "device:6ba7b810-9dad-11d1-80b4-00c04fd430c8",
  "type": "device",
  "name": "Kitchen ceiling light",
  "room": "Ground Floor/Kitchen",   // materialised path, "/" separated (ADR 0006, 0021)
  "spot": "ceiling, north end",     // free text the room name cannot capture

  // --- from the QR code, decoded locally when the device is added ---
  "payload": "enc:v1:<base64>",      // "MT:Y.K9042C00KA0648G00" as the repository returns it
  "manualCode": "enc:v1:<base64>",   // "34970112332" as the repository returns it
  "vendorId": 65521,                // 0xFFF1
  "productId": 32768,               // 0x8000
  "discriminator": 3840,
  "payloadVersion": 0,              // payload only
  "commissioningFlow": "standard",  // standard | userActionRequired | custom | reserved; payload only
  "discovery": { "softAp": false, "ble": true, "onNetwork": false },  // payload only

  // --- the catalogue block: copied from the DCL lookup, written and merged as a unit ---
  "vendorName": "Example GmbH",
  "vendorPreferredName": "Example",
  "productName": "Smart Bulb A60",
  "deviceTypeId": 266,
  "partNumber": "A60-E27",
  "productUrl": "https://example.com/a60",          // https: only, as are the next three
  "supportUrl": "https://example.com/support",
  "userManualUrl": "https://example.com/a60.pdf",
  "commissioningFlowUrl": "https://example.com/pair",
  "commissioningInstructions": "Switch it on and off three times.",  // plain text
  "factoryResetInstructions": "Switch it on and off six times.",     // plain text
  "catalogCheckedAt": "2026-08-19T08:00:00.000Z",
  "catalogSource": "found",         // found | missing | test-vendor | unusable

  // --- user metadata ---
  "serial": "SN-000123",
  "installedAt": "2026-08-19",      // defaults to the scan date
  "addedAt": "2026-08-19T08:00:00.000Z",
  "updatedAt": "2026-08-19T08:00:00.000Z",
  "disabled": false,
  "disabledAt": null,

  "remarks": [
    {
      "id": "9f8e7d6c-1234-4567-89ab-cdef01234567",
      "text": "Replaced batteries",
      "authorSub": "auth0|abc123",
      "authorName": "Stephan",
      "createdAt": "2026-08-19T09:30:00.000Z"
    }
  ]
}
```

**Every field below `discriminator` is optional.** A device added before these fields existed,
or from an 11-digit code, simply lacks them; nothing migrates. The catalogue block is filled when
the device is added online, or later by backfill, and an empty DCL value is left out rather than
stored as `""`. A `missing` result is asked again after a day. An `unusable` result means our API
refused the stored code; it is never asked again. The copied fields are read-only in the edit
form.

`_attachments` carries device photos, downscaled client-side before saving — attachments
replicate in full and are by far the largest driver of sync bandwidth.

**`payload` is a secret.** It contains the setup passcode, and so does `manualCode`. Never log
either, never send them to a third party, and never include them in a bug report. See
[SECURITY.md](../SECURITY.md). Both are stored encrypted (below). The only network destination
of a decrypted code is `POST /catalog/lookup`: to our own API, in a POST body, decoded in memory
and never stored. Separately, every export the user asks for (the project archive, the labels
and inventory PDFs, the Excel sheet) holds the codes in plain text, unless the user seals the
project archive with a password; see *Project export* below. Only the vendor and product IDs reach the DCL
([ADR 0019](adr/0019-setup-code-to-own-api.md)).

**Remark ids are client-generated UUIDs**, not indices or counts. The conflict merge unions
by id, and positional identity would make "the same remark twice" indistinguishable from
"two different remarks".

#### Drafts: `"status": "draft"`

A device saved before every required field passed ([#358](https://github.com/beyonddemise/matter-manager/issues/358)).
It is a `device:<uuid>` document like any other, not a type of its own, with one more field:

```jsonc
{
  "_id": "device:6ba7b810-9dad-11d1-80b4-00c04fd430c8",
  "type": "device",
  "status": "draft",                 // absent on a complete device
  "manualCode": "enc:v1:<base64>",   // only once a code was read; encrypted like any device's
  "serial": "SN-000123",
  "installedAt": "2026-11-24",
  "addedAt": "2026-11-24T08:00:00.000Z",
  "updatedAt": "2026-11-24T08:00:00.000Z",
  "disabled": false,
  "remarks": []
}
```

- **A missing `status` means complete.** Every document written before drafts existed is
  complete as it is; nothing migrates. `"draft"` is the only value; any other is refused on import.
- **What a draft may lack:** `name`, `room`, `manualCode` (and with it every credential field)
  and `installedAt`. It needs at least one of the setup code, name, room, spot and serial number.
  The date alone does not count, because the form fills it with today.
- **What it holds is checked like a device's** (`planDraftDevice`). A setup code is stored only
  once it decodes, so a draft never holds a half-typed code; a room path must be well formed and
  joins an existing spelling. A draft's room is a room like any device's (ADR 0021): the Rooms
  page counts it, and says how many of a room's devices are drafts.
- **The setup code gets the same handling as a stored device's:** it lands in `manualCode` and
  `payload`, so ADR 0022 encrypts it, nothing logs it, and the exports carry it under the same
  rules.
- **Not filtered out anywhere** (the product owner's decision of 2026-11-24 on #358). Drafts
  replicate, and show in the device list, rooms, the search, the project archive, the Excel sheet
  and both PDFs, each time marked in words: a "Draft" tag on screen, "Draft: <name>" on paper, a
  Status column in the sheet. A draft never in service is never disabled.
- **Finishing** (`planFinishedDevice`) runs every check `planNewDevice` runs, keeps the id,
  revision, `addedAt` and remarks, and removes `status`. That planner is the only way from a
  draft to a complete device, and nothing turns one back. That includes the conflict merge: a
  complete revision beats a draft (see *Conflicts*). So when one replica finishes a draft while
  another saves it again offline, the merge keeps the finished device, and the draft side's later
  values give way. Its remarks are unioned as always. Carrying those values across would need
  the full checks inside the merge, which holds no planner.
- **Discarding a draft is deleting it**, confirmed on its page like any delete.
- No server rule reads these fields: the project database's `validate_doc_update` asks only for a
  `type`, so a draft replicates exactly as a device does.
- **Risk: builds from before drafts.** Nothing stops an older build from receiving a draft by
  replication, and it reads the draft as a complete device. Its PDF exports throw on a draft
  without a name or code (`winAnsiSafe(undefined)`). Its merge is plain last-write-wins (see
  *Conflicts*), so if it resolves a finished-versus-draft conflict first, it can keep the draft
  and prune the finished revision, along with a setup code entered when finishing.
  Builds since [#373](https://github.com/beyonddemise/matter-manager/issues/373) record drafts
  with a `schema:2` marker and stop writing to a project whose markers are newer than they
  understand (see *`schema:<n>`*). That protects each build against the *next* schema; the builds
  between #369 and #373 read no marker, so the risk above stays for them.

#### Encrypted fields: `enc:v1:`

`payload` and `manualCode`, and no other field, are stored as
`enc:v1:<base64(iv ‖ ciphertext ‖ tag)>` ([ADR 0022](adr/0022-field-encryption-with-key-escrow.md)):

- AES-256-GCM under the project's DEK, with a fresh random 12-byte IV per encryption and the
  16-byte tag appended to the ciphertext, as WebCrypto produces it. Standard base64.
- **AAD `"<docId>:<fieldName>"`**, for example `device:6ba7…:payload`. It binds the ciphertext
  to its document and its field, so a value copied to another device or into the other field
  fails to decrypt. A field name may not contain `:`. The document id may, because the last
  colon then splits the two unambiguously.
- The repositories (`data/repository.ts`) encrypt on save and decrypt on read. Views never see
  ciphertext. Encrypting a value that already starts with `enc:` throws, since double
  encryption is a programming error.
- A value without the `enc:` prefix is read as it is. That is room for a later format, not a
  migration: nothing writes plaintext into an encrypted project. An `enc:` value of an unknown
  version throws.
- **Locked project** (this device has no wrap yet): reads omit both fields and add
  `locked: true`, and every write is refused. A document read while locked is refused on save and
  remove even after the key arrives, because it no longer carries the codes.
- **Keyless project** (no `key:*` documents yet: its wraps are still replicating in): it fails
  closed (#333, #336). A document with an `enc:` value in either field, in its winning or any
  losing revision, reads locked, and every write carrying a plaintext code is refused. Writes
  without codes pass. The first-run catalogue is never left keyless: it keys itself and seals
  its devices when it is opened. Only a repository built with no key state at all
  (`mm-local`-style, unit tests) stores plaintext.

The conflict merge copies both fields as opaque strings and never decrypts them.

### `audit:<iso>-<uuid>`

```jsonc
{
  "_id": "audit:2026-08-19T09:30:00.000Z-9f8e7d6c",
  "type": "audit",
  "actor": "auth0|abc123",
  "action": "device.disabled",
  "targetId": "device:6ba7b810-9dad-11d1-80b4-00c04fd430c8",
  "before": { "disabled": false },
  "after": { "disabled": true },
  "at": "2026-08-19T09:30:00.000Z"
}
```

Append-only and immutable, enforced by `validate_doc_update`. The validator reads the type
of **both** the existing and the incoming revision, so an entry cannot escape immutability
by being rewritten under a different `type`. Because nothing ever rewrites
them, **audit entries cannot conflict** — a property worth preserving deliberately.

### `key:escrow` and `key:<kid>` — the project key, wrapped

The project's DEK (AES-256), wrapped once per recipient
([ADR 0022](adr/0022-field-encryption-with-key-escrow.md)). The type is
`ProjectKeyDocument` (`domain/documents/keys.ts`), and only the keyring (`ui/db/keyring.ts`)
reads or writes one.

```jsonc
// _id "key:<kid>"    the DEK wrapped for one device key; kid as on the user record's deviceKeys
// _id "key:escrow"   the DEK wrapped for the server's escrow key; kid as in escrow:keys
{
  "_id": "key:3f9a…",            // 64 lowercase hex after the prefix
  "type": "projectKey",
  "kid": "<the recipient's kid>",
  "alg": "RSA-OAEP-256",          // RSA-OAEP, SHA-256 for both the hash and MGF1
  "wrapped": "<base64: the raw DEK, RSA-OAEP-encrypted for the recipient's public key>",
  "createdAt": "2026-10-28T08:00:00.000Z"
}
```

- **Project content, written by the browser that creates the project.** It generates the DEK
  and writes `key:<own kid>` before any device is saved, and `key:escrow` too when the escrow
  public key is cached. A project born offline gets `key:escrow` when it is promoted, and
  `POST /projects` test-unwraps that wrap before creating the database. The documents reach the
  server by ordinary replication, and a promote copies them as they are.
- **The server writes one in a single case** (merged, available once the backend is deployed):
  `POST /escrow` re-wraps the DEK for a device of the
  caller's and writes `key:<that kid>` as admin, with an `audit` entry
  (`action: "escrow-rewrap"`, `sub`, `kid`, `at`; no key material).
- **Create-only for writers.** `_design/access` lets a writer create a `key:*` document and
  lets only the server admin update or delete one, so no member can overwrite another device's
  wrap. One known gap is accepted: a conflicting revision pushed with `new_edits=false` reaches
  the validator as a create, and is accepted. It can deny recovery, never corrupt it silently;
  see ADR 0022.
- **Add-only, one document per wrap**, so wraps do not conflict in normal operation, and
  revoking one is a delete. Removing a member is to delete their device wraps
  (matter-manager-backend#40, not yet shipped).
- **The ids sort outside `device:`**, so the repositories' ranged reads never see them. They are
  not a `DocumentType`, and an export leaves them out.
- **What they decide on this device:** a wrap for this device's kid that opens means unlocked.
  Wraps for other recipients only mean locked. No `key:*` document at all means keyless, which
  fails closed (above): the pull does not order wraps before devices, so a download can hold
  ciphertext before its keys. The `project_local` catalogue keys itself at open instead. A
  malformed wrap reads as missing, so the project is locked and escrow recovery can repair it.
  A well-formed wrap that fails to unwrap is an error, not "locked".

## Project export: a zip of JSON documents

A project's ⋯ menu offers **Export project**: this device's copy as a zip. **Import a project**,
on the Account page, reads one back as a new local-only project. It is never merged into an
existing one. The format is `domain/archive/project-archive.ts`, and the container
`domain/archive/zip.ts`: stored or deflated entries with UTF-8 names, no Zip64, and optionally
WinZip AES encryption (`domain/archive/winzip-aes.ts`, #307). Legacy ZipCrypto is never written
or read.

```
manifest.json          { "format": "matter-manager-project", "version": 1, "exportedAt": "…", "devices": 2 }
project.json           { "name": "Hillside", "client": "…" }
devices/<uuid>.json    one device document each, without _rev, _conflicts, _attachments or updatedAt
layouts/<uuid>.json    one layout head each (version 3, #463), only the fields a head has,
                       placements only for the devices in the archive
layouts/<uuid>/plan.svg  that layout's plan, sanitised again and through the plan import checks
```

A layout's `woven.svg` is never in the archive: it is derived, and the import weaves it again
from the plan, the head and the imported devices. The manifest counts `layouts` when there are
any.

- **Without a password, the file holds every setup code in plain text.** That is what makes it
  a backup, and the menu entry and the export dialog say so. It is the one deliberate exception
  to encryption at rest (ADR 0022):
  - the `key:*` documents are not in it, since a wrap means nothing outside its database;
  - a project locked on this device is not exported at all, because its reads carry no codes.
    The PDF inventory, the labels PDF and the Excel sheet refuse it the same way.
  - Import saves through an unlocked repository of a new project with its own DEK, so the codes
    are encrypted again.
- **With a password, every entry is WinZip AE-2.** The export dialog offers it; the password is
  typed twice and must be at least 12 characters.
  - Each entry's compressed data is sealed as `salt (16) ‖ verifier (2) ‖ AES-256-CTR ciphertext
    ‖ HMAC-SHA1 (first 10 bytes)`, with WinZip's little-endian counter starting at 1. Keys come
    from PBKDF2-HMAC-SHA1 over the UTF-8 password and a fresh salt per entry.
  - The entry declares method 99 and version 5.1, sets general-purpose bit 0, carries the
    `0x9901` extra field (`AE-2`, vendor `AE`, strength 3, the real method) in both headers,
    and stores a CRC of 0, as AE-2 specifies.
  - **PBKDF2 runs 1000 iterations, because the format fixes it.** AE-1 and AE-2 have no field
    for the count, so every reader derives at 1000; a higher count would make a private format
    that 7-Zip, WinZip and macOS tools cannot open, which is the point of a zip backup. The
    password carries the strength instead, hence the 12-character floor (the import accepts any
    password, since archives from elsewhere owe nothing to it).
  - What stays readable: the file names (`manifest.json`, `project.json`,
    `devices/<uuid>.json`), so the number of devices, and each entry's size and timestamp. The
    download's file name still carries the project name.
  - The password and the file are all a restore needs, independent of the device key and the
    server escrow. **A lost password makes the archive unrecoverable**, and the dialog says so.
  - Import reads every file without a password first; only an encrypted archive is answered
    with `needsPassword`, and only then is the user asked. A wrong password is `wrongPassword`
    (the verifier), a changed byte `corrupt` (the authentication code, checked before anything
    is decrypted). AE-1 and AES-128/192 written by other tools are read too. An archive that
    mixes encrypted and plain files is refused, since a plain file could have been added by
    anyone without the password.
  - Interoperability is pinned by archives that pyzipper 0.4.0 and 7-Zip 26.05 wrote
    (`test/domain/archive/zip-aes.test.ts`); the reverse, an export opening in 7-Zip, pyzipper
    and macOS `bsdtar`, was checked by hand when this landed (#307).
- **Import rebuilds each device rather than trusting it.**
  - It goes through `planNewDevice`, so the credential fields are derived again from the setup
    code.
  - A payload that disagrees with its manual code refuses the import.
  - Catalogue links that are not `https:` are dropped.
  - A device without a usable `room` is filed under `Imported`.
  - A draft (#358) goes through `planDraftDevice` instead: what it has is checked as a device's
    would be (a code that does not decode, or a malformed room, refuses the import), and what it
    lacks stays absent. It is not refiled.
- **Import checks each layout as a new plan (#463).**
  - Each head is read with `readLayoutHead`; only the fields a head has are kept, each placement
    only its position or removal and `at`, so nothing else (no setup code) rides in on one.
  - Its id must be `layout:<uuid>` for the `<uuid>` its file is named after, and that uuid must
    pass `isSafeUuid`. A head without its plan, or a plan without its head, refuses the import.
  - At most 50 plans (`ARCHIVE_MAX_LAYOUTS`), counted before any is read, and placements only
    for devices the archive holds: a 24 MiB zip of repetitive JSON could otherwise ask for hundreds
    of heads, each placing every device. The export refuses past 50 plans too.
  - All plans are checked before anything is written; each woven copy is made only when its
    layout is written, one at a time, so the import never holds them all.
  - Each plan goes through `preparePlan`, the Rooms page's own import checks: the 2 MiB size before
    sanitising, encoding, DTD, tree size, geometry, sanitising, the size after cleaning and the
    `unstable` refusal. The re-sanitised bytes are stored, and the head takes their size, digest
    and `viewBox`.
  - Each drawing is written before its head (`layouts.create`), after the devices.
  - Two files with one name refuse the import: zip tools disagree on which one is the file.
  - Other files under `layouts/`, such as a `woven.svg` a tool added, are ignored, as files
    outside `devices/` are.
- **The version is the lowest that reads the archive.** An archive with no draft and no plan is
  written as `version: 1`, so an older build still restores it; one holding a draft is
  `version: 2`, which an older build refuses whole rather than refusing the draft or taking it for
  a device. One holding a plan is `version: 3`: a version 2 reader ignores `layouts/`, and would
  otherwise restore the project without its plans.
- **The import is all or nothing.** The zip is read and checked against limits before anything
  is inflated:
  - at most 24 MiB as a file (5 MB before plans, #463: a plan with raster images in it hardly
    compresses) and 50 MiB inflated, which is what bounds an import's memory;
  - the inflate is capped as well;
  - every CRC is verified (for AE-2, the authentication code instead);
  - every device and every layout is validated, every plan checked.

  The database, devices and layouts are written before the index entry, and a failure destroys
  the database.
- **A newer `version` is refused by name.** It is not imported partially.
- **Export refuses what import would.** A project past the same limits (files, inflated size,
  file size) is not offered as a download, so no backup is written that cannot be restored.
  Each plan goes through the plan import checks before it is written (lesson L46).
  When the project fits without its plans but not with them, the message says the plans make
  the archive too large and names the limit; otherwise it is the plain "too large".
- **Export is never silently without a plan.** A drawing not on this device is fetched first
  (drawings are fetched on demand). If one is still missing (offline, or deleted on another
  device), or a plan cannot be shown (a head nothing reads, a plan the checks refuse), the export
  is refused and says why. A locked project is refused for its devices, as before; a plan holds
  no codes, so the lock rule is about the devices only.
- **A device id holds only letters, digits, `-` and `_`.** The id names the device's file on
  the next export, and a slash or a dot there would make that archive unreadable.

## Conflicts


CouchDB detects conflicts and picks a deterministic winner. It does not merge. Without an
explicit strategy, a remark added offline on one device silently disappears when another
device's revision wins — the worst kind of bug, because nobody notices and so nobody reports
it.

`core` owns the strategies; `data` applies them on every change event.

Where they are applied: on every read, and by a watch on the open project's database
([#457](https://github.com/beyonddemise/matter-manager-ui/issues/457)). The watch first sweeps
the change log for what arrived while it was not running, then follows the live feed. It reads
only revision ids and opens a document only when it has more than one leaf. The sweep starts
from a checkpoint in `_local/conflict-sweep` (`{ seq }`). The checkpoint moves only past changes
that were all handled, so a conflict the watch had to leave is offered again by the next start.
A deleted layout head also drops its local drawing. The watch writes nothing while the project
is locked, or keyless with an `enc:` secret on any revision (#333, as the read path). It is
restarted when the key state becomes unlocked. A sweep that fails is retried twice with a
backoff. After that the live feed starts from now and the checkpoint stays put, so the next
start sweeps the backlog. A read-only member's project gets no watch.

| Shape | Strategy |
|---|---|
| `remarks` | Union by `id`, sorted by `createdAt`. Nothing is discarded. |
| Scalars (`name`, `room`, `disabled`, `spot`, `status`) | Last write wins by `updatedAt`, among the complete revisions when there is one: a complete revision beats a draft (#358). |
| Catalogue block (`vendorName` … `catalogSource`) | Taken whole from the revision with the newest `catalogCheckedAt` among those naming the winner's product (`vendorId`, `productId`), ties by `(updatedAt, _rev)`. None when none does. |
| `audit:*` | Cannot conflict — append-only. |

The "complete beats draft" rule holds only where every replica that resolves runs a build that
has it. A build from before drafts resolves by plain last-write-wins, and a resolution it writes
and prunes is final (see *Drafts*). Since [#373](https://github.com/beyonddemise/matter-manager/issues/373)
a build never resolves conflicts in a project whose `schema:<n>` markers are newer than it
understands, so the next change of shape cannot be merged away by a build that does not know it.

Losing revisions are deleted after a successful merge, or `_conflicts` grows without bound
and every read pays for it.

See [ADR 0010](adr/0010-embedded-remarks-conflict-merge.md).

## Identifiers

- Documents use a `type:` prefix (`device:`, `audit:`, `key:`) so ranged `_all_docs` queries
  can select a kind without a view.
- A **kid** is the full SHA-256 of a public key's SPKI DER, 64 lowercase hex characters, for
  device keys and the escrow key alike. The server derives a device kid at registration; the
  browser derives the same value for its own key.
- Database names replace UUID hyphens with underscores: CouchDB database names are
  restricted to `[a-z][a-z0-9_$()+/-]*`, and underscores avoid ambiguity in URLs.
- `schema:<n>` markers record which document shapes a project holds; a build that finds a newer
  one stops writing (#373). `schemaVersion` on `meta:project` was meant to drive migrations. Migrations must be able to run against
  a replica that has been offline for months, so they must be idempotent and must never
  assume they run exactly once.
