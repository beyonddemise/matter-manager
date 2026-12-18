/**
 * The plan holder's stylesheet (#143, spec *Sanitising*), on its own so that the element that
 * adopts it, `<mm-plan-canvas>`, can import it statically while the sanitiser itself stays
 * behind `import()`. `sanitise.ts` re-exports it, so the spec's name for it still holds.
 *
 * @module
 */

/**
 * The stylesheet every element that renders a plan must adopt in the shadow root it puts the
 * plan in (`shadowRoot.adoptedStyleSheets`). `<mm-plan-canvas>` (`plan-canvas.ts`) is that
 * element.
 *
 * **Why the holder as well as the sanitiser.** A shadow root scopes selectors, not layout, and
 * the ways for a drawing to leave its box (`position`, `transform`, `overflow`, sizes) are
 * many, so the box is enforced where the box is: the host contains and clips everything inside
 * it, and the plan's root cannot be moved, transformed or allowed to overflow. The sanitiser
 * removes those properties too, and `probe:svg` proves each layer without the other.
 *
 * **Why a cascade layer.** An `!important` declaration in a layer beats every unlayered
 * `!important` declaration, whatever its specificity. A plan's own `<style>` cannot declare a
 * layer (the sanitiser drops every at-rule), so nothing in a plan can outrank these.
 */
export const PLAN_HOLDER_CSS = `@layer plan-holder {
  :host {
    display: block;
    contain: strict;
    overflow: clip;
    isolation: isolate;
  }
  :host > svg {
    position: static !important;
    transform: none !important;
    overflow: hidden !important;
    display: block !important;
    width: 100% !important;
    height: 100% !important;
    margin: 0 !important;
    filter: none !important;
    clip-path: none !important;
    mask: none !important;
  }
}`
