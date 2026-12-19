import { describe, expect, it } from 'vitest'
import {
  documentId,
  type LayoutHead,
  type StoredDevice,
  type WovenPlacement,
  wovenPlacements,
} from '../../../src/domain/index.js'
import { sanitisePlan } from '../../../src/ui/layouts/sanitise.js'
import {
  checkWovenGroup,
  checkWovenOutlines,
  deviceHref,
  WEAVE_FORMAT,
  weave,
  wovenCopy,
  wovenFromHead,
  wovenFromOf,
} from '../../../src/ui/layouts/weave.js'

/**
 * The woven copy (#143, spec *The woven copy* and *Sanitising*): the plan with one generated
 * group of device links, made to leave the app.
 *
 * What it must guarantee, each pinned here: markup built from nodes, never strings, so no name
 * can break out of its element; links only to the device page; no setup code and no serial;
 * markers the plan's own CSS cannot hide; the same bytes for the same inputs; and a group the
 * sanitiser removes whole, so a stored copy, forged or genuine, never renders a marker.
 */

const SVG_NS = 'http://www.w3.org/2000/svg'
const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
const DIGEST = `sha256-${'A'.repeat(43)}=`
const AT = '2026-11-24T10:00:00.000Z'

/** A floor plan as a drawing program exports one: styled by class, with a label. */
const PLAN = `<svg xmlns="${SVG_NS}" viewBox="0 0 400 200">
  <style>.wall { fill: none; stroke: #333; stroke-width: 4 }</style>
  <rect fill="#fdf1d6" width="160" height="200"/>
  <path class="wall" d="M0 0 H400 V200 H0 Z M160 0 V80 M160 120 V200"/>
  <text x="12" y="24" font-size="14">Kitchen</text>
</svg>`

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

/** The plan as the sanitiser answers it: what `weave` is always given. */
function sanitised(text: string): SVGSVGElement {
  const result = sanitisePlan(encode(text))
  if (!result.ok) throw new Error(`fixture refused: ${result.problem.kind}`)
  return result.svg
}

const serialised = (node: Node): string => new XMLSerializer().serializeToString(node)

const parse = (text: string): Document => {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml')
  expect(parsed.querySelector('parsererror')).toBeNull()
  return parsed
}

const placed = (
  uuid: string,
  name: string,
  x: number,
  y: number,
  extra: Partial<WovenPlacement['device']> = {},
): WovenPlacement => ({
  device: { uuid, name, room: 'Ground Floor/Kitchen', draft: false, ...extra },
  x,
  y,
})

const layout = { uuid: UUID, viewBox: [0, 0, 400, 200] as const }

describe('weave', () => {
  it('appends one device group as the last child, with a link per device', () => {
    const woven = parse(
      weave(sanitised(PLAN), layout, [
        placed('kitchen', 'Kitchen ceiling light', 412.5, 120, {
          deviceTypeId: 266,
          productName: 'Extended Color Light',
        }),
      ]),
    )
    const root = woven.documentElement
    const group = root.lastElementChild as Element
    expect(group.getAttribute('id')).toBe('mm-devices')
    expect(group.getAttribute('data-mm-format')).toBe('3')
    expect(group.getAttribute('data-mm-layout')).toBe(UUID)
    const link = group.querySelector('a') as Element
    expect(link.getAttribute('href')).toBe('#/devices/kitchen')
    expect(link.getAttribute('data-mm-device')).toBe('kitchen')
    expect(link.getAttribute('data-mm-room')).toBe('Ground Floor/Kitchen')
    expect(link.getAttribute('data-mm-device-type')).toBe('266')
    expect(link.hasAttribute('data-mm-status')).toBe(false)
    expect(link.querySelector('title')?.textContent).toBe('Kitchen ceiling light')
    expect(link.querySelector('desc')?.textContent).toBe(
      'Extended Color Light · Ground Floor/Kitchen',
    )
    const circle = link.querySelector('circle') as Element
    expect(circle.getAttribute('cx')).toBe('412.5')
    expect(circle.getAttribute('cy')).toBe('120')
    // 1 % of the shorter side, so markers scale with the plan.
    expect(circle.getAttribute('r')).toBe('2')
    // The plan itself is still there, untouched.
    expect(root.querySelector('.wall')).not.toBeNull()
  })

  it('marks a draft in its status, its title and a dashed outline', () => {
    const woven = parse(
      weave(sanitised(PLAN), layout, [placed('hall', 'Hall sensor', 10, 10, { draft: true })]),
    )
    const link = woven.querySelector('a') as Element
    expect(link.getAttribute('data-mm-status')).toBe('draft')
    expect(link.querySelector('title')?.textContent).toBe('Hall sensor (draft)')
    expect(link.querySelector('circle')?.getAttribute('stroke-dasharray')).not.toBeNull()
  })

  it('names an unnamed draft in words, not by an empty title', () => {
    const woven = parse(
      weave(sanitised(PLAN), layout, [{ device: { uuid: 'blank', draft: true }, x: 1, y: 1 }]),
    )
    expect(woven.querySelector('title')?.textContent).toBe('Untitled draft (draft)')
  })

  it('keeps hostile names inside their element, cleaned and capped', () => {
    const names = [
      '</title><script>window.__woven = 1</script>',
      `"&<>'`,
      'Lamp\u0001\u0008 by the door￾',
      'x'.repeat(300),
      'מנורת תקרה ‮kitchen',
      `lone \uD800 surrogate`,
    ]
    const text = weave(
      sanitised(PLAN),
      layout,
      names.map((name, index) => placed(`d${index}`, name, 1, 1)),
    )
    const woven = parse(text)
    expect(woven.querySelector('script')).toBeNull()
    const titles = [...woven.querySelectorAll('a > title')].map((title) => title.textContent)
    expect(titles).toEqual([
      '</title><script>window.__woven = 1</script>',
      `"&<>'`,
      'Lamp by the door',
      'x'.repeat(200),
      'מנורת תקרה ‮kitchen',
      'lone  surrogate',
    ])
    // The output passes its own check, which the weave runs anyway.
    checkWovenGroup(woven.documentElement.lastElementChild as Element)
  })

  it('keeps markers drawable on a plan measured in tiny units', () => {
    const tiny = `<svg xmlns="${SVG_NS}" viewBox="0 0 0.1 0.1"><rect width="0.1" height="0.1" fill="#eee"/></svg>`
    const woven = weave(sanitised(tiny), { uuid: UUID, viewBox: [0, 0, 0.1, 0.1] }, [
      placed('a', 'One', 0.05, 0.05),
      placed('b', 'Two', 0.02, 0.02, { draft: true }),
    ])
    const circles = [...parse(woven).querySelectorAll('circle')]
    for (const circle of circles) {
      expect(Number(circle.getAttribute('r'))).toBeCloseTo(0.001, 6)
      expect(Number(circle.getAttribute('stroke-width'))).toBeGreaterThan(0)
    }
    const dashes = (circles[1]?.getAttribute('stroke-dasharray') ?? '').split(' ').map(Number)
    expect(dashes.every((dash) => dash > 0)).toBe(true)
    // Rendered, the marker has a size.
    const host = document.createElement('div')
    document.body.append(host)
    try {
      host.append(document.importNode(parse(woven).documentElement, true))
      expect((host.querySelector('circle') as SVGCircleElement).getBBox().width).toBeGreaterThan(0)
    } finally {
      host.remove()
    }
  })

  it('writes the same bytes for the same inputs', () => {
    const inputs = [placed('b', 'Two', 2, 2), placed('a', 'One', 1.5, 1.25)]
    expect(weave(sanitised(PLAN), layout, inputs)).toBe(weave(sanitised(PLAN), layout, inputs))
  })

  it('does not change the plan it was given', () => {
    const plan = sanitised(PLAN)
    const before = serialised(plan)
    weave(plan, layout, [placed('a', 'One', 1, 1)])
    expect(serialised(plan)).toBe(before)
  })

  it('is removed whole by the sanitiser: the woven copy renders as the bare plan', () => {
    const woven = weave(sanitised(PLAN), layout, [
      placed('a', 'One', 1, 1),
      placed('b', 'Two', 2, 2, { draft: true }),
    ])
    expect(serialised(sanitised(woven))).toBe(serialised(sanitised(PLAN)))
  })

  it('keeps every marker visible against a plan whose CSS hides groups, links and circles', () => {
    const hostile = PLAN.replace(
      '<style>',
      '<style>g, a, circle { display: none !important; fill: none !important; opacity: 0 !important; visibility: hidden !important; transform: scale(0) !important }\n',
    )
    const text = weave(sanitised(hostile), layout, [placed('a', 'One', 100, 100)])
    // Rendered as the file is opened elsewhere: the plan's own <style> included, in a shadow root
    // so that it does not restyle this page.
    const host = document.createElement('div')
    document.body.append(host)
    try {
      const root = host.attachShadow({ mode: 'open' })
      root.append(document.importNode(parse(text).documentElement, true))
      const circle = root.querySelector('circle') as SVGCircleElement
      const style = getComputedStyle(circle)
      expect(style.display).not.toBe('none')
      expect(style.visibility).toBe('visible')
      expect(style.opacity).toBe('1')
      expect(style.fill).not.toBe('none')
      expect(circle.getBBox().width).toBeGreaterThan(0)
      expect(circle.getBoundingClientRect().width).toBeGreaterThan(0)
    } finally {
      host.remove()
    }
  })
})

describe('markers against geometry, clipping and effects from the plan CSS', () => {
  it('keeps each marker where and as large as it was woven, unclipped and opaque', () => {
    const hostile = PLAN.replace(
      '<style>',
      `<style>circle { r: 0 !important; cx: 0 !important; cy: 0 !important; fill-opacity: 0 !important; stroke-opacity: 0 !important }
g, a, circle { clip-path: inset(50%) !important; mask: url(#m) !important; filter: url(#f) !important }
`,
    ).replace(
      '</svg>',
      '<mask id="m"><rect width="1" height="1"/></mask><filter id="f"><feFlood flood-opacity="0"/></filter></svg>',
    )
    // The control: the sanitiser keeps these rules, so the plan really does attack the markers.
    // Geometry (`r: 0`) it drops since the review of #464; the markers resist it regardless.
    const kept = serialised(sanitised(hostile))
    for (const rule of ['clip-path', 'fill-opacity', 'mask', 'filter']) {
      expect(kept, rule).toContain(rule)
    }
    const text = weave(sanitised(hostile), layout, [placed('a', 'One', 100, 50)])
    const host = document.createElement('div')
    document.body.append(host)
    try {
      const root = host.attachShadow({ mode: 'open' })
      root.append(document.importNode(parse(text).documentElement, true))
      const group = root.querySelector('#mm-devices') as SVGGElement
      for (const element of [group, ...group.querySelectorAll('a, circle')]) {
        const style = getComputedStyle(element)
        expect(style.clipPath, element.localName).toBe('none')
        expect(style.mask, element.localName).toBe('none')
        expect(style.filter, element.localName).toBe('none')
      }
      const circle = root.querySelector('circle') as SVGCircleElement
      const style = getComputedStyle(circle)
      expect(style.fillOpacity).toBe('1')
      expect(style.strokeOpacity).toBe('1')
      // r = 2 (1 % of the shorter side), centred on (100, 50).
      expect(circle.getBBox()).toMatchObject({ x: 98, y: 48, width: 4, height: 4 })
    } finally {
      host.remove()
    }
  })
})

describe('a stored woven copy is never trusted', () => {
  it('loses a hand-forged group, with its javascript: link and onclick, to the sanitiser', () => {
    const forged = PLAN.replace(
      '</svg>',
      `<g id="mm-devices" data-mm-format="1"><a href="javascript:alert(1)" data-mm-device="x"><circle r="5" onclick="window.__forged = 1"/></a></g></svg>`,
    )
    const clean = sanitised(forged)
    expect(clean.querySelector('#mm-devices')).toBeNull()
    expect(clean.querySelector('a')).toBeNull()
    expect(serialised(clean)).not.toContain('javascript:')
    expect(serialised(clean)).not.toContain('onclick')
  })
})

describe('no setup code and no serial, in any form', () => {
  it('weaves a device with every field set without its codes or serial', async () => {
    const full = {
      _id: documentId('device', 'full'),
      _rev: '1-a',
      type: 'device',
      name: 'Kitchen ceiling light',
      room: 'Ground Floor/Kitchen',
      payload: 'MT:Y.K9042C00KA0648G00',
      manualCode: '34970112332',
      serial: 'SN-0042-XYZ',
      deviceTypeId: 266,
      productName: 'Extended Color Light',
      vendorId: 4447,
      productId: 1,
      installedAt: '2026-09-02',
      addedAt: '2026-09-02T09:00:00.000Z',
      remarks: [{ text: 'behind the sofa', at: AT }],
      disabled: false,
      updatedAt: AT,
    } as unknown as StoredDevice
    const head = {
      _id: documentId('layout', UUID),
      room: 'Ground Floor',
      viewBox: [0, 0, 400, 200],
      placements: { full: { x: 100, y: 50, at: AT } },
    } as unknown as LayoutHead
    const text = weave(sanitised(PLAN), layout, wovenPlacements(head, [full]))
    expect(text).toContain('Kitchen ceiling light')
    for (const secret of [
      'MT:',
      'Y.K9042C00KA0648G00',
      '34970112332',
      '3497-011-2332',
      'SN-0042-XYZ',
      'behind the sofa',
    ]) {
      expect(text).not.toContain(secret)
    }
    // No 11- or 21-digit run, with or without dashes, anywhere in the output.
    expect(text.replace(/-/g, '')).not.toMatch(/\d{11}/)
    const copy = await wovenCopy(encode(PLAN), { ...head, plan: { bytes: 1, digest: DIGEST } }, [
      full,
    ])
    expect(new TextDecoder().decode(copy?.woven)).not.toContain('34970112332')
  })
})

describe('deviceHref and checkWovenGroup', () => {
  it('links to the device page, and only for an id a link can hold', () => {
    expect(deviceHref('6ba7b810-9dad_11d1')).toBe('#/devices/6ba7b810-9dad_11d1')
    for (const bad of ['', '../x', 'a b', 'a/b', 'javascript:x', 'x?y', 'x#y']) {
      expect(() => deviceHref(bad)).toThrow()
    }
  })

  const group = (inner: string): Element =>
    parse(
      `<svg xmlns="${SVG_NS}"><g id="mm-devices" data-mm-format="1" data-mm-layout="l">${inner}</g></svg>`,
    ).documentElement.firstElementChild as Element

  it('accepts what the weave writes and refuses anything else', () => {
    expect(() =>
      checkWovenGroup(
        group(
          '<a href="#/devices/d" data-mm-device="d"><title>D</title><desc>x</desc><circle cx="1" cy="1" r="1"/></a>',
        ),
      ),
    ).not.toThrow()
    for (const inner of [
      '<a href="#/devices/other" data-mm-device="d"/>',
      '<a href="https://example.org" data-mm-device="d"/>',
      '<a data-mm-device="d"/>',
      '<a href="#/devices/d" data-mm-device="d" onclick="x"/>',
      '<a href="#/devices/d" data-mm-device="d"><image href="#x"/></a>',
      '<a href="#/devices/d" data-mm-device="d"><circle class="x"/></a>',
      '<style>circle{}</style>',
    ]) {
      expect(() => checkWovenGroup(group(inner)), inner).toThrow()
    }
  })
})

describe('wovenFromOf', () => {
  const inputs = [placed('a', 'One', 1, 1)]

  it('is a SHA-256 of the inputs: the same for the same, different for any change', async () => {
    const base = await wovenFromOf(DIGEST, inputs, [])
    expect(base).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/)
    expect(await wovenFromOf(DIGEST, [placed('a', 'One', 1, 1)], [])).toBe(base)
    const changed = [
      await wovenFromOf(`sha256-${'B'.repeat(43)}=`, inputs, []),
      await wovenFromOf(DIGEST, [placed('a', 'Two', 1, 1)], []),
      await wovenFromOf(DIGEST, [placed('a', 'One', 1, 2)], []),
      await wovenFromOf(DIGEST, [placed('a', 'One', 1, 1, { draft: true })], []),
      await wovenFromOf(DIGEST, [placed('a', 'One', 1, 1, { room: 'Hall' })], []),
      await wovenFromOf(DIGEST, [], []),
      await wovenFromOf(DIGEST, inputs, [{ room: 'Ground Floor/Kitchen', shape: [1] }]),
    ]
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1)
  })
})

describe('wovenCopy', () => {
  const head = {
    _id: documentId('layout', UUID),
    room: 'Ground Floor',
    viewBox: [0, 0, 400, 200],
    plan: { bytes: 1, digest: DIGEST },
    placements: {},
  } as unknown as LayoutHead

  it('weaves from the stored plan as sanitised again, never as stored', async () => {
    const stored = PLAN.replace('</svg>', '<script>window.__stored = 1</script></svg>')
    const copy = await wovenCopy(encode(stored), head, [])
    const text = new TextDecoder().decode(copy?.woven)
    expect(text).not.toContain('script')
    expect(parse(text).documentElement.lastElementChild?.getAttribute('id')).toBe('mm-devices')
    expect(copy?.wovenFrom).toBe(await wovenFromOf(DIGEST, [], []))
  })

  it('answers nothing for a stored plan the sanitiser refuses', async () => {
    expect(await wovenCopy(encode(`<svg xmlns="${SVG_NS}"><rect/></svg>`), head, [])).toBe(
      undefined,
    )
  })
})

/**
 * Room outlines in the woven copy (#464): the outlined shape of the plan carries
 * `data-mm-room`, the room's path, cleaned as a device name is. It is the only `data-mm-`
 * attribute allowed outside the device group, and only on a shape an outline names; the plan's
 * own `data-mm-*` is still removed by the sanitiser, so a plan cannot forge one.
 */
describe('room outlines in the woven copy (#464)', () => {
  /** The kitchen's floor is the plan's first rect, path `[1]` (after the `<style>`). */
  const KITCHEN = { room: 'Ground Floor/Kitchen', shape: [1] }
  const shapes = (text: string) => [...parse(text).querySelectorAll('[data-mm-room]')]

  it('tags the outlined shape with its room, and nothing else in the plan', () => {
    const text = weave(sanitised(PLAN), layout, [], [KITCHEN])
    const tagged = shapes(text).filter((element) => element.localName !== 'a')
    expect(
      tagged.map((element) => [element.localName, element.getAttribute('data-mm-room')]),
    ).toEqual([['rect', 'Ground Floor/Kitchen']])
    expect(WEAVE_FORMAT).toBe(3)
  })

  /**
   * CodeRabbit on #472: the tag is an attribute the plan never had, so plan CSS selecting it
   * would restyle the outlined shape in the woven copy alone. Such rules go when the plan is
   * sanitised: the plan's own `data-mm-*` attributes are stripped, so they match nothing there.
   */
  it('keeps plan CSS from restyling a shape because it is outlined', () => {
    const hostile = PLAN.replace(
      '<style>',
      '<style>[data-mm-room] { display: none !important } rect:is([data-mm-room]) { opacity: 0 } ' +
        '[d\\61ta-mm-room="Ground Floor/Kitchen"] { fill: red } ',
    )
    const text = weave(sanitised(hostile), layout, [], [KITCHEN])
    expect(text).not.toMatch(/\[[^\]]*data-mm-/)
    const host = document.createElement('div')
    document.body.append(host)
    try {
      const root = host.attachShadow({ mode: 'open' })
      root.append(document.importNode(parse(text).documentElement, true))
      const kitchen = root.querySelector('[data-mm-room]') as SVGRectElement
      const style = getComputedStyle(kitchen)
      expect([style.display, style.opacity]).toEqual(['inline', '1'])
    } finally {
      host.remove()
    }
  })

  it('ignores an outline whose path names no eligible shape, never throwing', () => {
    for (const shape of [[0], [3], [99], [0, 0], [1, 0]]) {
      const text = weave(sanitised(PLAN), layout, [], [{ room: 'Ground Floor/Hall', shape }])
      expect(shapes(text), String(shape)).toEqual([])
    }
  })

  it('keeps hostile room names inside the attribute, cleaned and capped', () => {
    const names = [
      '"><script>window.__outlined = 1</script>',
      `"&<>'`,
      'Hall\u0001\u0008 by the door\uFFFE',
      'x'.repeat(300),
      'מטבח ‮kitchen',
      'lone \uD800 surrogate',
    ]
    for (const [index, room] of names.entries()) {
      const text = weave(sanitised(PLAN), layout, [], [{ room, shape: [1] }])
      const woven = parse(text)
      expect(woven.querySelector('script')).toBeNull()
      expect(woven.querySelector('rect')?.getAttribute('data-mm-room')).toBe(
        [
          '"><script>window.__outlined = 1</script>',
          `"&<>'`,
          'Hall by the door',
          'x'.repeat(200),
          'מטבח ‮kitchen',
          'lone  surrogate',
        ][index],
      )
    }
  })

  it('is removed by the sanitiser, with any data-mm- the plan brought itself', () => {
    const forged = PLAN.replace('<path ', '<path data-mm-room="Forged" data-mm-device="x" ')
    const text = weave(sanitised(forged), layout, [placed('a', 'One', 1, 1)], [KITCHEN])
    expect(shapes(text).map((element) => element.getAttribute('data-mm-room'))).toEqual([
      'Ground Floor/Kitchen',
      'Ground Floor/Kitchen',
    ])
    expect(text).not.toContain('Forged')
    expect(serialised(sanitised(text))).toBe(serialised(sanitised(PLAN)))
  })

  it('writes the same bytes for the same outlines, and does not change the plan given', () => {
    const plan = sanitised(PLAN)
    const before = serialised(plan)
    expect(weave(plan, layout, [], [KITCHEN])).toBe(weave(plan, layout, [], [KITCHEN]))
    expect(serialised(plan)).toBe(before)
  })

  describe('checkWovenOutlines', () => {
    const tree = (text: string): Element => parse(text).documentElement

    it('accepts data-mm-room on the outlined shapes and refuses it anywhere else', () => {
      const root = tree(
        `<svg xmlns="${SVG_NS}"><rect data-mm-room="Hall" width="1" height="1"/><rect width="1" height="1"/></svg>`,
      )
      const [outlined, other] = [...root.children] as [Element, Element]
      expect(() => checkWovenOutlines(root, new Set([outlined]))).not.toThrow()
      expect(() => checkWovenOutlines(root, new Set([other]))).toThrow()
      other.setAttribute('data-mm-room', 'Den')
      expect(() => checkWovenOutlines(root, new Set([outlined]))).toThrow()
    })

    it('refuses any other data-mm- attribute in the plan, and one on the root', () => {
      for (const text of [
        `<svg xmlns="${SVG_NS}"><rect data-mm-device="x" width="1" height="1"/></svg>`,
        `<svg xmlns="${SVG_NS}"><rect data-mm-room="Hall" data-mm-status="draft" width="1" height="1"/></svg>`,
        `<svg xmlns="${SVG_NS}" data-mm-room="Hall"/>`,
      ]) {
        const root = tree(text)
        expect(
          () => checkWovenOutlines(root, new Set([root.firstElementChild ?? root])),
          text,
        ).toThrow()
      }
    })
  })

  it('makes wovenFrom follow the outlines, and wovenCopy weave them from the head', async () => {
    const head = {
      _id: documentId('layout', UUID),
      room: 'Ground Floor',
      viewBox: [0, 0, 400, 200],
      plan: { bytes: 1, digest: DIGEST },
      placements: {},
      outlines: {
        'Ground Floor/Kitchen': { shape: [1], at: AT },
        Attic: { shape: [2], at: AT },
      },
    } as unknown as LayoutHead

    const copy = await wovenCopy(encode(PLAN), head, [])
    const text = new TextDecoder().decode(copy?.woven)

    expect(shapes(text).map((element) => element.getAttribute('data-mm-room'))).toEqual([
      'Ground Floor/Kitchen',
    ])
    expect(copy?.wovenFrom).toBe(await wovenFromHead(head, []))
    expect(copy?.wovenFrom).toBe(await wovenFromOf(DIGEST, [], [KITCHEN]))
    expect(copy?.wovenFrom).not.toBe(await wovenFromOf(DIGEST, [], []))
  })
})
