/**
 * The plan sanitiser (#143, PR 5 of the SVG layouts spec): the import checks that need no
 * storage, and the corpus of hostile constructs, each of which must be removed **and** counted.
 *
 * In the browser project because the sanitiser is the browser's own parsers (`DOMParser`,
 * `CSSStyleSheet`) driven by DOMPurify; a Node DOM would test a different parser from the one
 * an attacker targets.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  PLAN_HOLDER_CSS,
  PLAN_MAX_BYTES,
  type PlanProblem,
  type RemovedCounts,
  type SanitisedPlan,
  sanitisePlan,
} from '../../../src/ui/layouts/sanitise.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"'

const sanitise = (text: string): SanitisedPlan => sanitisePlan(new TextEncoder().encode(text))

/** A plan with a usable viewBox and one drawable shape, around whatever `inner` adds. */
const plan = (inner: string, attributes = 'viewBox="0 0 100 100"') =>
  `<svg xmlns="${SVG_NS}" ${XLINK} ${attributes}><rect width="10" height="10"/>${inner}</svg>`

/** Sanitises, insists it succeeded, and hands back the tree, its markup and the counts. */
function clean(text: string): { svg: SVGSVGElement; markup: string; removed: RemovedCounts } {
  const result = sanitise(text)
  if (!result.ok) throw new Error(`expected a plan, got ${JSON.stringify(result.problem)}`)
  return {
    svg: result.svg,
    markup: new XMLSerializer().serializeToString(result.svg),
    removed: result.removed,
  }
}

const problemOf = (text: string | Uint8Array): PlanProblem['kind'] => {
  const result = typeof text === 'string' ? sanitise(text) : sanitisePlan(text)
  if (result.ok) throw new Error('expected the plan to be refused')
  return result.problem.kind
}

describe('the import checks, in order', () => {
  it('refuses a file over 2 MiB before decoding it', () => {
    // Not valid UTF-8 either: the size check has to come first, or a 50 MB file is decoded.
    const bytes = new Uint8Array(PLAN_MAX_BYTES + 1).fill(0xff)
    expect(PLAN_MAX_BYTES).toBe(2_097_152)
    expect(problemOf(bytes)).toBe('too-large')
  })

  it('accepts a file of exactly 2 MiB', () => {
    const head = plan('')
    const padded = head.replace('</svg>', `${' '.repeat(PLAN_MAX_BYTES - head.length)}</svg>`)
    expect(new TextEncoder().encode(padded).length).toBe(PLAN_MAX_BYTES)
    expect(sanitise(padded).ok).toBe(true)
  })

  it('refuses bytes that are not UTF-8', () => {
    const bytes = new TextEncoder().encode(plan('<text>caf_</text>'))
    bytes[bytes.indexOf('_'.charCodeAt(0))] = 0xe9 // Latin-1 é, a lone byte UTF-8 forbids
    expect(problemOf(bytes)).toBe('not-utf8')
  })

  it('refuses an XML declaration naming another encoding', () => {
    expect(problemOf(`<?xml version="1.0" encoding="ISO-8859-1"?>${plan('')}`)).toBe('not-utf8')
    expect(sanitise(`<?xml version="1.0" encoding="utf-8"?>${plan('')}`).ok).toBe(true)
    expect(sanitise(`﻿<?xml version="1.0" encoding="UTF-8"?>${plan('')}`).ok).toBe(true)
  })

  it('refuses a document that is not well-formed XML', () => {
    expect(problemOf(`<svg xmlns="${SVG_NS}"><rect></svg>`)).toBe('malformed')
    // An entity nobody declared is a well-formedness error in XML, not text.
    expect(problemOf(plan('<text>&undeclared;</text>'))).toBe('malformed')
  })

  it('refuses a root that is not svg in the SVG namespace', () => {
    expect(problemOf('<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>')).toBe('not-svg')
    expect(problemOf('<svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>')).toBe('not-svg')
  })

  it('refuses any DOCTYPE, before the parser can expand what it declares', () => {
    const laughs = `<?xml version="1.0"?>
<!DOCTYPE svg [
  <!ENTITY a "lollollollollollollollollollol">
  <!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">
  <!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">
  <!ENTITY d "&c;&c;&c;&c;&c;&c;&c;&c;&c;&c;">
]>
${plan('<text>&d;</text>')}`
    const external = `<!DOCTYPE svg [<!ENTITY ext SYSTEM "https://elsewhere.invalid/x">]>${plan('<text>&ext;</text>')}`
    // "Before the parser" is the claim, so the parser must never be called for these.
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString')
    try {
      expect(problemOf(laughs)).toBe('doctype')
      expect(problemOf(external)).toBe('doctype')
      expect(problemOf(`<!doctype svg>${plan('')}`)).toBe('doctype')
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
  })

  it('refuses more than 100,000 elements', () => {
    expect(sanitise(plan('<g/>'.repeat(99_998))).ok).toBe(true)
    expect(problemOf(plan('<g/>'.repeat(99_999)))).toBe('too-many-elements')
  })

  it('refuses nesting deeper than 64', () => {
    const nest = (depth: number) => `${'<g>'.repeat(depth)}${'</g>'.repeat(depth)}`
    // The root is level 1, so 63 groups reach exactly 64.
    expect(sanitise(plan(nest(63))).ok).toBe(true)
    expect(problemOf(plan(nest(64)))).toBe('too-deep')
  })

  it('refuses a plan with no usable geometry', () => {
    expect(problemOf(plan('', ''))).toBe('no-geometry')
    expect(problemOf(plan('', 'width="100%" height="100%"'))).toBe('no-geometry')
    expect(problemOf(plan('', 'width="20mm" height="10mm"'))).toBe('no-geometry')
    expect(problemOf(plan('', 'viewBox="0 0 0 10"'))).toBe('no-geometry')
    expect(problemOf(plan('', 'viewBox="0 0 -5 10"'))).toBe('no-geometry')
    expect(problemOf(plan('', 'viewBox="0 0 NaN 10"'))).toBe('no-geometry')
    expect(problemOf(plan('', 'viewBox="0 0 10"'))).toBe('no-geometry')
    expect(problemOf(plan('', 'viewBox="0 0 10 10" width="0" height="10"'))).toBe('no-geometry')
    expect(problemOf(plan('', 'width="Infinity" height="10"'))).toBe('no-geometry')
  })

  it('refuses a plan with nothing left to draw', () => {
    const empty = `<svg xmlns="${SVG_NS}" viewBox="0 0 1 1"><desc>nothing</desc><script>x()</script></svg>`
    expect(problemOf(empty)).toBe('nothing-drawable')
  })
})

describe('geometry is normalised onto the root', () => {
  it('synthesises a viewBox from unitless or px width and height', () => {
    const { svg } = clean(plan('', 'width="200px" height="100"'))
    expect(svg.getAttribute('viewBox')).toBe('0 0 200 100')
    expect(svg.hasAttribute('width')).toBe(false)
    expect(svg.hasAttribute('height')).toBe(false)
    expect(svg.getAttribute('preserveAspectRatio')).toBe('xMidYMid meet')
  })

  it('keeps an existing viewBox, comma-separated or not, and reports it', () => {
    const result = sanitise(plan('', 'viewBox="10,20 300 400.5" width="30mm" height="40mm"'))
    if (!result.ok) throw new Error('expected a plan')
    expect(result.viewBox).toEqual([10, 20, 300, 400.5])
    expect(result.svg.getAttribute('viewBox')).toBe('10 20 300 400.5')
    expect(result.svg.hasAttribute('width')).toBe(false)
  })
})

describe('what the sanitiser removes, and counts', () => {
  it('removes <script>', () => {
    const { markup, removed } = clean(plan('<script>window.__x = 1</script>'))
    expect(markup).not.toContain('script')
    expect(removed.scripts).toBe(1)
  })

  it('removes foreignObject with everything inside it, onerror included', () => {
    const { markup, removed } = clean(
      plan(`<foreignObject width="10" height="10">
        <body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.__x = 1"/></body>
      </foreignObject>`),
    )
    expect(markup).not.toMatch(/foreignObject|onerror|<img|<body/i)
    expect(removed.embeddedContent).toBe(1)
  })

  it('removes iframe, embed, object, audio and video', () => {
    const xhtml = 'xmlns="http://www.w3.org/1999/xhtml"'
    const { markup, removed } = clean(
      plan(
        `<iframe ${xhtml} src="https://elsewhere.invalid/"/><embed ${xhtml} src="x"/>` +
          `<object ${xhtml} data="x"/><audio ${xhtml} src="x"/><video ${xhtml} src="x"/>`,
      ),
    )
    expect(markup).not.toMatch(/iframe|embed|object|audio|video/)
    expect(removed.embeddedContent).toBe(5)
  })

  it('removes every animation element, which can rewrite an href after sanitising', () => {
    const { markup, removed } = clean(
      plan(`<rect width="1" height="1">
        <animate attributeName="href" to="javascript:alert(1)"/>
        <set attributeName="onclick" to="alert(1)"/>
        <animateMotion dur="1s" path="M0 0"/>
        <animateTransform attributeName="transform" type="rotate"/>
        <discard begin="1s"/>
      </rect>`),
    )
    expect(markup).not.toMatch(/animate|<set|discard|javascript/i)
    expect(removed.animations).toBe(5)
  })

  it('removes every event-handler attribute', () => {
    const { markup, removed } = clean(
      plan(
        '<circle r="1" onload="window.__x = 1" onclick="x()" ONMOUSEOVER="x()"/><g onfocusin="x()"/>',
      ),
    )
    expect(markup).not.toMatch(/\bon[a-z]+=/i)
    expect(removed.eventHandlers).toBe(4)
  })

  it('unwraps <a>: the link goes, what it wrapped stays', () => {
    const { svg, markup, removed } = clean(
      plan(`<a href="javascript:window.__x = 1"><text id="kept">click</text></a>
        <a xlink:href="https://elsewhere.invalid/"><circle id="also-kept" r="2"/></a>`),
    )
    expect(markup).not.toMatch(/<a\b|javascript|elsewhere/)
    expect(svg.querySelector('#kept')?.textContent).toBe('click')
    expect(svg.querySelector('#also-kept')).not.toBeNull()
    expect(removed.links).toBe(2)
  })

  it('removes javascript:, vbscript: and data:text/html in any attribute, however obfuscated', () => {
    const { markup, removed } = clean(
      plan(`<use href="java&#9;script:x()"/><use xlink:href=" JAVASCRIPT:x()"/>
        <image href="vbscript:x" width="1" height="1"/>
        <image href="data:text/html,&lt;script&gt;x()&lt;/script&gt;" width="1" height="1"/>
        <rect width="1" height="1" class="javascript:x"/>`),
    )
    expect(markup).not.toMatch(/script:|text\/html/i)
    expect(removed.unsafeUrls).toBe(5)
  })

  it('keeps only local fragments in href and xlink:href', () => {
    const { svg, markup, removed } = clean(
      plan(`<defs><symbol id="lamp"><circle r="1"/></symbol></defs>
        <use id="local" href="#lamp"/><use id="local-xlink" xlink:href="#lamp"/>
        <use href="https://elsewhere.invalid/sprite.svg#icon"/>
        <use xlink:href="//elsewhere.invalid/sprite.svg#icon"/>
        <use href="sprite.svg#icon"/>
        <image href="https://elsewhere.invalid/pixel.png" width="1" height="1"/>
        <filter id="f"><feImage href="https://elsewhere.invalid/pixel.png"/></filter>`),
    )
    expect(svg.querySelector('#local')?.getAttribute('href')).toBe('#lamp')
    expect(svg.querySelector('#local-xlink')?.getAttribute('xlink:href')).toBe('#lamp')
    expect(markup).not.toMatch(/elsewhere|sprite\.svg/)
    expect(removed.externalReferences).toBe(5)
  })

  it('keeps raster data: images on <image>, and never a nested SVG', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    const { svg, markup, removed } = clean(
      plan(`<image id="raster" href="${png}" width="1" height="1"/>
        <image id="jpeg" xlink:href="data:image/jpeg;base64,/9j/" width="1" height="1"/>
        <image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" width="1" height="1"/>
        <use href="${png}"/>`),
    )
    expect(svg.querySelector('#raster')?.getAttribute('href')).toBe(png)
    expect(svg.querySelector('#jpeg')?.getAttribute('xlink:href')).toMatch(/^data:image\/jpeg/)
    expect(markup).not.toContain('svg+xml')
    expect(removed.unsafeUrls).toBe(2)
  })

  it('removes url() references that leave the document from presentation attributes', () => {
    const { svg, markup, removed } = clean(
      plan(`<defs><linearGradient id="grad"><stop offset="0"/></linearGradient></defs>
        <rect id="local" width="1" height="1" fill="url(#grad)"/>
        <rect id="remote" width="1" height="1" fill="url(https://elsewhere.invalid/p.svg#g)"
          filter="url('//elsewhere.invalid/f.svg#f')" cursor="url(x.cur), auto"/>`),
    )
    expect(svg.querySelector('#local')?.getAttribute('fill')).toBe('url(#grad)')
    expect(markup).not.toMatch(/elsewhere|x\.cur/)
    // `cursor=` goes as a presentation attribute no plan may set, before its URL is looked at.
    expect(removed.externalReferences).toBe(2)
    expect(removed.styleRules).toBe(1)
  })

  it('keeps <style> but drops its at-rules and any declaration that could fetch', () => {
    const { svg, markup, removed } = clean(
      plan(`<style>
        @import url("https://elsewhere.invalid/hostile.css");
        @font-face { font-family: x; src: url(https://elsewhere.invalid/f.woff) }
        @media print { .wall { stroke: red } }
        .wall { stroke: #333; stroke-width: 2; background-image: url(https://elsewhere.invalid/bg.png) }
        .room { fill: url(#grad); mask-image: image-set("https://elsewhere.invalid/m.png" 1x) }
        .evil { --u: u\\72l(https://elsewhere.invalid/v.png); background: var(--u); behavior: url(x.htc) }
      </style>`),
    )
    const css = svg.querySelector('style')?.textContent ?? ''
    expect(css).toMatch(/\.wall\s*\{[^}]*stroke:\s*(#333|rgb\(51, 51, 51\))/)
    expect(css).toMatch(/\.room\s*\{[^}]*fill:\s*url\("?#grad"?\)/)
    expect(markup).not.toMatch(/elsewhere|@import|@font-face|@media|var\(|--u|behavior|\.htc/)
    // @import, @font-face, @media; background-image, mask-image, --u and background.
    expect(removed.styleRules).toBe(7)
  })

  it('filters style attributes with the same rules', () => {
    const { svg, markup, removed } = clean(
      plan(`<rect id="r" width="1" height="1"
        style="fill: red; background-image: url(https://elsewhere.invalid/a.png); stroke: url(#g)"/>
        <rect id="gone" width="1" height="1" style="background-image: url(//elsewhere.invalid/b.png)"/>
        <rect id="shorthand" width="1" height="1" style="background: url(//elsewhere.invalid/c.png) red"/>`),
    )
    const style = svg.querySelector('#r')?.getAttribute('style') ?? ''
    expect(style).toMatch(/fill:\s*red/)
    expect(style).toMatch(/stroke:\s*url\("?#g"?\)/)
    expect(svg.querySelector('#gone')?.hasAttribute('style')).toBe(false)
    // A shorthand is filtered as its longhands: the image goes, the colour stays.
    expect(svg.querySelector('#shorthand')?.getAttribute('style')).toMatch(/background-color: red/)
    expect(markup).not.toContain('elsewhere')
    // Counted per longhand: of `background`'s, only `background-color` is allowed to stay.
    expect(removed.styleRules).toBeGreaterThanOrEqual(3)
  })

  it('reserves the mm- names: a forged device group is removed whole', () => {
    const { svg, markup, removed } = clean(
      plan(`<g id="mm-devices" data-mm-format="1">
          <a href="javascript:steal()" data-mm-device="x" onclick="steal()"><circle r="8"/></a>
        </g>
        <rect id="wall" class="mm-marker wall mm-x" data-mm-room="Hall" width="1" height="1"/>`),
    )
    expect(markup).not.toMatch(/mm-|steal|javascript/)
    expect(svg.querySelector('#wall')?.getAttribute('class')).toBe('wall')
    // The group, two class tokens and one data-mm- attribute.
    expect(removed.reservedNames).toBe(4)
  })

  it('removes elements outside the SVG namespace, and editor attributes', () => {
    const { markup, removed } = clean(
      plan(
        '<sodipodi:namedview xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"/>' +
          '<div xmlns="http://www.w3.org/1999/xhtml">html</div>' +
          '<rect xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" inkscape:label="Wall" width="1" height="1" xml:base="https://elsewhere.invalid/"/>',
      ),
    )
    expect(markup).not.toMatch(/namedview|<div|inkscape:label|xml:base/)
    expect(removed.otherElements).toBe(2)
    expect(removed.otherAttributes).toBeGreaterThanOrEqual(2)
  })

  it('counts nothing for a plan that needed nothing removed', () => {
    const { removed } = clean(plan('<circle r="3" fill="blue"/>'))
    expect(Object.values(removed).every((count) => count === 0)).toBe(true)
  })
})

describe('what the sanitiser keeps', () => {
  /** The shape of an Inkscape or Illustrator export: class-styled, with defs, symbols and text. */
  const drawing = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<svg xmlns="${SVG_NS}" ${XLINK} width="1200" height="800" viewBox="0 0 1200 800">
  <title>Ground floor</title>
  <defs>
    <style>.wall{fill:none;stroke:#222;stroke-width:4}.label{font-family:'Inter', sans-serif;font-size:24px}</style>
    <linearGradient id="floor"><stop offset="0" stop-color="#eee"/><stop offset="1" stop-color="#ddd"/></linearGradient>
    <symbol id="door" viewBox="0 0 10 10"><path d="M0 0 L10 0 A10 10 0 0 1 0 10 Z"/></symbol>
    <clipPath id="clip"><rect width="1200" height="800"/></clipPath>
    <filter id="soft"><feGaussianBlur stdDeviation="1"/></filter>
  </defs>
  <g id="walls" clip-path="url(#clip)" transform="translate(10 10)">
    <rect class="wall" x="0" y="0" width="600" height="400" fill="url(#floor)"/>
    <polyline class="wall" points="600,0 1180,0 1180,780"/>
    <polygon points="0,400 600,400 600,780 0,780" filter="url(#soft)" style="fill: #f8f8f8"/>
    <ellipse cx="300" cy="200" rx="20" ry="10"/><line x1="0" y1="0" x2="10" y2="10"/>
    <use href="#door" x="590" y="190" width="20" height="20"/>
  </g>
  <text class="label" x="300" y="200"><tspan>Kitchen</tspan></text>
</svg>`

  it('keeps every element, the classes and the camelCase SVG names', () => {
    const before = new DOMParser().parseFromString(drawing, 'image/svg+xml')
    const { svg, removed } = clean(drawing)
    expect(svg.querySelectorAll('*').length + 1).toBe(before.querySelectorAll('*').length)
    expect(Object.values(removed).every((count) => count === 0)).toBe(true)
    expect(svg.querySelector('linearGradient')).not.toBeNull()
    expect(svg.querySelector('clipPath')).not.toBeNull()
    expect(svg.querySelector('feGaussianBlur')?.getAttribute('stdDeviation')).toBe('1')
    expect(svg.querySelector('symbol')?.getAttribute('viewBox')).toBe('0 0 10 10')
    expect(svg.querySelector('.label tspan')?.textContent).toBe('Kitchen')
    expect(svg.querySelector('style')?.textContent).toMatch(/\.wall/)
  })

  it('returns a detached SVG element that nothing has loaded yet', () => {
    const { svg } = clean(drawing)
    expect(svg.namespaceURI).toBe(SVG_NS)
    expect(svg.localName).toBe('svg')
    // Inert until the caller imports it: an <image> in this tree cannot fetch.
    expect(svg.ownerDocument).not.toBe(document)
    expect(svg.isConnected).toBe(false)
  })

  it('renders once imported into a shadow root', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = host.attachShadow({ mode: 'open' })
    root.append(document.importNode(clean(drawing).svg, true))
    const rect = root.querySelector('rect.wall') as SVGGraphicsElement
    expect(rect.getBBox().width).toBe(600)
    host.remove()
  })

  it('is idempotent: a sanitised plan sanitises to itself', () => {
    const once = clean(drawing).markup
    const twice = clean(once)
    expect(twice.markup).toBe(once)
    expect(Object.values(twice.removed).every((count) => count === 0)).toBe(true)
  })
})

/**
 * Findings of the independent security review of #367, each reproduced in Chromium with no
 * policy before it was fixed. Every case here failed first.
 */
describe('the security review of #367', () => {
  it('1. removes escaped and string-taking CSS functions from presentation attributes', () => {
    const { markup, removed } = clean(
      plan(`<rect id="a" width="1" height="1" mask="\\75 rl(https://elsewhere.invalid/m.svg#m)"/>
        <rect id="b" width="1" height="1" clip-path="u\\rl(https://elsewhere.invalid/c.svg#c)"/>
        <rect id="c" width="1" height="1" fill="\\75 rl(https://elsewhere.invalid/p.svg#p) red"/>
        <rect id="d" width="1" height="1" mask="image-set('https://elsewhere.invalid/m.png' 1x)"/>
        <rect id="e" width="1" height="1" filter="url(https://elsewhere.invalid/f.svg#f)"/>`),
    )
    expect(markup).not.toMatch(/elsewhere|\\|image-set/)
    expect(removed.externalReferences).toBe(5)
  })

  it('1. keeps the functions a drawing really uses in its attributes', () => {
    const { svg } = clean(
      plan(`<rect id="t" width="1" height="1" transform="translate(10 10) rotate(45) scale(2)"
        fill="rgb(10, 20, 30)" filter="url(#f)" clip-path="inset(1px)"/>`),
    )
    const rect = svg.querySelector('#t')
    expect(rect?.getAttribute('transform')).toBe('translate(10 10) rotate(45) scale(2)')
    expect(rect?.getAttribute('fill')).toBe('rgb(10, 20, 30)')
    expect(rect?.getAttribute('filter')).toBe('url(#f)')
    expect(rect?.getAttribute('clip-path')).toBe('inset(1px)')
  })

  it('2. drops :host rules, which would style the page around the plan', () => {
    const css = `:host { outline: 5px solid red } :host(.x) rect { fill: red }
        :host-context(body) rect { fill: red } .wall { stroke: black }`
    const { svg, removed } = clean(plan(`<style>${css}</style>`))
    const kept = svg.querySelector('style')?.textContent ?? ''
    expect(kept).not.toMatch(/host/)
    expect(kept).toMatch(/\.wall/)
    // Counted as this engine parses them: WebKit does not know `:host-context()` and drops that
    // rule itself, so it can never apply there and the sanitiser never sees it.
    const parsed = new CSSStyleSheet()
    parsed.replaceSync(css)
    const hostRules = [...parsed.cssRules].filter((rule) => /host/.test(rule.cssText)).length
    expect(hostRules).toBeGreaterThanOrEqual(2)
    expect(removed.styleRules).toBe(hostRules)
  })

  it('2. drops CSS that would take the plan out of its box', () => {
    const { svg, markup } = clean(
      plan(
        `<style>svg { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh;
          z-index: 2147483647; inset: 0; overflow: visible } .wall { stroke: black; stroke-width: 2 }</style>`,
        'viewBox="0 0 100 100" style="position: fixed; z-index: 9; right: 0; bottom: 0; fill: red"',
      ),
    )
    expect(markup).not.toMatch(/position|z-index|inset|top:|left:|right:|bottom:|vw|vh|overflow/)
    expect(svg.querySelector('style')?.textContent).toMatch(/stroke-width: 2/)
    // The root keeps no style at all (re-review A): it is the box the plan must stay in.
    expect(svg.hasAttribute('style')).toBe(false)
  })

  it('2. drops viewport-unit sizes even on properties it otherwise keeps', () => {
    const { svg } = clean(plan('<style>.a { stroke-width: 50vmax } .b { font-size: 3dvh }</style>'))
    expect(svg.querySelector('style')?.textContent ?? '').not.toMatch(/vmax|dvh/)
  })

  it('3. refuses <use> that expands exponentially', () => {
    let defs = '<g id="l0"><rect width="1" height="1"/></g>'
    for (let level = 1; level <= 6; level += 1) {
      const uses = Array.from({ length: 10 }, (_, i) => `<use href="#l${level - 1}" x="${i}"/>`)
      defs += `<g id="l${level}">${uses.join('')}</g>`
    }
    const bomb = `<svg xmlns="${SVG_NS}" viewBox="0 0 100 100"><defs>${defs}</defs><use href="#l6"/></svg>`
    expect(problemOf(bomb)).toBe('too-many-instances')
  })

  it('3. refuses a <use> cycle, direct or through an ancestor', () => {
    expect(problemOf(plan('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>'))).toBe(
      'use-cycle',
    )
    expect(
      problemOf(plan('<g id="self"><rect width="1" height="1"/><use href="#self"/></g>')),
    ).toBe('use-cycle')
  })

  it('3. accepts ordinary reuse, and a long chain without exhausting the stack', () => {
    const doors = Array.from({ length: 500 }, (_, i) => `<use href="#door" x="${i}"/>`).join('')
    expect(sanitise(plan(`<symbol id="door"><path d="M0 0h1"/></symbol>${doors}`)).ok).toBe(true)
    // Each link of the chain doubles nothing, but 20,000 links still nest 20,000 instances deep.
    let chain = '<g id="c0"><rect width="1" height="1"/></g>'
    for (let i = 1; i < 20_000; i += 1) chain += `<g id="c${i}"><use href="#c${i - 1}"/></g>`
    expect(problemOf(plan(chain))).toBe('too-many-instances')
  })

  it('4. treats C1 controls in an href as the URL parser does: not a fragment', () => {
    const { markup, removed } = clean(
      plan(`<image href="&#x85;#x" width="1" height="1"/><use href="&#x9;#kept"/>
        <rect id="kept" width="1" height="1"/>`),
    )
    expect(markup).not.toContain('\u0085')
    expect(markup).toContain('#kept')
    expect(removed.externalReferences).toBe(1)
  })

  it('5. removes reserved names from the root too', () => {
    const { svg, removed } = clean(
      plan('', 'viewBox="0 0 1 1" id="mm-root" class="mm-x plan" data-mm-device="x"'),
    )
    expect(svg.hasAttribute('data-mm-device')).toBe(false)
    expect(svg.getAttribute('class')).toBe('plan')
    expect(svg.hasAttribute('id')).toBe(false)
    expect(removed.reservedNames).toBe(3)
  })

  it('CodeRabbit: keeps a drawing written with an svg: prefix', () => {
    const prefixed = `<s:svg xmlns:s="${SVG_NS}" viewBox="0 0 10 10"><s:defs><s:linearGradient id="g"/></s:defs>
      <s:rect id="r" width="1" height="1" fill="url(#g)"/></s:svg>`
    const { svg, removed } = clean(prefixed)
    expect(svg.querySelector('#r')?.namespaceURI).toBe(SVG_NS)
    expect(svg.querySelector('linearGradient')).not.toBeNull()
    expect(Object.values(removed).every((count) => count === 0)).toBe(true)
  })

  it('CodeRabbit: unwraps a link holding more children than an argument list can', () => {
    // 198,000 children, half of them text: comments and CDATA would be refused (below).
    const children = '<g/>x'.repeat(99_000)
    const { svg, removed } = clean(plan(`<a>${children}<rect id="in"/></a>`))
    expect(svg.querySelector('#in')).not.toBeNull()
    expect(removed.links).toBe(1)
  })

  /**
   * WebKit's XML parser is quadratic in three constructs, none of which the element limit
   * counts: comments and processing instructions, CDATA sections, and attributes on one start
   * tag (namespace declarations included). A plan of each took seconds to minutes to parse in
   * Safari, on every render of every replica it reached. One scan of the text, before parsing,
   * limits all three (`PLAN_MARKUP_LIMITS`); each case here took more than a second in WebKit
   * before it, and must be refused at once.
   */
  describe('limits counted in the text before parsing (WebKit is quadratic in them)', () => {
    const fast = (text: string, kind: PlanProblem['kind']) => {
      const started = performance.now()
      expect(problemOf(text)).toBe(kind)
      expect(performance.now() - started).toBeLessThan(1000)
    }

    it('more than 2,000 comments and processing instructions', () => {
      fast(plan('<!---->'.repeat(1_001) + '<?x?>'.repeat(1_000)), 'too-many-comments')
      fast(plan(`<a>${'<!---->'.repeat(80_000)}</a>`), 'too-many-comments')
      // 2,000 are kept, and the XML declaration is not one of them.
      const { markup } = clean(
        `<?xml version="1.0" encoding="UTF-8"?>${plan(`<a>${'<!---->'.repeat(1_000)}</a>${'<?x?>'.repeat(1_000)}`)}`,
      )
      expect(markup).not.toMatch(/<!--|<\?x/)
    })

    it('more than 1,000 CDATA sections', () => {
      fast(plan(`<style>${'<![CDATA[]]>'.repeat(1_001)}</style>`), 'too-many-cdata')
      fast(plan(`<g>${'<![CDATA[]]>'.repeat(170_000)}</g>`), 'too-many-cdata')
      // Illustrator's `i:pgf` editing data is a CDATA section per 5.5 kB or so: 48 in a 266 kB
      // file, so about 380 in a plan of the full 2 MiB.
      expect(
        clean(plan(`<style>${'<![CDATA[.a{fill:red}]]>'.repeat(1_000)}</style>`)).svg,
      ).toBeDefined()
    })

    /**
     * The review of #477: WebKit's cost per element grows with the namespace declarations in
     * scope, and nesting adds them up, so a per-tag limit does not bound them. 60 nested groups
     * of 1,000 declarations each, then 95,000 elements: 1.3 MB, accepted after 1.8 s in WebKit.
     * Inkscape declares 6 to 8, Illustrator about 10.
     */
    it('more than 200 namespace declarations in the document', () => {
      const declarations = (n: number, from = 0) =>
        Array.from({ length: n }, (_, i) => ` xmlns:n${from + i}="u"`).join('')
      fast(
        plan(Array.from({ length: 201 }, (_, i) => `<g${declarations(1, i)}/>`).join('')),
        'too-many-namespaces',
      )
      fast(
        plan(
          `${Array.from({ length: 60 }, (_, i) => `<g${declarations(1_000, i * 1_000)}>`).join('')}` +
            `${'<g/>'.repeat(95_000)}${'</g>'.repeat(60)}`,
        ),
        'too-many-namespaces',
      )
      fast(
        plan(
          `<g${Array.from({ length: 201 }, () => ' xmlns="http://www.w3.org/2000/svg"').join('')}/>`,
        ),
        'too-many-namespaces',
      )
      // The root's two and 198 more are fine; `xmlnsx` and `data-xmlns` are no declarations.
      expect(clean(plan(`<g${declarations(198)} xmlnsx="1" data-xmlns = "1"/>`)).svg).toBeDefined()
    })

    it('more than 1,000 attributes on one start tag, namespace declarations included', () => {
      const attributes = (n: number, name = 'data-a') =>
        Array.from({ length: n }, (_, i) => ` ${name}${i}="1"`).join('')
      fast(plan(`<g${attributes(1_001)}/>`), 'too-many-attributes')
      fast(plan(`<g${attributes(150_000, 'a')}/>`), 'too-many-attributes')
      // Declarations are attributes too, though the document's limit on them comes first.
      fast(plan(`<g${attributes(1_001, 'xmlns:n')}/>`), 'too-many-namespaces')
      // Quoted values are skipped: `=`, quotes and `>` inside them count for nothing.
      const quoted = Array.from({ length: 1_000 }, (_, i) => ` data-q${i}='a=b "c=d" > e'`)
      expect(clean(plan(`<g${quoted.join('')}/>`)).svg).toBeDefined()
      // A thousand on each of many tags is fine: the limit is per tag.
      expect(clean(plan(`<g${attributes(1_000)}/><g${attributes(1_000)}/>`)).svg).toBeDefined()
    })
  })

  /**
   * The guard for the next quadratic construct: every construct, built at 512 KiB and at the 2 MiB a
   * plan may be, sanitised (or refused) at both. Run in WebKit by `npm run test:webkit`, where the
   * limits above were found; a construct WebKit parses in quadratic time fails here instead of
   * reaching Safari.
   *
   * /why growth, not a budget: a fixed wall-clock budget cannot tell a slow CI runner from a
   * quadratic parse (a linear row took 1.6 s in CI under coverage, 0.55 s locally). Four times
   * the input takes about four times as long when linear and sixteen when quadratic, so the
   * ratio of the fastest of three runs must stay under 8, their geometric middle, on any
   * machine. (At twice the input, 2 against 4, a linear row read 3.1 in a full WebKit run.) Times under 50 ms are noise and only
   * bounded; a 5 s ceiling at 2 MiB stays as a backstop. The limited constructs are rows too,
   * flooded: the scan refuses them in milliseconds, and a limit that stops working turns its row
   * quadratic.
   */
  describe('parse time grows linearly with the size of every construct, to 2 MiB', () => {
    const LARGE = PLAN_MAX_BYTES - 4_096
    const SMALL = Math.floor(LARGE / 4)
    const RATIO = 8
    const NOISE_MS = 50
    const CEILING_MS = 5_000
    type Built = (size: number) => string
    /** `unit` repeated to fill `size` bytes, inside `around`. */
    const filled =
      (unit: string, around: (inner: string) => string = plan): Built =>
      (size) =>
        around(unit.repeat(Math.floor(size / unit.length)))
    /** `before`, then `<g/>` to fill `size` bytes, then `after`. */
    const elementsBetween =
      (before: string, after = ''): Built =>
      (size) =>
        plan(
          `${before}${'<g/>'.repeat(Math.floor((size - before.length - after.length) / 4))}${after}`,
        )
    const nested: Built = (size) => {
      const depth = Math.floor(size / 7)
      return plan(`${'<g>'.repeat(depth)}<rect width="1" height="1"/>${'</g>'.repeat(depth)}`)
    }
    const groups = (count: number, each: number) =>
      Array.from(
        { length: count },
        (_, i) =>
          `<g${Array.from({ length: each }, (_, j) => ` xmlns:n${i * each + j}="u"`).join('')}>`,
      ).join('')
    const distinct = (count: number, name = 'a') =>
      Array.from({ length: count }, (_, i) => ` ${name}${i}="1"`).join('')

    /**
     * The fastest of three sanitises of each text, in ms, the two taken in turn; stops at the
     * first over the ceiling. /why the fastest, not the median: noise (a collection, another
     * process) only ever adds time, and in WebKit two slow runs of three once put a linear
     * stylesheet's median ratio at 3.95. /why in turn: all three runs at 1 MiB, then all three at
     * 2 MiB, left the later ones on a heap grown by the earlier, and a linear row read 3.1.
     */
    const fastestTimes = (texts: readonly string[]): number[] => {
      const fastest = texts.map(() => Number.POSITIVE_INFINITY)
      for (let run = 0; run < 3; run += 1) {
        for (const [index, text] of texts.entries()) {
          const started = performance.now()
          sanitise(text)
          const time = performance.now() - started
          fastest[index] = Math.min(fastest[index] ?? time, time)
          if (time > CEILING_MS) return fastest.map((t) => (Number.isFinite(t) ? t : time))
        }
      }
      return fastest
    }

    it.each<[string, Built]>([
      ['elements', filled('<g/>')],
      ['elements with text between', filled('<g>x</g>')],
      ['text', filled('x', (inner) => plan(`<text>${inner}</text>`))],
      ['character references in text', filled('&amp;', (inner) => plan(`<text>${inner}</text>`))],
      ['numeric references in text', filled('&#60;', (inner) => plan(`<text>${inner}</text>`))],
      ['a long attribute value', filled('a', (inner) => plan(`<g data-a="${inner}"/>`))],
      [
        'references in an attribute value',
        filled('&#38;', (inner) => plan(`<g data-a="${inner}"/>`)),
      ],
      [
        'spaces in a value, then a letter',
        filled(' ', (inner) => plan(`<use href="${inner}#x"/>`)),
      ],
      ['parentheses in a value', filled('a(', (inner) => plan(`<g fill="${inner}"/>`))],
      ['url() calls in a value', filled('url(#a) ', (inner) => plan(`<g fill="${inner}"/>`))],
      ['a long style attribute', filled('a', (inner) => plan(`<g style="fill: ${inner}"/>`))],
      ['a long stylesheet', filled('.a{fill:red}', (inner) => plan(`<style>${inner}</style>`))],
      ['deep nesting', nested],
      ['1,000 distinct attributes on each of many tags', filled(`<g${distinct(1_000)}/>`)],
      [
        '1,000 CDATA sections and 2,000 comments among elements',
        elementsBetween(`${'<![CDATA[x]]> '.repeat(1_000)}${'<!----> '.repeat(2_000)}`),
      ],
      [
        'the 200 namespace declarations allowed, in scope of every element',
        elementsBetween(groups(18, 11), '</g>'.repeat(18)),
      ],
      // The limited constructs, flooded: refused by the scan before parsing.
      ['comments (refused)', filled('<!---->', (inner) => plan(`<g>${inner}</g>`))],
      ['processing instructions (refused)', filled('<?a?>', (inner) => plan(`<g>${inner}</g>`))],
      ['CDATA sections (refused)', filled('<![CDATA[]]>', (inner) => plan(`<g>${inner}</g>`))],
      [
        'attributes on one start tag (refused)',
        (size) => plan(`<g${distinct(Math.floor(size / 12), 'b')}/>`),
      ],
      [
        'the review of #477: namespace declarations in scope (refused)',
        // Half the size in declarations, over 60 nested groups; the rest elements in scope.
        (size) =>
          elementsBetween(groups(60, Math.floor(size / 2 / 60 / 18)), '</g>'.repeat(60))(size),
      ],
    ])(
      '%s',
      (_label, build) => {
        const small = build(SMALL)
        const large = build(LARGE)
        expect(new TextEncoder().encode(large).byteLength).toBeLessThanOrEqual(PLAN_MAX_BYTES)
        const [smallMs = 0, largeMs = 0] = fastestTimes([small, large])
        const growth = `${Math.round(smallMs)} ms at 512 KiB, ${Math.round(largeMs)} ms at 2 MiB`
        if (largeMs >= NOISE_MS) expect(largeMs / smallMs, growth).toBeLessThan(RATIO)
        expect(largeMs, growth).toBeLessThan(CEILING_MS)
        // Long enough for a quadratic row to fail on its numbers rather than on a timeout: with
        // the CDATA limit disabled, the CDATA row took 42 s in WebKit and failed at a ratio of 16.7.
      },
      120_000,
    )
  })

  it('6. removes xml:id, so mm- names cannot arrive that way', () => {
    const { markup } = clean(plan('<g xml:id="mm-devices"><rect width="1" height="1"/></g>'))
    expect(markup).not.toMatch(/xml:id|mm-/)
  })
})

/**
 * The re-review of #367 at 8690a3b: the same classes again, each found with a bypass of the
 * first fix. Every case here failed first.
 */
describe('the security re-review of #367', () => {
  const huge = '<rect x="-100000" y="-100000" width="200000" height="200000"/>'

  it('A. strips overflow, transform and style from the root', () => {
    const { svg } = clean(
      plan(
        huge,
        'viewBox="0 0 100 100" overflow="visible" transform="scale(50)" style="fill: red"',
      ),
    )
    expect(svg.hasAttribute('overflow')).toBe(false)
    expect(svg.hasAttribute('transform')).toBe(false)
    expect(svg.hasAttribute('style')).toBe(false)
  })

  it('A. drops transform and overflow from CSS, and keeps transform= on inner elements', () => {
    const { svg } = clean(
      plan(`<style>svg { transform: scale(50) } .a { transform: rotate(1deg); fill: red }</style>
        <g id="g" transform="translate(5 5)" style="transform: scale(9); stroke: blue"><rect width="1" height="1"/></g>`),
    )
    const css = svg.querySelector('style')?.textContent ?? ''
    expect(css).not.toMatch(/transform/)
    expect(css).toMatch(/fill: red/)
    const group = svg.querySelector('#g')
    expect(group?.getAttribute('transform')).toBe('translate(5 5)')
    expect(group?.getAttribute('style')).not.toMatch(/transform/)
  })

  it('A. gives presentation attributes the CSS property allow-list', () => {
    const { svg } = clean(
      plan(`<rect id="r" width="1" height="1" overflow="visible" cursor="crosshair" clip="auto"
        fill="red" stroke-width="2"/><svg id="inner" overflow="visible"><rect width="1" height="1"/></svg>
        <linearGradient id="g"><stop id="s" offset="0.5" stop-color="red"/></linearGradient>`),
    )
    const rect = svg.querySelector('#r')
    expect(rect?.hasAttribute('overflow')).toBe(false)
    expect(rect?.hasAttribute('cursor')).toBe(false)
    expect(rect?.hasAttribute('clip')).toBe(false)
    expect(rect?.getAttribute('fill')).toBe('red')
    expect(rect?.getAttribute('stroke-width')).toBe('2')
    expect(rect?.getAttribute('width')).toBe('1')
    expect(svg.querySelector('#inner')?.hasAttribute('overflow')).toBe(false)
    expect(svg.querySelector('#s')?.getAttribute('offset')).toBe('0.5')
  })

  it('A. keeps a hostile plan inside a holder that uses PLAN_HOLDER_CSS, even unsanitised', () => {
    const holder = document.createElement('div')
    holder.style.cssText =
      'position: absolute; left: 300px; top: 300px; width: 200px; height: 200px'
    document.body.append(holder)
    const root = holder.attachShadow({ mode: 'open' })
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(PLAN_HOLDER_CSS)
    root.adoptedStyleSheets = [sheet]
    const raw = `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10" overflow="visible" transform="scale(50)"
      style="position: fixed; inset: 0; width: 100vw; height: 100vh">
      <style>svg { position: fixed !important; transform: scale(50) !important; overflow: visible !important }</style>${huge}</svg>`
    root.append(
      document.importNode(
        new DOMParser().parseFromString(raw, 'image/svg+xml').documentElement,
        true,
      ),
    )
    const box = holder.getBoundingClientRect()
    const drawn = (root.querySelector('svg') as SVGSVGElement).getBoundingClientRect()
    expect(drawn.left).toBeGreaterThanOrEqual(box.left - 1)
    expect(drawn.right).toBeLessThanOrEqual(box.right + 1)
    expect(drawn.top).toBeGreaterThanOrEqual(box.top - 1)
    expect(drawn.bottom).toBeLessThanOrEqual(box.bottom + 1)
    for (const [x, y] of [
      [box.left - 5, box.top + 100],
      [box.right + 5, box.top + 100],
      [box.left + 100, box.top - 5],
      [box.left + 100, box.bottom + 5],
    ])
      expect(document.elementFromPoint(x as number, y as number)).not.toBe(holder)
    holder.remove()
  })

  /** Sixty-one uses expanding to a million instances, with each reference spelled by `spell`. */
  const bomb = (spell: (id: string) => string) => {
    let defs = '<g id="l0"><rect width="1" height="1"/></g>'
    for (let level = 1; level <= 6; level += 1) {
      const uses = Array.from(
        { length: 10 },
        (_, i) => `<use href="#${spell(`l${level - 1}`)}" x="${i}"/>`,
      )
      defs += `<g id="l${level}">${uses.join('')}</g>`
    }
    return `<svg xmlns="${SVG_NS}" viewBox="0 0 100 100"><defs>${defs}</defs><use href="#${spell('l6')}"/></svg>`
  }

  it('B. refuses the <use> bomb with percent-encoded references, which the browser decodes', () => {
    expect(problemOf(bomb((id) => id.replace('l', '%6C')))).toBe('too-many-instances')
  })

  it('B. resolves an encoded reference, and removes a <use> that resolves to nothing', () => {
    const { svg, removed } = clean(
      plan(`<symbol id="door"><path d="M0 0h1"/></symbol><use id="encoded" href="#%64oor"/>
        <use id="dangling" href="#nowhere"/><use id="broken" href="#%E0%A4%A"/>`),
    )
    expect(svg.querySelector('#encoded')).not.toBeNull()
    // Kept in place, inert: no reference and nothing inside (#464 review, see below).
    for (const id of ['#dangling', '#broken']) {
      const use = svg.querySelector(id)
      expect(use?.hasAttribute('href')).toBe(false)
      expect(use?.childNodes.length).toBe(0)
    }
    expect(removed.externalReferences).toBe(2)
  })

  it('C. reads a raster data: URL as the URL parser does, controls and all', () => {
    const { markup, removed } = clean(
      plan(`<image width="5" height="5" href="&#x85;data:image/png;base64,AAAA"/>
        <image width="5" height="5" href="da&#x85;ta:image/png;base64,AAAA"/>
        <image id="ok" width="5" height="5" href=" data:image/png;base64,AAAA"/>`),
    )
    expect(markup).not.toContain('\u0085')
    expect(markup).toContain('id="ok"')
    expect(removed.unsafeUrls).toBe(2)
  })
})

/** The third-pass review of #367: markers that multiply, and filters that paint outside. */
describe('the third security review of #367', () => {
  /** A path of `n` vertices, three bytes each. */
  const path = (n: number) => `M0 0${' h1'.repeat(n)}`

  /**
   * `levels` markers, each a 100-vertex path whose marker-mid is the level below: 100^levels
   * paints if the nesting survived. 100 rather than 300 since #375 weights a marker by its
   * vertices: one level of 300 on 300 is over the budget, so it would be refused, not defused.
   */
  const markerBomb = (levels: number) => {
    let defs = ''
    for (let i = 0; i < levels; i += 1) {
      const nested = i > 0 ? ` marker-mid="url(#m${i - 1})"` : ''
      defs += `<marker id="m${i}" markerWidth="1" markerHeight="1"><path d="${path(100)}" stroke="black"${nested}/></marker>`
    }
    return plan(`<defs>${defs}</defs><path d="${path(100)}" marker-mid="url(#m${levels - 1})"/>`)
  }

  it('N1. drops marker-* inside a <marker>, so markers cannot nest', () => {
    const { svg } = clean(markerBomb(3))
    for (const element of svg.querySelectorAll('marker *'))
      for (const name of ['marker-start', 'marker-mid', 'marker-end'])
        expect(element.hasAttribute(name)).toBe(false)
  })

  it('N1. drops every marker property from CSS, so markers come only from attributes', () => {
    const { svg, markup } = clean(
      plan(`<marker id="m"><circle r="1"/></marker>
        <style>path { marker-mid: url(#m); stroke: red } g { marker: url(#m) }</style>
        <path id="p" d="M0 0 h1 h1" style="marker-start: url(#m); fill: blue"/>`),
    )
    expect(markup).not.toMatch(/marker-(start|mid|end)|marker:/)
    expect(svg.querySelector('style')?.textContent).toMatch(/stroke: red/)
    expect(svg.querySelector('#p')?.getAttribute('style')).toMatch(/fill: blue/)
  })

  it('N1. keeps a marker attribute outside markers', () => {
    const { svg } = clean(
      plan(
        '<marker id="arrow"><path d="M0 0 L1 1"/></marker><path id="p" d="M0 0 L5 5" marker-end="url(#arrow)"/>',
      ),
    )
    expect(svg.querySelector('#p')?.getAttribute('marker-end')).toBe('url(#arrow)')
  })

  it('N1. counts vertices times the marker against the instance budget', () => {
    // One level, 400,000 vertices: 1.2 MB, under the size limit, and 400,000 marker paints.
    const single = plan(
      `<marker id="m"><circle r="1"/></marker><path d="${path(400_000)}" marker-mid="url(#m)"/>`,
    )
    expect(problemOf(single)).toBe('too-many-instances')
    // Inherited from a group, the markers land on every path inside it.
    const paths = Array.from({ length: 200 }, () => `<path d="${path(300)}"/>`).join('')
    const inherited = plan(
      `<marker id="m"><circle r="1"/></marker><g marker-mid="url(#m)">${paths}</g>`,
    )
    expect(problemOf(inherited)).toBe('too-many-instances')
    // A marker reached again through <use> is multiplied by the use as well.
    const viaUse = plan(
      `<marker id="m"><circle r="1"/></marker><path id="p" d="${path(2_000)}" marker-mid="url(#m)"/>${'<use href="#p"/>'.repeat(60)}`,
    )
    expect(problemOf(viaUse)).toBe('too-many-instances')
  })

  it('N3. counts the referenced shape when the marker is set on a <use> (#375)', () => {
    // The copy of #p inherits the use's marker-mid, so it is painted once per vertex of #p.
    const onUse = plan(
      `<marker id="m"><circle r="1"/></marker><defs><path id="p" d="${path(200_000)}"/></defs><use href="#p" marker-mid="url(#m)"/>`,
    )
    expect(problemOf(onUse)).toBe('too-many-instances')
    // The same through a group: the use inside it inherits the group's marker.
    const throughGroup = plan(
      `<marker id="m"><circle r="1"/></marker><defs><path id="p" d="${path(200_000)}"/></defs><g marker-mid="url(#m)"><use href="#p"/></g>`,
    )
    expect(problemOf(throughGroup)).toBe('too-many-instances')
  })

  it('N3. still refuses a <use> cycle that carries a marker, rather than counting forever', () => {
    expect(
      problemOf(
        plan(
          `<marker id="m"><circle r="1"/></marker><g id="a" marker-mid="url(#m)"><path d="M0 0 h1"/><use href="#a"/></g>`,
        ),
      ),
    ).toBe('use-cycle')
  })

  it('N3. counts a marker through a long <use> chain without overflowing the stack (#404 review)', () => {
    // 20,000 links, each a use of the one before: within every size limit, and one call deep
    // per link for a counter that recursed.
    let chain = '<path id="u0" d="M0 0 h1"/>'
    for (let i = 1; i <= 20_000; i += 1) chain += `<use id="u${i}" href="#u${i - 1}"/>`
    const text = plan(
      `<marker id="m"><circle r="1"/></marker><defs>${chain}</defs><g marker-mid="url(#m)"><use href="#u20000"/></g>`,
    )
    // Refused, as the review asked, rather than thrown: every link in <defs> counts its whole
    // chain, which is over the budget long before twenty thousand.
    expect(() => sanitise(text)).not.toThrow()
    expect(problemOf(text)).toBe('too-many-instances')
  })

  it('N4. weights a marker by its vertices, not only its elements (#375)', () => {
    // 2,000 vertices each painting a 50,000-vertex marker: 10^8 vertices, in two elements.
    const heavy = plan(
      `<marker id="m"><path d="${path(50_000)}"/></marker><path d="${path(2_000)}" marker-mid="url(#m)"/>`,
    )
    expect(problemOf(heavy)).toBe('too-many-instances')
  })

  it('N1. accepts the arrowheads a drawing really has', () => {
    const lines = Array.from(
      { length: 200 },
      (_, i) => `<line x1="0" y1="${i}" x2="9" y2="${i}" marker-end="url(#a)"/>`,
    )
    expect(
      sanitise(plan(`<marker id="a"><path d="M0 0 L2 1 L0 2 z"/></marker>${lines.join('')}`)).ok,
    ).toBe(true)
  })

  it('N2. drops filter, clip-path and mask from the root, by attribute or by any rule that matches it', () => {
    const { svg } = clean(
      plan(
        `<style>svg { filter: drop-shadow(-250px -250px 0 lime) } svg:not(body > *) { clip-path: inset(1px) }
          * { mask: url(#k) } .wall { filter: blur(1px); fill: red }</style><mask id="k"/>`,
        'viewBox="0 0 100 100" filter="url(#o)" clip-path="url(#c)" mask="url(#k)"',
      ),
    )
    expect(svg.hasAttribute('filter')).toBe(false)
    expect(svg.hasAttribute('clip-path')).toBe(false)
    expect(svg.hasAttribute('mask')).toBe(false)
    const css = svg.querySelector('style')?.textContent ?? ''
    expect(css).not.toMatch(/drop-shadow|clip-path|mask/)
    expect(css).toMatch(/\.wall \{[^}]*filter: blur\(1px\)/)
  })

  it('N2. treats a rule with a pseudo-class or a sibling combinator as reaching the root (#375)', () => {
    // None of these match the root when the sanitiser asks, alone in a scratch shadow root: it
    // is not hovered, focused or targeted, and has no siblings. Each can match it once rendered.
    const { svg } = clean(
      plan(
        `<style>svg:hover { filter: drop-shadow(-250px -250px 0 lime) }
          svg:focus-within { clip-path: inset(1px) } svg:target { mask: url(#k) }
          svg:active { filter: url(#o) } div + svg { filter: url(#o) } div ~ svg { mask: url(#k) }
          .wall { filter: blur(1px); fill: red }</style><mask id="k"/>`,
      ),
    )
    const css = svg.querySelector('style')?.textContent ?? ''
    expect(css).not.toMatch(/drop-shadow|clip-path|mask|url\(#o\)/)
    expect(css).toMatch(/\.wall \{[^}]*filter: blur\(1px\)/)
  })

  it('N2. the holder turns off filter, clip-path and mask on the plan root', () => {
    const holder = document.createElement('div')
    holder.style.cssText = 'width: 100px; height: 100px'
    document.body.append(holder)
    const root = holder.attachShadow({ mode: 'open' })
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(PLAN_HOLDER_CSS)
    root.adoptedStyleSheets = [sheet]
    const raw = `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10"><style>svg { filter: drop-shadow(-250px -250px 0 lime) !important;
      clip-path: inset(1px) !important; mask: url(#k) !important }</style><rect width="1" height="1"/></svg>`
    root.append(
      document.importNode(
        new DOMParser().parseFromString(raw, 'image/svg+xml').documentElement,
        true,
      ),
    )
    const style = getComputedStyle(root.querySelector('svg') as SVGSVGElement)
    expect(style.filter).toBe('none')
    expect(style.clipPath).toBe('none')
    expect(style.maskImage).toBe('none')
    holder.remove()
  })
})

/**
 * The security review of #464: a room outline names its shape by child indexes, so the tree's
 * shape must not depend on the engine that sanitised it. A removal decided by the browser's CSS
 * or URL parser would shift every later sibling on one engine and not another, so those
 * decisions empty an element instead of removing it.
 */
describe('a structure that does not depend on the engine (#464 review)', () => {
  const kinds = (svg: SVGSVGElement) => [...svg.children].map((child) => child.localName)

  it('empties a <style> whose rules were all dropped, rather than removing it', () => {
    // `:-moz-any()` parses in Firefox and not in Chromium; `@import` goes everywhere.
    const { svg } = clean(
      `<svg xmlns="${SVG_NS}" viewBox="0 0 100 100"><style>:-moz-any(g) { fill: red }</style>` +
        '<style>@import url(x.css);</style><rect width="10" height="10"/><circle r="5"/></svg>',
    )
    expect(kinds(svg)).toEqual(['style', 'style', 'rect', 'circle'])
    expect(svg.children[1]?.textContent).toBe('')
  })

  it('empties a <use> that reaches nothing, so its siblings keep their places', () => {
    const { svg } = clean(
      `<svg xmlns="${SVG_NS}" ${XLINK} viewBox="0 0 100 100"><use href="#%E0%A4%A"><title>t</title></use>` +
        '<use xlink:href="#nowhere"/><rect width="10" height="10"/></svg>',
    )
    expect(kinds(svg)).toEqual(['use', 'use', 'rect'])
    for (const use of svg.querySelectorAll('use')) {
      expect(use.getAttributeNames()).toEqual([])
      expect(use.childNodes.length).toBe(0)
    }
  })

  it('counts an emptied <use> as nothing to draw (CodeRabbit)', () => {
    const only = (inner: string) =>
      `<svg xmlns="${SVG_NS}" ${XLINK} viewBox="0 0 100 100">${inner}</svg>`
    expect(problemOf(only('<use href="#missing"/>'))).toBe('nothing-drawable')
    expect(problemOf(only('<use xlink:href="#missing"/>'))).toBe('nothing-drawable')
    // A <use> that resolves still draws.
    expect(
      clean(only('<defs><path id="p" d="M0 0h1v1z"/></defs><use xlink:href="#p"/>')).svg,
    ).toBeDefined()
  })

  it('resolves no reference through an emptied <use>', () => {
    // `#a` reaches nothing and is emptied; `#b` points at `#a`, which now draws nothing.
    const { svg } = clean(
      plan('<use id="a" href="#nowhere"/><use id="b" href="#a"/><use id="c" href="#b"/>'),
    )
    expect(svg.querySelector('#a')?.hasAttribute('href')).toBe(false)
    expect(svg.querySelector('#c')?.getAttribute('href')).toBe('#b')
  })
})

/**
 * The security review of #464: an outline is drawn, hit and labelled from its shape's
 * attributes, so CSS may not move a shape away from them. Geometry properties go, in a
 * `<style>` and in a `style` attribute alike, and what renders is what the attributes say.
 */
describe('geometry only from attributes (#464 review)', () => {
  it('drops transform-origin, so a shape’s matrix is its transforms alone (CodeRabbit)', () => {
    const { markup, removed } = clean(
      plan(
        '<g transform="scale(2)" transform-origin="10 10"><rect transform="scale(2)" transform-origin="50% 50%" width="4" height="4"/></g>',
      ),
    )
    expect(markup).not.toContain('transform-origin')
    expect(markup).toContain('transform="scale(2)"')
    expect(removed.styleRules).toBe(2)
  })

  it('drops geometry properties from CSS, so the shape renders where its attributes put it', () => {
    const { svg, markup, removed } = clean(
      `<svg xmlns="${SVG_NS}" viewBox="0 0 1000 100">` +
        '<style>.moved { x: 500px; y: 50px } circle { cx: 900px; cy: 90px; r: 80px } ' +
        'ellipse { rx: 300px; ry: 300px } path { d: path("M500 0h10v10z") } .moved { fill: red }</style>' +
        '<rect class="moved" width="50" height="50" style="x: 600px"/>' +
        '<circle cx="5" cy="5" r="5"/><ellipse cx="20" cy="20" rx="5" ry="5"/><path d="M0 0h10v10z"/></svg>',
    )
    expect(markup).not.toMatch(/\b(?:x|y|cx|cy|r|rx|ry|d):/)
    expect(markup).toMatch(/fill: red/)
    // Nine as Chromium parses them; WebKit does not read `d` as a property, so it never
    // reaches the filter there.
    expect(removed.styleRules).toBeGreaterThanOrEqual(8)
    const holder = document.body.appendChild(document.createElement('div'))
    holder.attachShadow({ mode: 'open' }).append(svg)
    try {
      const box = (selector: string) => {
        const { x, y, width, height } = (
          svg.querySelector(selector) as SVGGraphicsElement
        ).getBBox()
        return [x, y, width, height]
      }
      expect(box('rect')).toEqual([0, 0, 50, 50])
      expect(box('circle')).toEqual([0, 0, 10, 10])
      expect(box('ellipse')).toEqual([15, 15, 10, 10])
      expect(box('path')).toEqual([0, 0, 10, 10])
    } finally {
      holder.remove()
    }
  })
})
