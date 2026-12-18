/**
 * Where this application's parts are put together.
 *
 * #120 found seven modules written, tested, and imported by nothing but their own tests. Every
 * one was correct in isolation; what was missing was the file that constructs them. The story
 * that wrote each of them closed with the module reviewed and its suite green, because from the
 * inside that is exactly what a finished feature looks like.
 *
 * So this file exists to be the one place that knows how the pieces meet, and to be small enough
 * that a reader can see whether a piece is absent from it. `backend/src/composition.ts` is
 * the same idea on the other side, for the same reason.
 *
 * **Both back ends are addressed by path, never by host.** In production the application keeps
 * its Cloudflare Pages deployment and Pages Functions forward `/api` and `/db`; in development
 * Vite proxies the same two paths. So nothing here needs a hostname, `connect-src 'self'` covers
 * every request the application makes, and there is no build-time origin to get wrong. A URL
 * that worked in one of the two places and not the other would be a bug nobody meets until the
 * deploy.
 *
 * @module
 */

import PouchDB from 'pouchdb-browser'
import { type DrawingFetch, isLocalOnlyDatabase, type LocalCache } from '../data/index.js'
import { DOCUMENT_PREFIX } from '../domain/documents/ids.js'
import { SCHEMA_MARKER_PREFIX } from '../domain/documents/schema.js'
import { type AuthMethodsApi, authMethodsApi, probeAuthMethods } from './auth-methods.js'
import { type BillingApi, billingApi } from './billing.js'
import { answeringTestVendors, type CatalogApi, catalogApi } from './catalog.js'
import { ensureDeviceKey } from './db/device-key.js'
import {
  type KeyRecovery,
  localDatabase,
  localProfileCache,
  rawDatabase,
  recheckSchemaOnInboundMarkers,
  refreshKeyStateOnInboundKeys,
  removeLocalDatabases,
} from './db/project-database.js'
import { type EmailSignIn, emailSignIn } from './email-signin.js'
import {
  cachedEscrowKey,
  escrowApi,
  prepareEscrowAtStartup,
  recoverProjectKey,
  sharedDeviceKeyRegistration,
} from './escrow-client.js'
import { type CredentialsLike, type PasskeySignIn, passkeySignIn } from './passkey-signin.js'

import { type PlansApi, plansApi } from './plans.js'
import { type Locale, profileApi, resolveProfileLocale } from './profile.js'
import type { EscrowKeySource } from './project-actions.js'
import { type Project, projectsApi } from './projects.js'
import {
  endServerSessionVia,
  isSessionEnded,
  type SessionDependencies,
  signOut,
} from './session.js'
import { type SignInMethodsApi, signInMethodsApi } from './sign-in-methods.js'
import type { Probe } from './startup.js'
import { type ManagerDependencies, type SyncManager, syncManager } from './sync/manager.js'
import { type RemoteDatabase, remoteProject } from './sync/remote.js'
import { pullOnce, type ReplicatedDoc, type Syncable, type SyncState } from './sync/replication.js'
import {
  accessToken,
  forgetTokens,
  isTokenResponse,
  pouchRefreshTokenStore,
  type RefreshTokenStore,
  rememberAccessToken,
} from './tokens.js'
import { type WaitlistApi, waitlistApi } from './waitlist.js'

/** The API, behind the application's own origin. See the module note. */
export const API_BASE = '/api'

/** CouchDB, likewise: the same-origin proxy, resolved against the page's origin when opened. */
export const COUCH_BASE = '/db'

/**
 * Everything signing out has to reach.
 *
 * The two halves are deliberately assembled here rather than in `session.ts`: that module has to
 * stay loadable outside a browser — which is what lets its tests run in plain Node — so it can
 * hold the *policy* and none of the PouchDB.
 */
export function sessionDependencies(
  fetchImpl: typeof fetch,
  includeLocalCatalogue: boolean,
  store: RefreshTokenStore,
  held: HeldCredentials,
): SessionDependencies {
  return {
    endServerSession: endServerSessionVia(
      API_BASE,
      fetchImpl,
      { read: async () => held.refreshToken, write: async () => {}, clear: async () => {} },
      () => held.bearer,
    ),
    // The catalogue on this device predates accounts and holds whatever was recorded before
    // signing in, so it is kept unless the reader asked otherwise. On a shared machine somebody
    // may well want it gone, which is why the sign-out control asks rather than this deciding
    // (#55). Everything the *account* put on this browser goes either way.
    removeLocalData: () => removeLocalDatabases({ includeLocalCatalogue }),
    forgetTokens,
    forgetRefreshToken: () => store.clear(),
  }
}

/**
 * The credentials the server has to be shown to revoke them.
 *
 * Captured by {@link endSession} before `signOut` starts, because `signOut` discards both
 * locally first (the steps that cannot fail), after which there would be nothing left to send.
 */
export interface HeldCredentials {
  readonly refreshToken?: string | undefined
  readonly bearer?: string | undefined
}

/** What {@link requestTokens} found out. */
export type TokenOutcome =
  | { readonly kind: 'refreshed'; readonly expiresIn: number }
  /** Never signed in on this device, or the handoff was refused. */
  | { readonly kind: 'signed-out' }
  /** A stored refresh token was refused: an authentication failure, not a choice. */
  | { readonly kind: 'ended' }
  /**
   * Network error, timeout, 5xx or an unusable answer. Nothing was discarded.
   *
   * `tokenStored` says whether a refresh token is held on this device. The server being away
   * answers nothing about the session, but the store is this device's own fact — and it is what
   * lets the shell still offer Sign out to a stored session offline (#215). Absent when the
   * exchange failed before the store said anything (the refresher's catch-all).
   */
  | { readonly kind: 'unreachable'; readonly tokenStored?: boolean }

/**
 * Gets an access token, and keeps the refresh token that comes with it.
 *
 * There is no "am I signed in" endpoint and there does not need to be: the exchange is the
 * question. The first call after sign-in has no stored token and authenticates with the httpOnly
 * handoff cookie, which is why `credentials: 'include'` stays; every later call sends the stored
 * refresh token in the body. The server **rotates** it (backend #27, superseding #209): every
 * 200 carries the successor token, and the presented one dies sixty seconds later. A fresh
 * sign-in differs the same way — a handoff that verifies wins over the body token on the server.
 * Either way the answer is written back whenever it differs, which is the complete client rule
 * under rotation.
 *
 * Only a 401 ends anything. Offline, a proxy in the way or a 5xx is **not** an answer and
 * reports `unreachable` without discarding the stored token, because this application works
 * offline and an unwell server must not sign anybody out.
 *
 * @param signal aborted when nobody wants the answer any more (the refresher was stopped, which
 *   is what signing out does). Checked before every side effect, not only passed to `fetch`:
 *   a response already received would otherwise still remember the access token and write the
 *   returned refresh token *after* sign-out cleared both, re-arming a signed-out browser. An
 *   aborted request reports `unreachable` and changes nothing.
 */
export async function requestTokens(
  store: RefreshTokenStore,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<TokenOutcome> {
  // A function, not repeated property reads: TypeScript would narrow `signal.aborted` after the
  // first check and call the later ones impossible, though it can change across every `await`.
  const aborted = (): boolean => signal?.aborted === true
  const stored = await store.read()
  // Every unreachable answer carries whether a token is stored: see the variant's note (#215).
  const unreachable = (): TokenOutcome => ({
    kind: 'unreachable',
    tokenStored: stored !== undefined,
  })
  if (aborted()) return unreachable()
  let response: Response
  try {
    response = await fetchImpl(`${API_BASE}/auth/token`, {
      method: 'POST',
      // The handoff cookie is httpOnly and must be sent on the first call after sign-in.
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(stored === undefined ? {} : { refreshToken: stored }),
      ...(signal === undefined ? {} : { signal }),
    })
  } catch {
    return unreachable()
  }
  if (aborted()) return unreachable()

  if (isSessionEnded(response.status)) {
    if (stored === undefined) return { kind: 'signed-out' }
    await store.clear()
    return { kind: 'ended' }
  }
  if (!response.ok) return unreachable()

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return unreachable()
  }
  // Again after the body: reading it is asynchronous too, and this is the last point before the
  // state changes.
  if (aborted()) return unreachable()

  // A 200 whose body is not a token pair is a server fault, not a session, so it is
  // `unreachable` rather than `signed-out`: the server being unwell must not sign anybody out.
  //
  // Checked by shape, not merely by parsing. Guarding only against JSON that will not parse lets
  // `{}` through, and `rememberAccessToken({})` then stores an undefined token with an expiry of
  // `NaN`, so `accessToken()` reports none while this function reports success.
  if (!isTokenResponse(body)) return unreachable()

  rememberAccessToken(body)
  if (body.refreshToken !== stored) await store.write(body.refreshToken)
  return { kind: 'refreshed', expiresIn: body.expiresIn }
}

/**
 * Starts the sign-in journey.
 *
 * A full-page navigation rather than a fetch, because the destination is Google's consent screen
 * and the return trip sets an httpOnly cookie. Neither can happen inside XHR.
 *
 * @param go injected so a test does not navigate the page it is running in
 */
export function beginSignIn(
  go: (url: string) => void = (url) => window.location.assign(url),
): void {
  go(`${API_BASE}/auth/google`)
}

/**
 * Starts the GitHub sign-in journey — a full-page navigation for the reason `beginSignIn` gives.
 *
 * @param go injected so a test does not navigate the page it is running in
 */
export function beginGitHubSignIn(
  go: (url: string) => void = (url) => window.location.assign(url),
): void {
  go(`${API_BASE}/auth/github`)
}

/**
 * Signs out, and says what went wrong without pretending it did not happen.
 *
 * `signOut` never throws by design — a sign-out that reports an error leaves the user unsure
 * whether they are signed out, and their reasonable next move, closing the tab, leaves them
 * signed in.
 */
export async function endSession(
  includeLocalCatalogue = false,
  fetchImpl: typeof fetch = fetch,
  store: RefreshTokenStore = pouchRefreshTokenStore(localDatabase()),
): Promise<readonly string[]> {
  // Awaited here, before `signOut`, so the order is explicit: `signOut` clears the stored
  // refresh token and the in-memory access token before it asks the server to revoke them. A
  // store that cannot be read means there is nothing to revoke, not a reason to stay signed in.
  const held: HeldCredentials = {
    refreshToken: await store.read().catch(() => undefined),
    bearer: accessToken(),
  }
  return signOut(sessionDependencies(fetchImpl, includeLocalCatalogue, store, held))
}

/**
 * The projects this account has, from the API.
 *
 * The access token goes in an `Authorization` header, which is what the contract declares — see
 * `projects.ts` for why no cookie authenticates these routes.
 */
export function projects(fetchImpl: typeof fetch = fetch): ReturnType<typeof projectsApi> {
  return projectsApi(API_BASE, accessToken, fetchImpl)
}

/** The profile, which carries the locale preference across devices. */
export function profile(fetchImpl: typeof fetch = fetch): ReturnType<typeof profileApi> {
  return profileApi(API_BASE, fetchImpl)
}

/** The waitlist (#224), behind the same API base and access token as the profile. */
export function waitlist(fetchImpl: typeof fetch = fetch): WaitlistApi {
  return waitlistApi(API_BASE, fetchImpl)
}

/** The published plan matrix (#224): public marketing copy, behind the same API base, no token. */
export function plans(fetchImpl: typeof fetch = fetch): PlansApi {
  return plansApi(API_BASE, fetchImpl)
}

/** The Stripe billing calls (#263): the offer, Checkout and the portal. */
export function billing(fetchImpl: typeof fetch = fetch): BillingApi {
  return billingApi(API_BASE, fetchImpl)
}

/** The sign-in methods this deployment serves (piece 2): public, no token, never cached. */
export function authMethods(fetchImpl: typeof fetch = fetch): AuthMethodsApi {
  return authMethodsApi(API_BASE, fetchImpl)
}

/** Whether the API is there, for startup (ADR 0024): `GET /auth/methods`, uncached, bounded. */
export function signInProbe(fetchImpl: typeof fetch = fetch): Promise<Probe> {
  return probeAuthMethods(API_BASE, fetchImpl)
}

/** Email sign-in, wired to the API and this device's refresh-token store. */
export function emailSignInClient(fetchImpl: typeof fetch = fetch): EmailSignIn {
  return emailSignIn(API_BASE, pouchRefreshTokenStore(localDatabase()), fetchImpl)
}

/**
 * Passkey sign-in, wired to the API and this device's refresh-token store.
 *
 * @param credentials `navigator.credentials` by default; injected so a test needs no authenticator
 */
export function passkeyAuth(
  store: RefreshTokenStore = pouchRefreshTokenStore(localDatabase()),
  credentials: CredentialsLike = navigator.credentials,
  fetchImpl: typeof fetch = fetch,
): PasskeySignIn {
  return passkeySignIn(API_BASE, store, credentials, fetchImpl)
}

/** The account's sign-in methods and passkeys, behind the same API base and access token. */
export function signInMethods(fetchImpl: typeof fetch = fetch): SignInMethodsApi {
  return signInMethodsApi(API_BASE, fetchImpl)
}

/**
 * The catalogue lookup: manufacturer and product for a setup code (#227).
 *
 * The same token getter as {@link projects}: a lookup made with no token held answers
 * `signed-out` without a request. A test-vendor code is answered before that, on the device, and
 * is never sent (#238).
 */
export function catalog(fetchImpl: typeof fetch = fetch): CatalogApi {
  return answeringTestVendors(catalogApi(API_BASE, accessToken, fetchImpl))
}

/** The server's copy of a project, through the same-origin CouchDB proxy, with the bearer token. */
function serverCopy(dbName: string): RemoteDatabase {
  return remoteProject(dbName, {
    couchUrl: COUCH_BASE,
    origin: window.location.origin,
    token: accessToken,
    open: (url, options) => new PouchDB(url, { fetch: options.fetch }),
  })
}

/** How long one kept copy's pull may take before it is given up, to be tried on the next list. */
const KEPT_PULL_TIMEOUT_MS = 60_000

/**
 * How long fetching layout drawings may take before it is given up (#143). As long as the kept
 * copy's pull: "Download plans for offline use" may fetch several 2 MiB plans in one pull.
 */
const DRAWING_PULL_TIMEOUT_MS = 60_000

/**
 * Whether a server document belongs in a kept copy (#429): devices — their deletions included —
 * and schema markers, so a newer client's documents still mark the copy read-only to this build
 * (#373). Everything else stays out: the `project` document is the service's and would bring
 * `serverDb` back into a database with no server side, and the `key:*` wraps are the copy's own,
 * copied at the detach — a wrap minted on the server since then is for a device, not this copy.
 */
export function followedByKeptCopy(doc: ReplicatedDoc): boolean {
  return doc._id.startsWith(DOCUMENT_PREFIX.device) || doc._id.startsWith(SCHEMA_MARKER_PREFIX)
}

/**
 * Pulls members' changes from a server project into the copy its owner kept on this device
 * (#429), as `pullKeptChanges` in `local-projects.ts` is handed it.
 *
 * Read-only towards the server: a one-shot `pullOnce` with no checkpoint, so nothing is written
 * there, filtered by {@link followedByKeptCopy}, and bounded in time so a stalled request cannot
 * hold the next list's pass back.
 */
export function pullServerChanges(
  into: PouchDB.Database,
  serverDbName: string,
): Promise<{ pulled: number; failed: number; docIds: readonly string[] }> {
  return pullOnce(into as unknown as Syncable, serverCopy(serverDbName), {
    filter: followedByKeptCopy,
    signal: AbortSignal.timeout(KEPT_PULL_TIMEOUT_MS),
  })
}

/**
 * The on-demand fetch of layout drawings (#143), as the layout repository's `openDrawing` and
 * `fetchDrawings` take it: a one-shot `pullOnce` of exactly these ids from the server copy.
 *
 * The routine pull leaves drawings on the server (`ROUTINE_PULL_SELECTOR`), so this is the only
 * way one arrives. Rejects when the server cannot be reached, and when the pull could not store
 * what it fetched: the repository would otherwise read "not here" as "deleted on another
 * device". A local-only project has no server copy, so there is nothing to fetch and no request.
 *
 * Bounded in time, as the kept copy's pull is: a server that accepts the request and never
 * answers would otherwise hold the view on "Downloading the plan" for good. A pull given up
 * rejects, which the repository reports as `unavailable`.
 *
 * @param timeoutMs the deadline; the default suits a 2 MiB plan on a slow line, and a test
 *   passes its own
 */
export function drawingFetch(
  dbName: string,
  timeoutMs: number = DRAWING_PULL_TIMEOUT_MS,
): DrawingFetch {
  return async (docIds) => {
    if (isLocalOnlyDatabase(dbName)) return
    const { failed } = await pullOnce(
      rawDatabase(dbName) as unknown as Syncable,
      serverCopy(dbName),
      { docIds, signal: AbortSignal.timeout(timeoutMs) },
    )
    if (failed > 0) throw new Error(`${failed} of the fetched drawings could not be stored.`)
  }
}

/**
 * Escrow recovery for a project that opens locked (#304), as `project-database.ts` runs it.
 *
 * Bound here because this is where the API base, the token and the remote CouchDB meet:
 * "reachable" is online **and** signed in (`navigator.onLine` is trusted only to say offline,
 * `connectivity.ts`), and the pull is a one-shot `pullOnce` from the server copy. A local-only
 * database has no server copy and no escrow to ask, so it answers `false` without a request.
 */
export function keyRecovery(fetchImpl: typeof fetch = fetch): KeyRecovery {
  const api = escrowApi(API_BASE, accessToken, fetchImpl)
  return (dbName, database) => {
    if (isLocalOnlyDatabase(dbName)) return Promise.resolve(false)
    return recoverProjectKey(database, {
      api,
      pull: () => pullOnce(database as unknown as Syncable, serverCopy(dbName)),
      reachable: () => navigator.onLine !== false && accessToken() !== undefined,
      keyring: { deviceKey: ensureDeviceKey, now: () => new Date().toISOString() },
      ensureRegistered: deviceKeyRegistration(fetchImpl),
    })
  }
}

/** One shared registration per `fetch`, so the startup pair and recovery reach the same one. */
const registrations = new WeakMap<typeof fetch, () => Promise<void>>()

/**
 * The device key registration the startup pair and escrow recovery share (#304 review): on a
 * brand-new device's first sign-in a locked open must wait on the startup `PUT`, not race it.
 * Keyed by `fetch` so the application — which passes the global to both — gets one, and a test
 * handing in its own stub gets its own.
 */
function deviceKeyRegistration(fetchImpl: typeof fetch): () => Promise<void> {
  let registration = registrations.get(fetchImpl)
  if (registration === undefined) {
    registration = sharedDeviceKeyRegistration(
      escrowApi(API_BASE, accessToken, fetchImpl),
      ensureDeviceKey,
      accessToken,
    )
    registrations.set(fetchImpl, registration)
  }
  return registration
}

/**
 * Replication for whichever projects are handed to it.
 *
 * This is the one place PouchDB meets the sync modules. `sync/replication.ts` and
 * `sync/manager.ts` deliberately declare the slivers of PouchDB they use as their own interfaces
 * rather than importing it, which is what lets their tests run without a database — so something
 * has to supply the real thing, and this is it.
 */
export function projectSync(
  onState?: (projectId: string, state: SyncState) => void,
  onIncoming?: (projectId: string) => void,
): SyncManager {
  return syncManager({
    // `as unknown as` because `sync/replication.ts` declares only the sliver of PouchDB it
    // uses - which is what lets its tests run without a database - and a structural match
    // against PouchDB's much larger surface is not something TypeScript will infer.
    // The memoised handle, not a second `new PouchDB(dbName)`: two handles on one store fire
    // every change feed twice.
    local: (dbName) => rawDatabase(dbName) as unknown as ReturnType<ManagerDependencies['local']>,
    remote: serverCopy,
    // Before the view notification, on both inbound paths: an inbound `key:*` document means
    // the database's memoised key state (#302) is stale, and the re-read `onIncoming` triggers
    // must already decrypt with the fresh one.
    // And a `schema:*` marker means a newer client has written here (#373): the views must
    // drop their editing controls and the shell offer the update.
    onInboundDocs: (dbName, docIds) => {
      refreshKeyStateOnInboundKeys(dbName, docIds)
      recheckSchemaOnInboundMarkers(dbName, docIds)
    },
    ...(onState === undefined ? {} : { onState }),
    ...(onIncoming === undefined ? {} : { onIncoming }),
  })
}

/**
 * The encryption startup pair (#301): ensure this browser's device key is registered
 * (`PUT /profile/devicekeys`) and the escrow public key cached in `mm-local` (`GET /escrowkey`).
 *
 * Never throws and never blocks anything — see `escrow-client.ts` for the posture. A 404 from
 * the escrow endpoint is the feature being off server-side, which is the expected state until
 * the backend rollout.
 *
 * @param cache the `mm-local` cache to write the escrow key into; the shell passes its own so
 *   tests hand it an isolated one
 */
export function prepareEscrow(
  cache: LocalCache = localProfileCache(),
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  return prepareEscrowAtStartup({
    api: escrowApi(API_BASE, accessToken, fetchImpl),
    cache,
    deviceKey: ensureDeviceKey,
    register: deviceKeyRegistration(fetchImpl),
  })
}

/**
 * Where promoting finds the escrow public key (#305): the copy the startup pair cached in
 * `mm-local`, and `GET /escrowkey` when there is none — provisioning is online, so the fetch is
 * the fallback offline creation never had.
 */
export function provisioningEscrowKey(fetchImpl: typeof fetch = fetch): EscrowKeySource {
  return {
    cached: () => cachedEscrowKey(localProfileCache()),
    fetch: () => escrowApi(API_BASE, accessToken, fetchImpl).fetchEscrowKey(),
  }
}

/**
 * Follows the locale the profile carries, so a preference set on a phone reaches a laptop.
 *
 * Returns the cached answer immediately and corrects it when the server replies, which is what
 * keeps the first render right rather than corrected a moment later. Never throws: a profile
 * that cannot be read is a reason to keep the local preference, not a reason to fail.
 *
 * @param onCached called once the server's profile is in the cache, so the shell re-reads the
 *   email and plan it shows — one `GET /profile` serves both.
 */
export async function followProfileLocale(
  onChange: (locale: Locale) => void,
  onCached?: () => void,
  fetchImpl: typeof fetch = fetch,
): Promise<Locale | undefined> {
  try {
    return await resolveProfileLocale(
      profile(fetchImpl),
      localProfileCache(),
      onChange,
      undefined,
      onCached,
    )
  } catch {
    return undefined
  }
}

/** What replication needs to know about one project. */
export type ReplicatingProject = Pick<Project, 'projectId' | 'dbName'>
