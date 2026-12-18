/**
 * The CouchDB access token, for as long as this tab lives, and the refresh token that replaces it.
 *
 * **The access token is in memory, and nowhere else.** It is the credential the page has to put
 * in an `Authorization` header, so any script on this origin could read it; kept in a variable
 * it dies with the tab, and its five-minute life bounds what a copy is worth. See
 * `docs/tasks/todo-41.md`.
 *
 * **The refresh token is the exception, by explicit decision.** It lives in `mm-local` as a
 * `_local/` document so a reload can get a new access token without signing in again. That makes
 * it readable by any script on this origin, which is the trade-off the spec's "The trade-off of a
 * body token" accepts and bounds: it is never replicated, it is **rotated on every refresh**
 * (backend #27 superseded #209; a stolen copy dies one grace window after the next refresh),
 * and sign-out revokes it on the server and removes it here. The httpOnly cookies cannot do this job because
 * the page must be able to present the token itself, in a request body.
 *
 * The test that watches web storage stays: `localStorage` and `sessionStorage` still receive
 * nothing, and the only persistent copy is the one {@link pouchRefreshTokenStore} writes.
 *
 * @module
 */

import { localCache } from '../data/local-cache.js'

/**
 * How long before its stated expiry a token stops being offered, in seconds.
 *
 * A token with two seconds left is not worth sending: the request may arrive after it has died,
 * and the resulting 401 looks like a server problem rather than an expiry. Thirty seconds is
 * comfortably longer than a slow request and far shorter than the token's life.
 */
export const EXPIRY_MARGIN_SECONDS = 30

/** What `POST /auth/token` answers with. */
export interface AccessTokenResponse {
  readonly accessToken: string
  /** Seconds until expiry, as the contract defines it. */
  readonly expiresIn: number
}

/** What `POST /auth/token` answers with: the access token and the refresh token that replaces it. */
export interface TokenResponse extends AccessTokenResponse {
  readonly refreshToken: string
}

/**
 * Whether a parsed response really is a token pair: an access token and a refresh token.
 *
 * This is the trust boundary: the rest of this module holds a token for the application and is
 * entitled to assume it was given one. Something has to make that true, and the place where a
 * response becomes a value is it. Exported here, beside the type it guards, because two flows
 * now receive this body — the token exchange in `composition.ts` and the email-code verify.
 */
export function isTokenResponse(body: unknown): body is TokenResponse {
  if (typeof body !== 'object' || body === null) return false
  const { accessToken: token, expiresIn, refreshToken } = body as Partial<TokenResponse>

  // Likewise for the refresh token: without one the next reload could not sign in again.
  if (typeof refreshToken !== 'string' || refreshToken === '') return false

  // An empty token is not a token: it would be sent as `Authorization: Bearer `, refused, and
  // reported as an expiry - sending the user round a sign-in loop that cannot help them.
  if (typeof token !== 'string' || token === '') return false

  // `Number.isFinite` rather than a type check alone. `expiresIn` becomes `now() + expiresIn`,
  // so a NaN or an Infinity there is an expiry that either never passes or has already passed,
  // and both are worse than having no token at all.
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn)) return false

  // Against the margin, not against zero. `accessToken()` withholds a token with less than
  // `EXPIRY_MARGIN_SECONDS` left - a token that may die in flight produces a 401 that looks like
  // a server fault rather than an expiry - so anything at or below the margin is a token this
  // application will never send. Storing one and reporting `signed-in` would be the same
  // divergence as believing an empty body: a session that says yes and a token that says no.
  //
  // Derived from the constant rather than repeating 30, so the two cannot drift apart.
  return expiresIn > EXPIRY_MARGIN_SECONDS
}

/**
 * Where the refresh token is kept between visits.
 *
 * An interface so the exchange in `composition.ts` can be tested without a database.
 */
export interface RefreshTokenStore {
  /** The stored token, or `undefined` when none is held or the store cannot be read. */
  read(): Promise<string | undefined>
  /**
   * Replaces the stored token. Called when an exchange returns a different one — after a fresh
   * sign-in, and on every refresh since rotation landed (backend #27): each 200 carries the
   * successor token, and the presented one dies 60 seconds later. Not storing the answer would
   * sign the user out one grace window after the next refresh.
   */
  write(token: string): Promise<void>
  /** Removes the stored token; a no-op when there is none. */
  clear(): Promise<void>
}

/** The system clock, in whole seconds — the unit JWTs and the contract both use. */
const systemClock = (): number => Math.floor(Date.now() / 1000)

let held: { readonly token: string; readonly expiresAt: number } | undefined

/**
 * Keeps a freshly minted token.
 *
 * Stores the moment it expires rather than the duration it was granted for, because the
 * duration stops being true the instant it is recorded.
 *
 * @param now the clock, injected so tests do not have to wait
 */
export function rememberAccessToken(
  response: AccessTokenResponse,
  now: () => number = systemClock,
): void {
  held = { token: response.accessToken, expiresAt: now() + response.expiresIn }
}

/**
 * The token to send, or `undefined` if there is none worth sending.
 *
 * An expired token is reported as absent rather than as an error: needing a new one is the
 * ordinary state of affairs, and the caller's response — fetch another — is the same whether
 * this tab never had one or had one that ran out.
 */
export function accessToken(now: () => number = systemClock): string | undefined {
  if (held === undefined) return undefined
  return now() < held.expiresAt - EXPIRY_MARGIN_SECONDS ? held.token : undefined
}

/**
 * Discards the token.
 *
 * Called by **both** signing out and expiring, which are otherwise nothing alike — this is the
 * one step they share, and the only one that cannot fail. See `session.ts`.
 */
export function forgetTokens(): void {
  held = undefined
}

/**
 * The stored refresh token, read strictly: `undefined` only when none is stored, and a store that
 * fails rejects (#391).
 *
 * Why beside {@link pouchRefreshTokenStore}'s forgiving `read`: that one answers a failure as "no
 * token", right for a refresher that then simply asks to sign in. Whether this device is signed
 * in decides which local projects are listed, though, and a passing IndexedDB failure read as
 * signed out would hide every stamped project and replace the open one with a fallback for good.
 * Callers that decide visibility treat a rejection as "unknown" instead.
 *
 * @param db the database holding `_local/refresh-token` (`mm-local`)
 */
export async function readStoredRefreshToken(db: PouchDB.Database): Promise<string | undefined> {
  try {
    return ((await db.get(REFRESH_TOKEN_ID)) as unknown as { token?: string }).token
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined
    throw error
  }
}

/** Where the refresh token is kept: a `_local/` document, never replicated. */
const REFRESH_TOKEN_ID = '_local/refresh-token'

/**
 * Keeps the refresh token in a `_local/` document of the given database.
 *
 * `_local/` documents are never replicated, so the token stays on this device even if `mm-local`
 * were ever given a remote counterpart; sign-out removes it explicitly and also destroys the
 * whole database.
 *
 * `clear` treats only a 404 as success. `read` swallows errors on purpose: an unreadable store is
 * indistinguishable from a first visit for the caller, and the worst outcome is a sign-in prompt,
 * never a wrongly kept session.
 */
export function pouchRefreshTokenStore(db: PouchDB.Database): RefreshTokenStore {
  const id = REFRESH_TOKEN_ID
  return {
    async read() {
      try {
        return ((await db.get(id)) as unknown as { token?: string }).token
      } catch {
        return undefined
      }
    },
    async write(token) {
      let existing: { _rev: string; token?: string } | undefined
      try {
        existing = (await db.get(id)) as unknown as { _rev: string; token?: string }
      } catch {
        existing = undefined
      }
      // A different token is a new sign-in, and maybe somebody else's: an expired session keeps
      // local data. The cached profile is the old token's, and read in the window before the new
      // one is fetched it would stamp and filter the newcomer's projects as the previous
      // account's. Forgotten first, so the new token never sits beside it. Every way in stores
      // a token here - email, passkey, and the Google and GitHub redirects through the first
      // exchange - so this one place covers them all. A refresh stores the same token (#209), so
      // nothing is forgotten then. A cache that refuses does not stop the sign-in.
      if (existing?.token !== token) {
        await localCache(db)
          .clearProfile()
          .catch(() => undefined)
      }
      const rev = existing?._rev
      await db.put({ _id: id, ...(rev === undefined ? {} : { _rev: rev }), token } as never)
    },
    async clear() {
      try {
        await db.remove(await db.get(id))
      } catch (error) {
        // Only "not there" means already gone. Anything else leaves a live credential on this
        // device, so it is rethrown for `signOut` to report rather than swallowed.
        if ((error as { status?: number }).status !== 404) throw error
      }
    },
  }
}
