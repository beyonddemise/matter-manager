/**
 * Session-first startup (ADR 0024): who this browser belongs to, and what to show before
 * anything else.
 *
 * **Pure decisions, no I/O.** The shell gathers the facts (the stored refresh token, the cached
 * profile, the index) and the answers (the refresher's first outcome, the methods probe), and
 * this module says what they mean. Kept apart so every row of the ADR's table is a plain test.
 *
 * **The token is read, never trusted.** The refresh token is a JWT whose payload is decoded here
 * without its signature being checked. That is enough to tell the interface whether a session
 * is worth trying and whose data this is; it decides nothing on the server, where the answer to
 * `POST /auth/token` always wins: a backend restart ends every session whatever `exp` says.
 *
 * @module
 */

import type { AuthMethods } from './auth-methods.js'
import type { TokenOutcome } from './composition.js'
import type { RefreshTokenStore } from './tokens.js'

/**
 * How far past `exp` a token still counts as valid, in seconds.
 *
 * The margin leans towards *valid*, deliberately. A device clock running fast would otherwise
 * call a good token expired and skip a refresh that would have worked, sending the person to
 * sign in for nothing. A clock running slow costs only one refused call, which the server's
 * answer then corrects.
 */
export const CLOCK_SKEW_SECONDS = 120

/** What the client reads from a refresh token's payload. Every field is optional: none is trusted. */
export interface RefreshClaims {
  readonly exp?: number
  readonly sub?: string
  readonly email?: string
  readonly name?: string
}

/**
 * The payload of a JWT, or `undefined` when the value is not one.
 *
 * Base64url, then UTF-8: a name like "Jörg" is multi-byte, and `atob` alone would return its
 * bytes as Latin-1 characters.
 */
export function decodeRefreshClaims(token: string): RefreshClaims | undefined {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[1] === undefined) return undefined
  let body: unknown
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))
    body = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))))
  } catch {
    return undefined
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const claims = body as Record<string, unknown>
  const text = (key: string) =>
    typeof claims[key] === 'string' && claims[key] !== '' ? { [key]: claims[key] } : {}
  return {
    ...(typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? { exp: claims.exp } : {}),
    ...text('sub'),
    ...text('email'),
    ...text('name'),
  }
}

/** The three startup states of the stored refresh token (ADR 0024). */
export type TokenState = 'none' | 'expired' | 'valid'

/**
 * The state of the stored token at `nowSeconds`.
 *
 * A token that will not decode, or carries no `exp`, is **expired**, not none: somebody was
 * signed in here, and that is what decides whether this browser is known.
 */
export function tokenStateOf(token: string | undefined, nowSeconds: number): TokenState {
  if (token === undefined) return 'none'
  const exp = decodeRefreshClaims(token)?.exp
  if (exp === undefined) return 'expired'
  return nowSeconds <= exp + CLOCK_SKEW_SECONDS ? 'valid' : 'expired'
}

/**
 * Who this browser belongs to. Every field may be missing: `{}` is a browser that is **known
 * but anonymous** (a token is stored that names nobody), which still opens on its local data.
 */
export interface KnownUser {
  readonly sub?: string
  readonly email?: string
  readonly name?: string
}

/** Where the known user can come from, in the order they are believed. */
export interface KnownUserSources {
  /** The stored refresh token, if any. */
  readonly token?: string | undefined
  /** The cached profile, if any. */
  readonly profile?: { readonly sub: string; readonly email?: string; readonly name?: string }
  /** The `account` of every index entry that has one. */
  readonly indexAccounts: readonly string[]
}

/**
 * The known user: the token's claims first, then the cached profile, then an index account.
 * `undefined` when none of them exists, which is the only browser startup may block.
 *
 * The token comes first because it is the freshest: the cached profile is the previous token's
 * when somebody else signed in since, and an index account is only a `sub`.
 */
export function knownUserOf(sources: KnownUserSources): KnownUser | undefined {
  if (sources.token !== undefined) {
    const claims = decodeRefreshClaims(sources.token)
    if (claims?.sub !== undefined) {
      const { exp: _exp, ...identity } = claims
      return identity
    }
  }
  if (sources.profile !== undefined) {
    const { sub, email, name } = sources.profile
    return {
      sub,
      ...(email === undefined ? {} : { email }),
      ...(name === undefined ? {} : { name }),
    }
  }
  const account = sources.indexAccounts[0]
  if (account !== undefined) return { sub: account }
  return sources.token === undefined ? undefined : {}
}

/** Everything startup decides from that is on this device. */
export interface StartupFacts {
  readonly token: TokenState
  readonly user: KnownUser | undefined
  /**
   * Local data from signed-out use: a local-only project nobody's account put in the index, or
   * the old catalogue holding something the person made. Opens like a known user (never block).
   */
  readonly legacyData: boolean
}

/** What `GET /auth/methods` said about the API: see `probeAuthMethods`. */
export type Probe =
  | { readonly kind: 'reachable'; readonly methods: AuthMethods }
  /** A 404: this deployment has no sign-in method, so there is nothing to gate on. */
  | { readonly kind: 'no-sign-in' }
  /** The API's 429: it answered, and will help again in a moment. */
  | { readonly kind: 'busy' }
  /** Any other 4xx with the API's marker: it answered, and will not help until fixed. */
  | { readonly kind: 'unavailable'; readonly status: number }
  /** A network error, a timeout, a 5xx, or an answer that is not the API's (a captive portal). */
  | { readonly kind: 'unreachable' }

/**
 * What the shell shows: one value, never a set of booleans that can disagree.
 *
 * - `deciding`: nobody is known and nothing has answered yet. Nothing renders but a spinner.
 * - `open`: the application, on local data. `pending` is "Offline · sign-in pending" in the
 *   status bar; `prompt` is a non-blocking callout asking the person to sign in.
 *   `unavailable` is the API's status when sign-in cannot work on this server for now: a
 *   notice instead of a prompt.
 * - `sign-in`: the sign-in screen, and nothing else. `busy` swaps the methods for a retry;
 *   `unavailable` swaps them for the reason, with no retry, since retrying cannot help.
 * - `sign-in-once`: offline, and nobody is known: "Sign in once while online to start".
 */
export type Startup =
  | { readonly kind: 'deciding' }
  | {
      readonly kind: 'open'
      readonly pending: boolean
      readonly prompt: boolean
      readonly unavailable?: number
    }
  | { readonly kind: 'sign-in'; readonly busy: boolean; readonly unavailable?: number }
  | { readonly kind: 'sign-in-once' }

const OPEN: Startup = { kind: 'open', pending: false, prompt: false }

/** Whether this browser knows somebody (a user, or legacy data), and so opens without waiting. */
export function knowsSomeone(facts: StartupFacts): boolean {
  return facts.user !== undefined || facts.legacyData
}

/** The first thing to show, from the facts alone: a browser that knows its user is never held. */
export function initialStartup(facts: StartupFacts): Startup {
  return knowsSomeone(facts) ? OPEN : { kind: 'deciding' }
}

/**
 * What the methods probe means for a token that is not valid (none, or expired by `exp`).
 *
 * - Reachable: sign-in, unless the only thing here is legacy data with nobody known, which opens
 *   and prompts: at first sign-in that data becomes the account's.
 * - Busy: reachable too. A browser that opens anyway gets a prompt (the header's Sign in works
 *   once the service lets it); an unknown one gets the screen with a retry.
 * - Unavailable: the API refuses for a reason a retry cannot fix. Open with a notice, or show
 *   the reason in place of the methods; nothing asks again by itself.
 * - Unreachable: open as "sign-in pending", or ask to sign in once while online.
 * - No sign-in method: open, as every deployment did before accounts.
 */
export function afterProbe(facts: StartupFacts, probe: Probe): Startup {
  switch (probe.kind) {
    case 'no-sign-in':
      return OPEN
    case 'reachable':
      return facts.user === undefined && facts.legacyData
        ? { kind: 'open', pending: false, prompt: true }
        : { kind: 'sign-in', busy: false }
    case 'busy':
      return knowsSomeone(facts)
        ? { kind: 'open', pending: false, prompt: true }
        : { kind: 'sign-in', busy: true }
    case 'unavailable':
      return knowsSomeone(facts)
        ? { kind: 'open', pending: false, prompt: false, unavailable: probe.status }
        : { kind: 'sign-in', busy: false, unavailable: probe.status }
    case 'unreachable':
      return knowsSomeone(facts)
        ? { kind: 'open', pending: true, prompt: false }
        : { kind: 'sign-in-once' }
  }
}

/**
 * What the first refresh answer means for a token that is valid by `exp`. Its answer is also
 * the reachability check, so it always runs.
 *
 * `undefined` for `signed-out`: the token went between being read and being presented (another
 * tab signed out), so the probe decides, as it does for no token at all.
 */
export function afterRefresh(outcome: TokenOutcome): Startup | undefined {
  switch (outcome.kind) {
    case 'refreshed':
    case 'unreachable':
      return OPEN
    case 'ended':
      return { kind: 'sign-in', busy: false }
    case 'signed-out':
      return undefined
  }
}

/**
 * The token store as the refresher should see it: an expired token is not presented.
 *
 * Presenting it could only be refused, and the refusal clears it, taking the known user's name
 * with it. Withheld, the exchange sends an empty body, which is still the handoff exchange that
 * completes a Google or GitHub sign-in (the httpOnly cookie travels either way). A token written
 * by that exchange is valid, so it is presented from then on. Writes and clears pass through.
 *
 * @param now the clock in seconds, injected for tests
 */
export function presentableTokenStore(
  store: RefreshTokenStore,
  now: () => number = () => Math.floor(Date.now() / 1000),
): RefreshTokenStore {
  return {
    async read() {
      const token = await store.read()
      return tokenStateOf(token, now()) === 'valid' ? token : undefined
    },
    write: (token) => store.write(token),
    clear: () => store.clear(),
  }
}
