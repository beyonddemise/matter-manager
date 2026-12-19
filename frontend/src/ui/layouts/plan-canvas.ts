/**
 * `<mm-plan-canvas>`: the one element that renders a plan (#143, spec *Sanitising* and
 * *Viewing*; ADR 0023).
 *
 * Three things keep a hostile drawing in its place, and this element is where they meet:
 *
 * - **The sanitiser.** {@link PlanCanvas.showPlan} runs every plan through `sanitisePlan`, at
 *   every render, because a drawing that arrived by replication was written by *some* client.
 *   The sanitiser is loaded with `import()`, so DOMPurify travels in a chunk of its own and the
 *   layout view's chunk, which `main.ts` warms for every visitor, stays without it
 *   (`check:lazy-svg`).
 * - **The holder.** The plan lives alone in this element's shadow root, which adopts
 *   `PLAN_HOLDER_CSS`: a plan's `<style>` is scoped to the drawing, and its root can neither
 *   leave the box nor be moved, transformed or filtered past it.
 * - **Nodes, never markup.** The sanitised tree is inserted with `importNode`, never serialised
 *   and parsed again as HTML, which is where mutation XSS comes from.
 *
 * Nothing else goes in the shadow root. Device markers are the layout view's, drawn over this
 * element from live data, outside the reach of the plan's CSS.
 *
 * No Lit: the element is small, and `probe:svg` bundles it on its own to render its held mode
 * through it, so it should carry nothing the probe does not need.
 *
 * @module
 */

import { PLAN_HOLDER_CSS } from './plan-holder.js'
// A type import only, erased from the build: the sanitiser itself is reached with `import()`.
import type { SanitisedPlan, ViewBox } from './sanitise.js'

/** One sheet for every canvas: a constructed sheet can be adopted by any number of roots. */
let holderSheet: CSSStyleSheet | undefined

/** The holder's stylesheet, built on first use. */
function holder(): CSSStyleSheet {
  if (holderSheet === undefined) {
    holderSheet = new CSSStyleSheet()
    holderSheet.replaceSync(PLAN_HOLDER_CSS)
  }
  return holderSheet
}

/** Renders one plan, sanitised, in a shadow root of its own. See the module documentation. */
export class PlanCanvas extends HTMLElement {
  readonly #root: ShadowRoot
  /** Counts renders, so a slow sanitise of an older plan cannot land over a newer one. */
  #generation = 0

  constructor() {
    super()
    // Open, so tests and `probe:svg` can measure what is inside. Openness lets this page's
    // scripts reach the plan; it gives the plan nothing, since nothing in it can run.
    this.#root = this.attachShadow({ mode: 'open' })
    this.#root.adoptedStyleSheets = [holder()]
  }

  connectedCallback(): void {
    // One image to assistive technology: the shapes inside are drawing, not content, and the
    // devices on the plan are listed beside it as ordinary links (spec, *Viewing*).
    this.setAttribute('role', 'img')
  }

  /** The plan's accessible name: the layout's title. */
  get label(): string {
    return this.getAttribute('aria-label') ?? ''
  }

  set label(value: string) {
    this.setAttribute('role', 'img')
    this.setAttribute('aria-label', value)
  }

  /**
   * Shows a tree that has already been sanitised, replacing whatever was shown.
   *
   * Public so that `probe:svg` can hand its held modes the sanitiser's output, or the raw parse
   * in its control, and measure the holder this element really is. The application calls
   * {@link showPlan}, which sanitises first.
   *
   * @param svg a plan root, in a document of its own; imported, never moved or re-parsed
   * @param viewBox the plan's `viewBox`, which sets the box's aspect ratio
   */
  show(svg: SVGSVGElement, viewBox: ViewBox): void {
    this.#generation += 1
    this.#put(svg, viewBox)
  }

  /**
   * Sanitises a stored or chosen plan and shows it. A refused plan clears the canvas.
   *
   * @param bytes the plan's bytes: a `plan.svg` attachment or a chosen file
   * @returns what the sanitiser answered, so the caller can say what was removed or refused
   */
  async showPlan(bytes: Uint8Array): Promise<SanitisedPlan> {
    const generation = ++this.#generation
    const { sanitisePlan } = await import('./sanitise.js')
    const result = sanitisePlan(bytes)
    if (generation !== this.#generation) return result
    if (result.ok) this.#put(result.svg, result.viewBox)
    else this.clear()
    return result
  }

  /**
   * The plan shown, as rendered, or `undefined` when none is: for geometry the page asks of the
   * drawing itself (room outlines, #464), never to change it.
   */
  get plan(): SVGSVGElement | undefined {
    const root = this.#root.firstElementChild
    return root instanceof SVGSVGElement ? root : undefined
  }

  /** Shows nothing. */
  clear(): void {
    this.#root.replaceChildren()
    this.style.removeProperty('aspect-ratio')
  }

  #put(svg: SVGSVGElement, viewBox: ViewBox): void {
    this.#root.replaceChildren(document.importNode(svg, true))
    // The box takes the plan's proportions, so with `xMidYMid meet` the plan fills it exactly
    // and a position in user units is a plain percentage of the box (`markerOffset`).
    this.style.aspectRatio = `${viewBox[2]} / ${viewBox[3]}`
  }
}

if (customElements.get('mm-plan-canvas') === undefined) {
  customElements.define('mm-plan-canvas', PlanCanvas)
}

declare global {
  interface HTMLElementTagNameMap {
    'mm-plan-canvas': PlanCanvas
  }
}
