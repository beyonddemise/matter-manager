import { afterEach, describe, expect, it } from 'vitest'
import {
  eligibleShapes,
  outlineAt,
  shapeAt,
  shapeAtPoint,
  shapeOverlay,
} from '../../../src/ui/layouts/outline-shapes.js'
import { sanitisePlan } from '../../../src/ui/layouts/sanitise.js'

/**
 * Naming a shape of a plan by its structural path (#464): the child index of each element from
 * the root down, into the plan as `sanitisePlan` answers it.
 *
 * A path is stored data any member may have written, so resolving it is a read of untrusted
 * input: it may only land on a closed shape drawn in place (a `rect`, `polygon`, closed `path`,
 * `circle` or `ellipse` whose ancestors are all groups), never in `<defs>`, a clip path, a mask,
 * a pattern, a symbol or a marker, never on something with no area, and never outside the plan.
 * Anything else answers `undefined`, never an exception.
 */

const SVG_NS = 'http://www.w3.org/2000/svg'

/** A floor plan: two rooms, walls drawn as an open path, and definitions that draw nothing. */
const PLAN = `<svg xmlns="${SVG_NS}" viewBox="0 0 400 200">
  <defs><rect id="tile" width="10" height="10"/><clipPath id="c"><rect width="5" height="5"/></clipPath></defs>
  <g id="rooms">
    <rect width="160" height="200" fill="#fdf1d6"/>
    <g transform="translate(160 0)">
      <polygon points="0,0 240,0 240,200 0,200"/>
      <circle cx="120" cy="100" r="20"/>
    </g>
    <rect width="0" height="50"/>
  </g>
  <path d="M0 0 H400 V200 H0" fill="none" stroke="#333"/>
  <path d="M10 10 H50 V50 H10 Z"/>
  <ellipse cx="300" cy="180" rx="10" ry="5"/>
  <mask id="m"><rect width="400" height="200"/></mask>
  <text x="12" y="24">Kitchen</text>
</svg>`

function sanitised(text: string): SVGSVGElement {
  const result = sanitisePlan(new TextEncoder().encode(text))
  if (!result.ok) throw new Error(`fixture refused: ${result.problem.kind}`)
  return result.svg
}

/** The plan in the document, as the canvas shows it, so geometry can be asked of it. */
function rendered(text: string): SVGSVGElement {
  const host = document.createElement('div')
  host.style.width = '400px'
  host.style.height = '200px'
  document.body.append(host)
  const svg = document.importNode(sanitised(text), true)
  svg.setAttribute('width', '400')
  svg.setAttribute('height', '200')
  host.append(svg)
  return svg
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('eligibleShapes', () => {
  it('lists the closed shapes drawn in place, in document order, by path', () => {
    const shapes = eligibleShapes(sanitised(PLAN))
    expect(shapes.map(({ path, element }) => [path, element.localName])).toEqual([
      [[1, 0], 'rect'],
      [[1, 1, 0], 'polygon'],
      [[1, 1, 1], 'circle'],
      [[3], 'path'],
      [[4], 'ellipse'],
    ])
  })
})

describe('shapeAt', () => {
  const plan = sanitised(PLAN)

  it('resolves a path to its shape', () => {
    expect(shapeAt(plan, [1, 1, 0])?.localName).toBe('polygon')
    expect(shapeAt(plan, [4])?.localName).toBe('ellipse')
  })

  it.each<[string, readonly number[]]>([
    ['a group', [1]],
    ['a shape in <defs>', [0, 0]],
    ['a shape in a clip path', [0, 1, 0]],
    ['a shape in a mask', [5, 0]],
    ['a rectangle with no area', [1, 2]],
    ['an open path', [2]],
    ['text', [6]],
    ['an index past the children', [40]],
    ['a path through a shape', [1, 0, 0]],
    ['nothing', []],
  ])('answers nothing for %s', (_label, path) => {
    expect(shapeAt(plan, path)).toBeUndefined()
  })

  it('never throws, whatever the path holds', () => {
    for (const path of [[-1], [0.5], [Number.NaN], ['0'], [1e300]] as unknown as number[][]) {
      expect(shapeAt(plan, path)).toBeUndefined()
    }
  })

  it('answers nothing for a polygon or ellipse with no area', () => {
    const flat = sanitised(`<svg xmlns="${SVG_NS}" viewBox="0 0 10 10">
      <polygon points="0,0 5,5 10,10"/><ellipse cx="1" cy="1" rx="3" ry="0"/><circle r="-2"/>
      <rect width="4" height="4"/></svg>`)
    expect([0, 1, 2, 3].map((index) => shapeAt(flat, [index])?.localName)).toEqual([
      undefined,
      undefined,
      undefined,
      'rect',
    ])
  })
})

describe('shapeAtPoint and outlineAt (in the rendered plan)', () => {
  it('finds the smallest shape under a point, through the groups’ transforms', () => {
    const svg = rendered(PLAN)
    // The circle sits at 280,100 after its group's translate, inside the polygon.
    expect(shapeAtPoint(svg, 280, 100)).toEqual([1, 1, 1])
    expect(shapeAtPoint(svg, 200, 20)).toEqual([1, 1, 0])
    expect(shapeAtPoint(svg, 30, 30)).toEqual([3])
    expect(shapeAtPoint(svg, 80, 150)).toEqual([1, 0])
  })

  it('names the outline under a point, the smallest when outlines nest', () => {
    const svg = rendered(PLAN)
    const outlines = [
      { room: 'Ground Floor/Living', shape: [1, 1, 0] },
      { room: 'Ground Floor/Living/Rug', shape: [1, 1, 1] },
      { room: 'Ground Floor/Kitchen', shape: [1, 0] },
      { room: 'Ground Floor/Gone', shape: [1, 2] },
    ]
    expect(outlineAt(svg, outlines, 280, 100)?.room).toBe('Ground Floor/Living/Rug')
    expect(outlineAt(svg, outlines, 200, 180)?.room).toBe('Ground Floor/Living')
    expect(outlineAt(svg, outlines, 10, 190)?.room).toBe('Ground Floor/Kitchen')
    expect(outlineAt(svg, outlines, 30, 30)?.room).toBe('Ground Floor/Kitchen')
    expect(outlineAt(svg, [], 1, 1)).toBeUndefined()
  })

  /**
   * A marker exactly on an edge (security review of #464). Whether `isPointInFill` counts a
   * boundary point differs between engines, so the answer must not rest on it: a shape's edge
   * belongs to the shape, and on a wall shared by two rooms of equal size the room first by code
   * point wins, whatever order the outlines come in.
   */
  it('decides a point on an edge or a shared wall the same way, in any order', () => {
    const svg = rendered(
      `<svg xmlns="${SVG_NS}" viewBox="0 0 400 200"><rect width="200" height="200"/>` +
        '<rect x="200" width="200" height="200"/><g transform="translate(300 100)">' +
        '<path d="M-50 -50H50V50H-50Z"/></g></svg>',
    )
    const kitchen = { room: 'Ground Floor/Kitchen', shape: [0] }
    const hall = { room: 'Ground Floor/Hall', shape: [1] }
    const rug = { room: 'Ground Floor/Hall/Rug', shape: [2, 0] }
    for (const outlines of [
      [kitchen, hall, rug],
      [rug, hall, kitchen],
    ]) {
      // The shared wall, its ends, and the plan's own corners and edges.
      expect(outlineAt(svg, outlines, 200, 100)?.room).toBe('Ground Floor/Hall')
      expect(outlineAt(svg, outlines, 200, 0)?.room).toBe('Ground Floor/Hall')
      expect(outlineAt(svg, outlines, 0, 0)?.room).toBe('Ground Floor/Kitchen')
      expect(outlineAt(svg, outlines, 0, 200)?.room).toBe('Ground Floor/Kitchen')
      expect(outlineAt(svg, outlines, 400, 200)?.room).toBe('Ground Floor/Hall')
      // The edge of a smaller room inside a larger one, through its group's transform.
      expect(outlineAt(svg, outlines, 250, 100)?.room).toBe('Ground Floor/Hall/Rug')
      expect(outlineAt(svg, outlines, 350, 150)?.room).toBe('Ground Floor/Hall/Rug')
      // Just outside every shape.
      expect(outlineAt(svg, outlines, 401, 100)).toBeUndefined()
    }
    // The same rule picks a shape while outlining: the later in document order on a tie.
    expect(shapeAtPoint(svg, 200, 100)).toEqual([1])
    expect(shapeAtPoint(svg, 0, 0)).toEqual([0])
    expect(shapeAtPoint(svg, 250, 50)).toEqual([2, 0])
  })
})

describe('reading a shape’s transform (CodeRabbit on #472)', () => {
  it('leaves the transform attributes as they were written', () => {
    const svg = rendered(
      `<svg xmlns="${SVG_NS}" viewBox="0 0 400 200"><g transform="translate(10 0) scale(2)">` +
        '<rect transform="rotate(0) translate(1 1)" width="10" height="10"/></g></svg>',
    )
    shapeOverlay(svg, [0, 0])
    shapeAtPoint(svg, 15, 5)
    // WebKit rewrites the attribute on `consolidate()`; Chromium collapses the live list.
    expect(svg.querySelector('g')?.getAttribute('transform')).toBe('translate(10 0) scale(2)')
    expect((svg.querySelector('g') as SVGGElement).transform.baseVal.numberOfItems).toBe(2)
    expect(svg.querySelector('rect')?.getAttribute('transform')).toBe('rotate(0) translate(1 1)')
  })

  it('keeps a tiny scale, rather than rounding it to nothing', () => {
    const svg = sanitised(
      `<svg xmlns="${SVG_NS}" viewBox="0 0 400 200">` +
        '<rect transform="scale(0.0000001)" width="100000000" height="100000000"/></svg>',
    )
    const numbers = shapeOverlay(svg, [0])
      ?.transform.match(/[-\d.e]+/g)
      ?.map(Number)
    expect(numbers?.[0]).toBeCloseTo(1e-7, 12)
    expect(numbers?.[3]).toBeCloseTo(1e-7, 12)
  })
})

describe('shapeOverlay', () => {
  it('copies only the geometry, and the shape’s transform as a matrix', () => {
    const plan = sanitised(`<svg xmlns="${SVG_NS}" viewBox="0 0 10 10">
      <g transform="translate(5 0)"><rect x="1" y="2" width="3" height="4" rx="1" fill="red"
        class="room" style="stroke: blue" transform="scale(2)"/></g></svg>`)
    const overlay = shapeOverlay(plan, [0, 0])

    expect(overlay).toEqual({
      tag: 'rect',
      geometry: { x: '1', y: '2', width: '3', height: '4', rx: '1' },
      transform: 'matrix(2 0 0 2 5 0)',
    })
  })

  it('answers nothing for a path that names no eligible shape', () => {
    expect(shapeOverlay(sanitised(PLAN), [2])).toBeUndefined()
  })
})
