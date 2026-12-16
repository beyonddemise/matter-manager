# Plan: session-first startup, and one projects page for Free and Home

Status: planned 2026-12-16. Issues: see "Issues" at the end.

## Goal

1. The app always knows who its user is. A browser that has never signed in asks for sign-in before anything else; a browser that has signed in before opens straight onto its data, whatever the network.
2. Free and Home look alike, so Free shows what Home would give: the same slot layout, with Home's extra slots shown locked behind "Upgrade to unlock".
3. No first-run naming step: an account with no project gets one called "My SmartHome" (Free and Home only).

## What the code does today (facts the plan builds on)

- The UI renders before any token check, and every view works signed out (`app-shell.ts` `connectedCallback`, about lines 843–873).
- The **access token is in memory only** (`tokens.ts`). The **refresh token** is a PouchDB `_local/refresh-token` doc in `mm-local`. The client cannot read either token's expiry; it learns the outcome from `POST /api/auth/token` as a `TokenOutcome`: `refreshed | signed-out | ended | unreachable`.
- `SessionState` is `signed-out | signed-in | expired | offline-held`.
- Online/offline comes from `navigator.onLine` only (`connectivity.ts`); an unreachable API does not change it.
- The local cache keeps the profile (`sub`, `email`) and records, for each index entry, the `sub` of the account that put it there (`data/local-cache.ts`).
- Signed out, `adoptLegacyCatalogue` adopts `project_local` with an empty name, but **only when it holds user content, or when the device has never known a project** (ruling C-R7, `local-projects.ts`). An empty catalogue on a browser that has indexed or remembered a project is *not* adopted. The Free layout then shows the "Name your project" card. The default-project work (#389) keeps this guard.
- The layouts differ: Free shows cards, Member shows a slot list (one row per allowed project, empty rows are Create), and Pro shows a table with an "Add project" dialog.

## Refinements to the proposed flow (and why)

1. **"Valid / expired / none" is decided on-device from the refresh token's `exp`, and the server confirms "valid".** The refresh token is a JWT (backend `TokenFactory`: 30 days; claims `exp`, `sub`, `email`, `name`). The client decodes the payload, for UX only and never for authorisation.
   - **none:** sign-in (online), or "sign in once" (offline).
   - **expired:** online, go straight to sign-in with no doomed refresh call. Offline, the app opens with "Offline · sign-in pending".
   - **valid:** the app opens, and a background `/auth/token` call always follows: its answer is also the reachability check (refinement 2), so it can't wait for one. An `ended` answer still means sign-in, because the backend's refresh allow-list is in memory and its keys are generated at boot, so every restart ends all sessions whatever `exp` says. An `unreachable` answer means offline: the app keeps running normally, with no pending notice.
   - A token that won't decode counts as **expired**, not **none**. If no identity is available from anywhere (no decodable token, no cached profile, no index `sub`), the browser is still **known but anonymous**: the app opens on local data, the header shows "Sign in" instead of a name, and online it goes to the sign-in screen like any expired token. This is separate from the legacy-data exception, which applies only when *no* token is stored.
   - `sub`, `email` and `name` from the token identify the known user. The cached profile and index `sub` are fallbacks for legacy data.
2. **"Online" means "the API answered", not `navigator.onLine`.** One reachability source per branch:
   - **valid:** the `POST /auth/token` answer itself. `refreshed` or `ended` means reachable; `unreachable` means offline.
   - **expired** and **none:** no refresh call is made, so the gate asks `GET /api/auth/methods` with `cache: 'no-store'` and a short timeout (the sign-in screen needs that answer anyway). A 2xx answer with the API's JSON body means reachable; a network error, timeout, 5xx, or a 2xx that isn't the API's JSON (a captive portal's page) means unreachable. `no-store` matters: the response is otherwise cacheable for 300 s and could answer from cache while offline.
     - **Only an answer that carries the API's marker counts as the API.** A portal or proxy can send any status, so a 4xx is the API's only when its body is the API's own: `application/problem+json` with a matching `status` (the feature gate's and every contract refusal's shape), or, for 429, the rate limiter's plain `{"error":"too many requests"}` (backend `RateLimitFilter`). A 4xx without that marker counts as **unreachable**, like a portal's 2xx page.
     - **404 with the marker** means this deployment has no sign-in method (the backend's feature gate hides `auth/methods` when no session method is configured). That is reachable, and there is nothing to gate on: the app opens on local data as it does today without accounts, with no sign-in screen and no pending notice.
     - **429 with the marker** is temporary. A known user opens on local data as in refinement 3 and retries in the background. A browser with no known user gets the sign-in screen with "Sign-in is busy, try again in a moment" and a retry button in place of the method buttons.
     - **Any other 4xx with the marker** (`auth/methods` declares none, so this means a misconfigured deployment) is not temporary, so retrying can't fix it. A known user opens on local data and the header shows a non-blocking "Sign-in isn't available" notice. A browser with no known user gets "Sign-in isn't available on this server right now (error N)", with the status and a support link, and no retry loop. A manual retry is still offered.

   Why not `navigator.onLine`: a captive portal or an API outage reports online, and would otherwise loop the person on a sign-in that cannot work. `unreachable` is treated as offline for the session, even when the network tag says Online.
3. **Never block a browser that knows its user.** If a refresh token, a cached profile, or a project index entry with a `sub` exists, the app opens onto local data immediately and checks the session in the background:
   - `refreshed`: signed in, as today.
   - `ended` (the server refused the token) while online: sign-in is required. **At startup** this is the sign-in screen. **Mid-session** it is a prominent, non-blocking prompt: the view the person is in is never pulled away (unsaved input, drafts).
   - `unreachable`: the app runs on local data and the header still names the known user. If the token is expired by `exp`, the status bar shows **"Offline · sign-in pending"**; if it's still valid, it shows the normal offline state (see refinement 1).
4. **A browser with no known user** (no token, no cached profile, no `sub` on any index entry):
   - Online: the sign-in screen. Nothing else renders.
   - Offline: a "Sign in once while online to start" screen. Revisiting this (allowing offline capture before the first sign-in) is a separate issue.
   - Exception: a browser with **legacy local data from today's signed-out use** still opens (never block). Sign-in is prompted, and at first sign-in that data is attributed to the account, which counts against its limit.
5. **The slot count comes from the matrix, never the literal 3** (ADR 0020). Free shows its own slot(s), plus locked slots up to the **Home** plan's `projectLimit` from `GET /plans` (with the `member`/`home` column until #384). Home shows slots up to its account limit (legacy limits included). Pro keeps its table.
6. **A locked slot is an action, not a disabled control.** It is a focusable button labelled "Upgrade to unlock" that opens the existing upgrade path: Stripe Checkout on `#/account` when billing is configured, the waitlist otherwise. A disabled control cannot take focus, so keyboard and screen-reader users would never hear the offer. It is visually muted, but its text still meets WCAG 2.2 AA contrast.
7. **"My SmartHome" is localised** ("Mein Smart Home" in German) and is created **only when the account has no project anywhere**: no local index entry, and a fresh (not stale) server list showing none. Free gets a local project. Home gets a synced one (`createSynced`); offline, the existing fallback keeps it local until it can be promoted. The legacy catalogue, when adopted, takes this name instead of an empty one. The "Name your project" card is removed.
8. **Sign-out keeps local-only projects visible, as today (decided).** Combined with mandatory sign-in, the next account on the same browser sees them. This is accepted, with the consequence recorded in the revisit issue.
9. **#385 (sign-out goes to `/`) still holds.** `/` now shows the sign-in screen, or the app with a "sign in" prompt when the browser still knows its user.

## Decisions (2026-12-16)

| Question | Decision |
|---|---|
| Offline with local data | Never block; identify the user from local data |
| Offline first launch, nothing local | "Sign in once" screen; revisit in a separate issue |
| Automatic default project | Free and Home only; Pro starts empty |
| Local-only projects at sign-out | Kept and visible, as today |
| Slot count | From the published matrix (ADR 0020), not hard-coded |

## Work breakdown (issues, in dependency order)

1. **ADR: session-first startup.** Supersedes "every view works signed out". It records the known-user rule, the startup states and the decisions above, and amends PRODUCT.md's sign-in line.
2. **Known user and startup gate.**
   - A `knownUser()` that resolves from the stored token, the cached profile or an index `sub`.
   - A boot state machine: `known-user → app + background check`, `unknown + API reachable → sign-in screen`, `unknown + unreachable → sign-in-once screen`, with the legacy-data exception.
   - The sign-in screen reuses the existing sign-in dialog's method chooser.
   - The status bar gets "Offline · sign-in pending".
   - Reachability: the token answer for a valid token; `GET /api/auth/methods` (`no-store`, short timeout) for expired and none. Never `navigator.onLine`.
   - Mid-session `ended` shows a prompt and never navigates.
3. **One slot layout for Free and Home, with locked slots.** `LAYOUTS` maps free and member to a shared layout. Locked slots appear for plans that don't sync, counted from the Home column of the matrix. The upgrade action goes to Checkout or the waitlist. AA contrast is added to the contrast test, and German strings are added.
4. **Default project "My SmartHome"; remove the naming step.** Create only when the account has no project anywhere and the server list is fresh (Free local, Home synced). The adopted legacy catalogue takes the default name. Delete `renderNameCard` and `needsName`. Update e2e `record-a-device` (it currently names the project at first run).
5. **E2E sign-in fixture and startup-state tests.** Mandatory sign-in breaks every e2e flow that runs signed out today, so it **lands with item 2 at the latest**. Seed a session (a stored refresh token plus a routed `/api/auth/token`). Cover: fresh browser online and offline, known user offline ("sign-in pending"), `ended` online, legacy local data.
6. **Revisit (not scheduled):**
   - allowing offline capture on a fresh browser before the first sign-in;
   - local-only projects being visible to the next account on a shared browser.

## Verification per issue

- `npm run verify` in `frontend/` passes with zero warnings, root `biome check` passes, and e2e passes.
- Browser tests cover each startup state with an injected `TokenOutcome`; no real network is used.
- Manual check against `quarkus dev` and `npm run dev`: a fresh profile shows the sign-in screen; after sign-in, "My SmartHome" exists; offline reload opens the app in the normal offline state (the token is valid); with an expired token (seeded with `exp` in the past) an offline reload shows "Offline · sign-in pending"; Free shows locked slots that open the upgrade path.

## Issues

- [ ] #386 ADR: session-first startup
- [ ] #387 Known user, sign-in gate, "Offline · sign-in pending" (needs #386; lands with #390)
- [ ] #388 One layout for Free and Home, locked "Upgrade to unlock" slots (independent; can go first)
- [ ] #389 Default project "My SmartHome"; remove the naming step (needs #387)
- [ ] #390 E2E sign-in fixture and startup-state coverage (with #387 at the latest)
- [ ] #391 Revisit: offline capture before first sign-in; local projects on shared browsers

Order: #386 → #388 (parallel) → #387 + #390 → #389. Related: #384 (member → home rename) touches the same plan tables, so land it before #388, or rebase #388 onto it.
