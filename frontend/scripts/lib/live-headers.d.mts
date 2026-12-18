/** Types for `live-headers.mjs`, so the TypeScript tests can import it. */

/** One way a served header differs from what `_headers` says. */
export type Finding =
  | { readonly kind: 'header-missing'; readonly header: string; readonly expected: string }
  | {
      readonly kind: 'value-differs'
      readonly header: string
      readonly expected: string
      readonly served: string
    }
  | {
      readonly kind: 'directive-missing'
      readonly header: string
      readonly directive: string
      readonly expected: readonly string[]
    }
  | {
      readonly kind: 'directive-extra'
      readonly header: string
      readonly directive: string
      readonly served: readonly string[]
    }
  | {
      readonly kind: 'sources-differ'
      readonly header: string
      readonly directive: string
      readonly missing: readonly string[]
      readonly extra: readonly string[]
    }
  | { readonly kind: 'directive-duplicate'; readonly header: string; readonly directive: string }

/** What a response's headers offer: `Headers` has this shape. */
export interface ServedHeaders {
  get(name: string): string | null
}

export function comparePolicy(expected: string, served: string | null): Finding[]

export function compareHeaders(
  expected: ReadonlyMap<string, string>,
  served: ServedHeaders,
): Finding[]

export function formatFindings(findings: readonly Finding[]): string[]
