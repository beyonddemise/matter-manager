/**
 * `<mm-plan-canvas>` (#143, spec *Sanitising* and *Viewing*): the one element that renders a
 * plan, and therefore the one place the holder's containment and the sanitiser meet.
 *
 * What it must hold whatever plan it is given: the plan is sanitised before it is shown, lives
 * alone in a shadow root that has adopted `PLAN_HOLDER_CSS`, is inserted as nodes, and is
 * labelled as one image.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { PlanCanvas } from '../../../src/ui/layouts/plan-canvas.js'
import '../../../src/ui/layouts/plan-canvas.js'
import { PLAN_HOLDER_CSS } from '../../../src/ui/layouts/plan-holder.js'
import { PLAN_HOLDER_CSS as REEXPORTED } from '../../../src/ui/layouts/sanitise.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

const HOSTILE = `<svg xmlns="${SVG_NS}" viewBox="0 0 200 100">
  <script>window.__ran = true</script>
  <rect id="room" width="200" height="100" onclick="window.__ran = true"/>
  <style>svg { position: fixed; inset: 0; z-index: 9999 }</style>
</svg>`

const canvases: PlanCanvas[] = []

/** A canvas in the page, 400 px wide, as the layout view puts it. */
function canvas(): PlanCanvas {
  const element = document.createElement('mm-plan-canvas') as PlanCanvas
  element.style.width = '400px'
  document.body.append(element)
  canvases.push(element)
  return element
}

afterEach(() => {
  for (const element of canvases.splice(0)) element.remove()
})

describe('<mm-plan-canvas>', () => {
  it('is the holder: its shadow root adopts PLAN_HOLDER_CSS and nothing else', () => {
    const element = canvas()
    const root = element.shadowRoot as ShadowRoot
    expect(root).not.toBeNull()
    const rules = root.adoptedStyleSheets.map((sheet) =>
      [...sheet.cssRules].map((rule) => rule.cssText).join('\n'),
    )
    expect(rules).toHaveLength(1)
    expect(rules[0]).toContain('@layer plan-holder')
    // One constant, wherever it is imported from: the sanitiser's export is the holder's.
    expect(REEXPORTED).toBe(PLAN_HOLDER_CSS)
  })

  it('sanitises before it shows, and shows the plan alone in its shadow root', async () => {
    const element = canvas()
    const result = await element.showPlan(bytes(HOSTILE))

    expect(result.ok).toBe(true)
    const root = element.shadowRoot as ShadowRoot
    expect(root.children).toHaveLength(1)
    const svg = root.firstElementChild as SVGSVGElement
    expect(svg.namespaceURI).toBe(SVG_NS)
    expect(svg.ownerDocument).toBe(document)
    expect(root.querySelector('script')).toBeNull()
    expect(root.querySelector('#room')?.getAttribute('onclick')).toBeNull()
    expect((window as { __ran?: boolean }).__ran).toBeUndefined()
  })

  it('keeps a plan that asks for position: fixed inside its box', async () => {
    const element = canvas()
    await element.showPlan(bytes(HOSTILE))
    const box = element.getBoundingClientRect()
    const plan = (
      (element.shadowRoot as ShadowRoot).firstElementChild as SVGSVGElement
    ).getBoundingClientRect()
    expect(plan.width).toBeGreaterThan(0)
    expect(plan.left).toBeGreaterThanOrEqual(box.left - 1)
    expect(plan.right).toBeLessThanOrEqual(box.right + 1)
    expect(plan.bottom).toBeLessThanOrEqual(box.bottom + 1)
  })

  it("takes the plan's aspect ratio, so user units map linearly onto its box", async () => {
    const element = canvas()
    await element.showPlan(bytes(HOSTILE))
    const box = element.getBoundingClientRect()
    expect(box.width).toBe(400)
    expect(box.height).toBeCloseTo(200, 0)
  })

  it("keeps a benign plan's styling: class rules, fill attributes, strokes, text", async () => {
    // A floor plan as drawing tools write one. Every colour here must survive sanitising and the
    // holder; a lost rule would leave its shape on the default black fill.
    const element = canvas()
    await element.showPlan(
      bytes(`<svg xmlns="${SVG_NS}" viewBox="0 0 400 200">
  <style>.kitchen { fill: #fdf1d6 } .wall { fill: none; stroke: #2b2b2b; stroke-width: 6 }</style>
  <g transform="translate(10 10)">
    <rect id="kitchen" class="kitchen" width="180" height="180"/>
    <rect id="bath" fill="#dff5ec" x="180" width="200" height="180"/>
    <path id="wall" class="wall" d="M0 0 H380 V180 H0 Z"/>
    <text id="label" x="20" y="30" fill="#444444">Kitchen</text>
  </g>
</svg>`),
    )
    const style = (id: string) => {
      const found = element.shadowRoot?.getElementById(id)
      if (!found) throw new Error(`#${id} was not shown`)
      return getComputedStyle(found)
    }
    expect(style('kitchen').fill).toBe('rgb(253, 241, 214)')
    expect(style('bath').fill).toBe('rgb(223, 245, 236)')
    expect(style('wall').fill).toBe('none')
    expect(style('wall').stroke).toBe('rgb(43, 43, 43)')
    expect(style('label').fill).toBe('rgb(68, 68, 68)')
    expect(element.shadowRoot?.querySelector('g')?.getAttribute('transform')).toBe(
      'translate(10 10)',
    )
  })

  it('shows nothing for a plan the sanitiser refuses, and says why', async () => {
    const element = canvas()
    await element.showPlan(bytes(HOSTILE))
    const result = await element.showPlan(bytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))
    expect(result).toEqual({ ok: false, problem: { kind: 'no-geometry' } })
    expect(element.shadowRoot?.children).toHaveLength(0)
  })

  it('is one image to assistive technology, named by its label', () => {
    const element = canvas()
    element.label = 'Ground floor plan'
    expect(element.getAttribute('role')).toBe('img')
    expect(element.getAttribute('aria-label')).toBe('Ground floor plan')
  })
})
