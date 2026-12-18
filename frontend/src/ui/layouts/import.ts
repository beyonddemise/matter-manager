/**
 * Turning a chosen file into what an import stores (#143, spec *Import*).
 *
 * The import checks are the sanitiser's (`sanitisePlan`, checks 2 to 9); this module adds the
 * one that must come before reading (1, the size, from `File.size`), and makes the result
 * storable: the sanitised tree serialised with `XMLSerializer` and its SHA-256 digest. The head
 * is the domain's (`planNewLayout`).
 *
 * **Only sanitised bytes leave this module.** The bytes a person chose are never stored, so no
 * replica, backup or export ever holds the hostile version (spec, *`plan.svg` is the original,
 * as sanitised at import*).
 *
 * The sanitiser is reached with `import()`, so choosing a file is what loads DOMPurify; the
 * module importing this one stays without it (`check:lazy-svg`).
 *
 * @module
 */

import type { PlanProblem, RemovedCounts, ViewBox } from './sanitise.js'

/** A plan that passed every check, ready to show in the dialog and to store. */
export interface PreparedPlan {
  /** The sanitised tree, for the dialog's preview. */
  readonly svg: SVGSVGElement
  readonly viewBox: ViewBox
  /** What the sanitiser removed, for "Removed: …". */
  readonly removed: RemovedCounts
  /** The sanitised plan, serialised: the `plan.svg` that is stored. */
  readonly bytes: Uint8Array
  /** `sha256-<base64>` of {@link bytes}. */
  readonly digest: string
}

/**
 * Why a chosen file cannot be imported: a check the sanitiser failed it on, or one of the
 * import's own.
 *
 * - `too-large-after-cleaning`: the sanitised plan, serialised, is over `PLAN_MAX_BYTES`.
 *   Sanitising writes styles back from the CSSOM (`fill:#000` becomes `fill: rgb(0, 0, 0);`), so
 *   a file under the limit can come out over it, and a stored plan over the limit is refused by
 *   every later render.
 * - `unstable`: the stored bytes would not pass the sanitiser again. Not seen in practice; the
 *   import refuses it rather than storing a plan nothing can show.
 * - `viewer-unavailable`: the sanitiser's chunk could not be loaded (offline, not yet cached).
 * - `unreadable`: the file could not be read, for instance because it moved meanwhile.
 */
export type ImportProblem =
  | PlanProblem
  | { readonly kind: 'too-large-after-cleaning'; readonly bytes: number }
  | { readonly kind: 'unstable' }
  | { readonly kind: 'viewer-unavailable' }
  | { readonly kind: 'unreadable' }

/** What choosing a file came to: a plan, or the check it failed. */
export type PlanChoice =
  | { readonly ok: true; readonly plan: PreparedPlan }
  | { readonly ok: false; readonly problem: ImportProblem }

/** `sha256-` and the base64 of the SHA-256 of `bytes`, the form a head's `plan.digest` takes. */
async function digestOf(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return `sha256-${btoa(String.fromCharCode(...hash))}`
}

/**
 * Checks and sanitises a chosen file.
 *
 * Check 1 reads `size`, not the bytes: a 50 MB file is refused without being read into memory.
 * The sanitiser checks the size of the bytes again, so a `Blob` that misreports its size gains
 * nothing.
 *
 * What is stored is what every render sanitises again, so it is sanitised again here first: a
 * plan is imported only if the bytes it is stored as pass, which covers both growth past the size
 * limit and a round trip that does not hold.
 */
export async function preparePlan(file: Blob): Promise<PlanChoice> {
  let sanitiser: typeof import('./sanitise.js')
  try {
    sanitiser = await import('./sanitise.js')
  } catch {
    return { ok: false, problem: { kind: 'viewer-unavailable' } }
  }
  const { PLAN_MAX_BYTES, sanitisePlan } = sanitiser
  if (file.size > PLAN_MAX_BYTES) {
    return { ok: false, problem: { kind: 'too-large', bytes: file.size } }
  }
  let chosen: Uint8Array
  try {
    chosen = new Uint8Array(await file.arrayBuffer())
  } catch {
    return { ok: false, problem: { kind: 'unreadable' } }
  }
  const result = sanitisePlan(chosen)
  if (!result.ok) return result
  // XMLSerializer, never `outerHTML`: HTML serialisation of foreign content is where mutation
  // XSS comes from (spec, *Serialising a plan*).
  const bytes = new TextEncoder().encode(new XMLSerializer().serializeToString(result.svg))
  if (bytes.length > PLAN_MAX_BYTES) {
    return { ok: false, problem: { kind: 'too-large-after-cleaning', bytes: bytes.length } }
  }
  if (!sanitisePlan(bytes).ok) return { ok: false, problem: { kind: 'unstable' } }
  return {
    ok: true,
    plan: {
      svg: result.svg,
      viewBox: result.viewBox,
      removed: result.removed,
      bytes,
      digest: await digestOf(bytes),
    },
  }
}

/**
 * The `wovenFrom` an import stores: no hash at all, so it differs from every hash a weave
 * computes and the first writer to open the layout regenerates `woven.svg` (#143 PR 7).
 *
 * Why not weave at import: the weave (`weave.ts`) is PR 7's. Until then the woven copy an import
 * stores is the sanitised plan itself, which is what "the plan plus an empty device group" shows
 * anyway, and which the sanitiser would reduce to the plan in any case. A stale woven copy is
 * regenerated, never treated as data (spec, *Who writes what*).
 */
export const NOT_WOVEN = ''
