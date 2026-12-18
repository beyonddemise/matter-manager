# 24. Session-first startup: the app always knows its user

Date: 2026-12-16

## Status

Accepted. Reverses the standing decision, recorded only in code until now, that every view works
signed out (`app-shell.ts` `connectedCallback`: "every view works without a session"). Builds on
[ADR 0002](0002-offline-first-pouchdb-couchdb.md), which it does not change: device work still
never needs a network. Plan: `docs/superpowers/specs/2026-12-16-session-first-startup-design.md`.
Issues #386 (this record), #387 (startup), #390 (end-to-end coverage).

## Context

The shell renders before any token check, and each view works without an account. The session
only changes the header's buttons. That was right while an account bought nothing but sync.

The product direction changed it. Free and Home are to share one experience, with the upgrade
always one step away, and that needs an account to show it to. A browser with no account also
cannot be told its plan, its limit or its projects on the server.

Three facts constrain the answer:

- **Offline is the normal state** (PRODUCT.md). Someone in a basement who signed in last week
  must reach their devices, whatever the network does.
- **The client cannot trust its own view of the token.** The refresh token is a JWT (backend
  `TokenFactory`: 30 days, claims `exp`, `sub`, `email`, `name`) kept in `_local/refresh-token`
  in `mm-local`. Its `exp` can be read, but the backend's refresh allow-list is in memory and its
  signing keys are generated at boot, so every restart ends all sessions whatever `exp` says.
- **`navigator.onLine` says "online" when it is not.** A captive portal or an API outage reports
  online, and a gate built on it would loop the person on a sign-in that cannot work.

## Decision

**The app always knows its user, and a browser that knows its user is never blocked.** Never
blocked means never held on the network: offline, or while the API is still answering, such a
browser opens on its local data at once. Only two things put the sign-in screen in front of it at
startup, and both only when the API answers, where signing in can succeed: a session that has
run out on the device (an expired `exp`, decided locally while the methods probe answers, with no
refresh call made), or the API refusing a session that looked valid (`/auth/token` answers
`ended`). Its local data stays untouched either way. Once
the person is working, a refusal is a prompt and never takes the view away.

The *known user* comes, in this order, from the stored refresh token's claims, the cached profile
(`sub`, `email`), or the `sub` on a project index entry. The token is decoded without being
verified, for the interface only and never for authorisation: the server's answer always wins.

At startup the stored token is in one of three states, decided on the device:

| Stored refresh token | API answers | API unreachable |
|---|---|---|
| **none** (no known user, no legacy data) | sign-in screen, nothing else | "Sign in once while online to start" |
| **expired** by `exp` (with a clock-skew margin), or undecodable | sign-in screen, with no doomed refresh call | app opens on local data; status **"Offline · sign-in pending"** |
| **valid** by `exp` | app opens; the background `/auth/token` decides: `refreshed` is signed in, `ended` is the sign-in screen | app opens normally, no pending notice |

- **"Online" means the API answered.** For a valid token, the `/auth/token` answer itself is the
  reachability check, so that call always runs. For an expired token or none,
  `GET /api/auth/methods` with `cache: 'no-store'` and a short timeout: a 2xx with the API's JSON
  is reachable; a network error, timeout, 5xx or a non-JSON 2xx (a captive portal) is not.
  A 4xx counts as the API's answer only when it carries the API's marker:
  `application/problem+json` with a matching `status` in the body, or for a 429 the rate
  limiter's `{"error":"too many requests"}`. An unmarked 4xx is unreachable, like a captive
  portal's page. A marked **404** means this deployment has no sign-in method: the app opens on
  local data, ungated, as it did before accounts. A marked **429** is temporary, and blocks only a
  browser with no known user **and** no legacy local data: that one gets the sign-in screen with a
  retry in place of the methods. A known user, or a browser holding legacy local data, opens on its
  data with the sign-in prompt, whose Sign in asks the API again.
  Any other marked 4xx is persistent: "Sign-in isn't available on this server right now", with no
  retry loop; a known user still opens on local data with a non-blocking notice.
- **An undecodable token counts as expired, not as none.** Someone was signed in here. With no
  identity anywhere the browser is *known but anonymous*: it opens on local data, the header says
  "Sign in", and online it goes to the sign-in screen like any expired token.
- **Mid-session `ended` is a prompt, never a navigation.** The view the person is in, with its
  unsaved input and drafts, stays.
- **Legacy local data still opens.** A browser holding data from signed-out use, with no token,
  is not blocked: sign-in is prompted, and at first sign-in the data is attributed to the account
  and counts against its limit. The adoption guard of ruling C-R7 (`local-projects.ts`) stays.
- **Sign-out is unchanged.** It still removes the account's data and goes to `#/` (#385), which now
  shows the sign-in screen, or the app with a sign-in prompt when the browser still knows a user.

Decided with the plan on 2026-12-16: Free and Home get a default project "My SmartHome" when the
account has none anywhere, Pro starts empty (#389); local-only projects stay visible after
sign-out, as today.

Decided on 2026-12-18 (#391): sign-in stays required before the first capture. Setup codes are
never stored unencrypted: field encryption needs this device's key, and that key is registered
at sign-in. On a shared browser a local project is listed only for the account that put it on
this device. One made while nobody was signed in is claimed by the first account that signs in
(`claimUnstampedProjects`), and another account's `project_local` is never opened as the
fallback. Signed out, only unstamped local projects are listed or opened; a stamped one shows
again once its account signs back in. Nothing is deleted at sign-out.

## Consequences

- PRODUCT.md's sign-in line and its offline constraints change with this record.
- Every end-to-end flow that ran signed out now needs a seeded session (#390).
- A shared browser shows the previous account's local-only projects to the next one. Accepted
  for now and listed for revisiting (#391), together with offline capture before the first
  sign-in, which a fresh browser offline cannot do any more. Both settled on 2026-12-18 (above).
- The status bar gains a state, "Offline · sign-in pending", distinct from plain offline: it is
  the one case where coming back online will ask the person for something.

We considered:

- **Gating on "is a refresh token stored?" alone**, as first planned. Rejected once the token was
  known to be a readable JWT: without `exp`, an expired token online costs a refresh call that
  can only fail, and offline the app cannot tell "sign-in pending" from a session that will
  simply resume.
- **Blocking until the server confirms the session.** Rejected: it breaks offline-first for the
  person who most needs the app, and a backend restart would lock everyone out of their own
  data until they found a network.
- **Trusting `navigator.onLine`.** Rejected for the captive-portal loop above.
