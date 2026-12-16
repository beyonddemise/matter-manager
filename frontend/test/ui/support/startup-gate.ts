import type { StartupGate } from '../../../src/ui/app-shell.js'
import type { Probe } from '../../../src/ui/startup.js'

/**
 * A startup gate that opens the application as it did before ADR 0024: no token stored, and a
 * deployment without a sign-in method (the probe's 404). For shell tests about something other
 * than startup, whose session comes from a refresher stub. Without it the shell would read the
 * browser's real `mm-local` and ask the test server's `/api/auth/methods`.
 */
export function openGate(): StartupGate {
  return gate({ kind: 'no-sign-in' })
}

/**
 * A startup gate with a stored token (or none) and a fixed probe answer, for the startup tests.
 *
 * @param probe what `GET /auth/methods` answers, every time it is asked
 * @param token the stored refresh token, or `undefined` for none
 */
export function gate(
  probe: Probe,
  token?: string,
  now = 1_800_000_000,
): StartupGate & {
  readonly probes: () => number
} {
  let probes = 0
  return {
    readRefreshToken: async () => token,
    probe: async () => {
      probes += 1
      return probe
    },
    now: () => now,
    probes: () => probes,
  }
}

/** A refresh token valid (or expired) at the gates' clock, naming `email`. */
export function refreshToken(valid: boolean, email = 'ada@example.com'): string {
  const encode = (value: object) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const exp = valid ? 1_800_000_000 + 3600 : 1_800_000_000 - 86_400
  return `${encode({ alg: 'RS256' })}.${encode({ exp, sub: 'google|ada', email })}.sig`
}
