import { describe, expect, it } from 'vitest'
import {
  compareHeaders,
  comparePolicy,
  formatFindings,
} from '../../../scripts/lib/live-headers.mjs'

/**
 * The comparison behind `npm run check:live-csp` (#148): what `_headers` says for `/*` against
 * what the deployment serves. The script itself fetches production and runs by hand; these
 * cases are the part that can be checked without a network.
 */

const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' data:; frame-ancestors 'none'"

describe('comparing a served policy with the one in _headers', () => {
  it('finds nothing when they are the same', () => {
    expect(comparePolicy(POLICY, POLICY)).toEqual([])
  })

  it('finds nothing when only the order differs, of directives or of sources', () => {
    const reordered =
      "frame-ancestors 'none'; connect-src data: 'self'; style-src 'unsafe-inline' 'self'; script-src 'self'; default-src 'none'"
    expect(comparePolicy(POLICY, reordered)).toEqual([])
  })

  it('finds nothing for spacing, a trailing semicolon or the case of a directive name', () => {
    const loose = `  ${POLICY.replace('script-src', 'SCRIPT-SRC').replaceAll('; ', ' ;   ')} ;`
    expect(comparePolicy(POLICY, loose)).toEqual([])
  })

  it('names a directive the deployment does not serve', () => {
    const served = POLICY.replace("; frame-ancestors 'none'", '')
    expect(comparePolicy(POLICY, served)).toEqual([
      {
        kind: 'directive-missing',
        header: 'Content-Security-Policy',
        directive: 'frame-ancestors',
        expected: ["'none'"],
      },
    ])
  })

  it('names a directive the deployment adds', () => {
    expect(comparePolicy(POLICY, `${POLICY}; upgrade-insecure-requests`)).toEqual([
      {
        kind: 'directive-extra',
        header: 'Content-Security-Policy',
        directive: 'upgrade-insecure-requests',
        served: [],
      },
    ])
  })

  it('names a source the deployment adds to a directive', () => {
    const served = POLICY.replace(
      "connect-src 'self' data:",
      "connect-src 'self' data: https://x.test",
    )
    expect(comparePolicy(POLICY, served)).toEqual([
      {
        kind: 'sources-differ',
        header: 'Content-Security-Policy',
        directive: 'connect-src',
        missing: [],
        extra: ['https://x.test'],
      },
    ])
  })

  it('names a source the deployment leaves out', () => {
    const served = POLICY.replace("connect-src 'self' data:", "connect-src 'self'")
    expect(comparePolicy(POLICY, served)).toEqual([
      {
        kind: 'sources-differ',
        header: 'Content-Security-Policy',
        directive: 'connect-src',
        missing: ['data:'],
        extra: [],
      },
    ])
  })

  it('reads a repeated directive as browsers do, first copy wins, and names the repeat', () => {
    // CSP3: a repeated directive is ignored. Read last-wins, this served policy would compare
    // equal to `_headers` while browsers enforce `script-src 'unsafe-eval'`.
    const served = `script-src 'unsafe-eval'; ${POLICY}`
    expect(comparePolicy(POLICY, served)).toEqual([
      {
        kind: 'sources-differ',
        header: 'Content-Security-Policy',
        directive: 'script-src',
        missing: ["'self'"],
        extra: ["'unsafe-eval'"],
      },
      { kind: 'directive-duplicate', header: 'Content-Security-Policy', directive: 'script-src' },
    ])
  })

  it('reports a policy that is not served at all', () => {
    expect(comparePolicy(POLICY, null)).toEqual([
      { kind: 'header-missing', header: 'Content-Security-Policy', expected: POLICY },
    ])
  })
})

describe('comparing the other headers _headers sets', () => {
  const expected = new Map([
    ['x-content-type-options', 'nosniff'],
    ['x-frame-options', 'DENY'],
    ['content-security-policy', POLICY],
  ])
  const served = (values: Record<string, string>) => ({
    get: (name: string) => values[name.toLowerCase()] ?? null,
  })

  it('finds nothing when every header is served as written', () => {
    const all = Object.fromEntries(expected)
    expect(compareHeaders(expected, served(all))).toEqual([])
  })

  it('reads a header value without regard to case', () => {
    const all = { ...Object.fromEntries(expected), 'x-frame-options': 'deny' }
    expect(compareHeaders(expected, served(all))).toEqual([])
  })

  it('names a header that is missing, one that differs, and the policy by directive', () => {
    const findings = compareHeaders(
      expected,
      served({
        'x-frame-options': 'SAMEORIGIN',
        'content-security-policy': POLICY.replace("; frame-ancestors 'none'", ''),
      }),
    )
    expect(findings).toEqual([
      { kind: 'header-missing', header: 'X-Content-Type-Options', expected: 'nosniff' },
      { kind: 'value-differs', header: 'X-Frame-Options', expected: 'DENY', served: 'SAMEORIGIN' },
      {
        kind: 'directive-missing',
        header: 'Content-Security-Policy',
        directive: 'frame-ancestors',
        expected: ["'none'"],
      },
    ])
  })
})

describe('the printed diff', () => {
  it('says what is missing with a minus and what is extra with a plus, per header', () => {
    const lines = formatFindings([
      { kind: 'header-missing', header: 'X-Content-Type-Options', expected: 'nosniff' },
      { kind: 'value-differs', header: 'X-Frame-Options', expected: 'DENY', served: 'SAMEORIGIN' },
      {
        kind: 'directive-missing',
        header: 'Content-Security-Policy',
        directive: 'frame-ancestors',
        expected: ["'none'"],
      },
      {
        kind: 'sources-differ',
        header: 'Content-Security-Policy',
        directive: 'connect-src',
        missing: ['data:'],
        extra: ['https://x.test'],
      },
      {
        kind: 'directive-extra',
        header: 'Content-Security-Policy',
        directive: 'upgrade-insecure-requests',
        served: [],
      },
      { kind: 'directive-duplicate', header: 'Content-Security-Policy', directive: 'script-src' },
    ])
    expect(lines).toEqual([
      'X-Content-Type-Options',
      '  - not served (expected: nosniff)',
      'X-Frame-Options',
      '  - DENY',
      '  + SAMEORIGIN',
      'Content-Security-Policy',
      "  - frame-ancestors 'none'",
      '  - connect-src data:',
      '  + connect-src https://x.test',
      '  + upgrade-insecure-requests',
      '  + script-src served more than once (browsers enforce the first)',
    ])
  })
})
