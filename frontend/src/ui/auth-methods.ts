/**
 * What this deployment can sign in with, asked of `GET /auth/methods`.
 *
 * `read` never throws: every failure — an older API without the endpoint, a proxy error page,
 * a dead network — leaves the caller with the same move (fall back to the optimistic chooser),
 * so one `undefined` says it all, the `plans.ts` argument. There is deliberately no cache
 * document: a chooser shown offline cannot sign in whatever it offers, so a cached answer
 * would only ever advertise buttons that cannot work. An absent `passkeys` field indicates an
 * older API and is read as `false`.
 */

import type { Probe } from './startup.js'

export interface AuthMethods {
  readonly google: boolean
  readonly github: boolean
  readonly email: boolean
  readonly passkeys: boolean
}

/** Checked by shape at the trust boundary, as `isPlanMatrix` is. */
export function isAuthMethods(body: unknown): body is AuthMethods {
  if (typeof body !== 'object' || body === null) return false
  const value = body as Record<string, unknown>
  return (
    typeof value.google === 'boolean' &&
    typeof value.github === 'boolean' &&
    typeof value.email === 'boolean' &&
    (value.passkeys === undefined || typeof value.passkeys === 'boolean')
  )
}

export interface AuthMethodsApi {
  /** The deployment's sign-in methods, or `undefined` when there is no readable answer. */
  read(): Promise<AuthMethods | undefined>
}

export function authMethodsApi(baseUrl: string, fetchImpl: typeof fetch = fetch): AuthMethodsApi {
  const base = baseUrl.replace(/\/+$/, '')
  return {
    async read(): Promise<AuthMethods | undefined> {
      let body: unknown
      try {
        const response = await fetchImpl(`${base}/auth/methods`, {
          headers: { accept: 'application/json' },
        })
        if (!response.ok) return undefined
        body = await response.json()
      } catch {
        return undefined
      }
      return isAuthMethods(body) ? { ...body, passkeys: body.passkeys ?? false } : undefined
    },
  }
}

/**
 * How long startup waits for `/auth/methods` before calling the API unreachable, in
 * milliseconds. Short, because a browser nobody is known on shows only a spinner meanwhile; long
 * enough for one request over a poor mobile connection.
 */
export const PROBE_TIMEOUT_MS = 5000

/**
 * Asks `GET /auth/methods` whether the API is there, for startup (ADR 0024). Never throws.
 *
 * Unlike {@link AuthMethodsApi.read}, the answer is told apart, because each one means something
 * different for the gate. **"Online" means the API answered**: `navigator.onLine` says online
 * behind a captive portal or during an outage, and a gate trusting it would loop the person on
 * a sign-in that cannot work.
 *
 * - `cache: 'no-store'`: the response is cacheable for 300 s, and a cached one would say
 *   "reachable" while offline.
 * - A 2xx counts only with the API's JSON. A captive portal answers 200 with its own page.
 * - A 4xx is the API's answer only with the API's marker ({@link isApiRefusal}); anything else
 *   is somebody else answering (a proxy, a portal) and counts as unreachable. Marked: a 404 is
 *   the backend's feature gate (no sign-in method on this deployment), a 429 the `/auth/*`
 *   limiter (temporary), any other status persistent (`unavailable`).
 */
export async function probeAuthMethods(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<Probe> {
  const base = baseUrl.replace(/\/+$/, '')
  const timeout = AbortSignal.timeout(timeoutMs)
  // Raced as well as signalled, as `endServerSessionVia` does: an implementation that ignores
  // the signal must not hold startup for ever.
  const timedOut = new Promise<undefined>((resolve) => {
    timeout.addEventListener('abort', () => resolve(undefined), { once: true })
  })
  try {
    const response = await Promise.race([
      fetchImpl(`${base}/auth/methods`, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: timeout,
      }),
      timedOut,
    ])
    if (response === undefined) return { kind: 'unreachable' }
    if (response.status >= 400 && response.status < 500) {
      const body: unknown = await Promise.race([response.json().catch(() => undefined), timedOut])
      if (!isApiRefusal(response, body)) return { kind: 'unreachable' }
      if (response.status === 404) return { kind: 'no-sign-in' }
      if (response.status === 429) return { kind: 'busy' }
      return { kind: 'unavailable', status: response.status }
    }
    if (!response.ok) return { kind: 'unreachable' }
    const body: unknown = await Promise.race([response.json(), timedOut])
    return isAuthMethods(body)
      ? { kind: 'reachable', methods: { ...body, passkeys: body.passkeys ?? false } }
      : { kind: 'unreachable' }
  } catch {
    return { kind: 'unreachable' }
  }
}

/**
 * Whether a 4xx carries the API's marker, and so is the API answering rather than something in
 * front of it. Two shapes: `application/problem+json` whose body repeats the response's
 * `status` (every refusal the backend writes, its feature gate's 404 included), or the rate
 * limiter's plain `{"error":"too many requests"}` on a 429.
 */
function isApiRefusal(response: Response, body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false
  const fields = body as Record<string, unknown>
  const type = response.headers.get('content-type') ?? ''
  if (type.includes('application/problem+json')) return fields.status === response.status
  return response.status === 429 && fields.error === 'too many requests'
}
