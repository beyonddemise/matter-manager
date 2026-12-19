/**
 * The shapes of a plan a room can be outlined by (#464), named by structural path.
 *
 * A path (`[2, 0, 5]`) is the index of each element among its parent's element children, from
 * the plan's root down, in the tree `sanitisePlan` answers. The head stores it
 * (`domain/layouts/outlines.ts` says why a path rather than an id), and any member's client may
 * have written it, so resolving one is a read of untrusted input. {@link shapeAt} lands only on
 * an **eligible shape**, and answers `undefined` for anything else, never throwing:
 *
 * - a `rect`, `polygon`, `path`, `circle` or `ellipse` in the SVG namespace: closed shapes, with
 *   an inside a room can be;
 * - **drawn where it stands**: every element between it and the root is a `<g>`. That one rule
 *   leaves out everything in `<defs>`, `<clipPath>`, `<mask>`, `<pattern>`, `<symbol>` and
 *   `<marker>` (drawn elsewhere, or never), and in a nested `<svg>` (another viewport, which
 *   the geometry here does not model);
 * - **with an area**, read from its attributes, so the answer is the same in a tree that was
 *   never rendered (the weave's): a positive width and height, radius or radii; a polygon whose
 *   points enclose something; a path that is closed (`Z`) and draws something.
 *
 * A path only walks down the plan's own children, so it can name nothing outside the plan, and
 * nothing here runs, fetches or writes markup: the overlay copies geometry attributes by name.
 *
 * No Lit and no value import of `sanitise.ts`, which must stay behind `import()`.
 *
 * @module
 */

import type { RoomOutline, ShapePath } from '../../domain/index.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** The geometry each eligible shape is drawn from: what an overlay copies, and nothing else. */
const GEOMETRY: Readonly<Record<string, readonly string[]>> = {
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
  circle: ['cx', 'cy', 'r'],
  ellipse: ['cx', 'cy', 'rx', 'ry'],
  polygon: ['points'],
  path: ['d'],
}

/** One shape a room can be outlined by. */
export interface EligibleShape {
  readonly path: ShapePath
  readonly element: SVGGeometryElement
}

/** What an overlay draws for a shape: its element name, its geometry, and where it is. */
export interface ShapeOverlay {
  readonly tag: string
  readonly geometry: Readonly<Record<string, string>>
  /** `matrix(a b c d e f)`: every transform from the plan's root down to the shape, its own included. */
  readonly transform: string
}

/** A length attribute as a number, or `NaN` when absent or not one. */
const length = (element: Element, name: string): number =>
  Number.parseFloat(element.getAttribute(name) ?? '')

/** Twice the signed area of a polygon's points (the shoelace formula); `0` for fewer than three. */
function polygonArea(points: string): number {
  const numbers = points
    .split(/[\s,]+/)
    .filter((part) => part !== '')
    .map(Number)
  if (numbers.some((value) => !Number.isFinite(value))) return 0
  let area = 0
  const count = Math.floor(numbers.length / 2)
  for (let index = 0; index < count; index += 1) {
    const next = (index + 1) % count
    area +=
      (numbers[2 * index] as number) * (numbers[2 * next + 1] as number) -
      (numbers[2 * next] as number) * (numbers[2 * index + 1] as number)
  }
  return count < 3 ? 0 : area
}

/** Whether a shape encloses an area, by its attributes alone (see the module documentation). */
function hasArea(element: Element): boolean {
  switch (element.localName) {
    case 'rect':
      return length(element, 'width') > 0 && length(element, 'height') > 0
    case 'circle':
      return length(element, 'r') > 0
    case 'ellipse': {
      // SVG 2: a missing radius takes the other one ("auto").
      const rx = length(element, 'rx')
      const ry = length(element, 'ry')
      return (Number.isNaN(rx) ? ry : rx) > 0 && (Number.isNaN(ry) ? rx : ry) > 0
    }
    case 'polygon':
      return polygonArea(element.getAttribute('points') ?? '') !== 0
    case 'path': {
      const d = element.getAttribute('d') ?? ''
      return /[zZ]/.test(d) && /[LlHhVvCcSsQqTtAa]/.test(d)
    }
    default:
      return false
  }
}

/** Whether an element is one of the shapes {@link GEOMETRY} names, in the SVG namespace. */
const isShapeElement = (element: Element): element is SVGGeometryElement =>
  element.namespaceURI === SVG_NS && Object.hasOwn(GEOMETRY, element.localName)

/** Whether an element is a group, the only element a shape may be drawn inside. */
const isGroup = (element: Element): boolean =>
  element.namespaceURI === SVG_NS && element.localName === 'g'

/**
 * The eligible shape a path names in a plan, or `undefined` when it names none.
 *
 * @param root the plan's root: `sanitisePlan`'s tree, or the canvas's copy of it
 * @param path stored data; any value that is not a path of whole indexes is answered `undefined`
 */
export function shapeAt(root: Element, path: ShapePath): SVGGeometryElement | undefined {
  if (!Array.isArray(path) || path.length === 0) return undefined
  let element: Element = root
  for (const [depth, index] of path.entries()) {
    if (!Number.isSafeInteger(index) || index < 0) return undefined
    // Through groups only: a shape inside `<defs>`, a mask or a nested `<svg>` is never reached.
    if (depth > 0 && !isGroup(element)) return undefined
    const child = element.children.item(index)
    if (child === null) return undefined
    element = child
  }
  return isShapeElement(element) && hasArea(element) ? element : undefined
}

/** Every eligible shape of a plan, in document order: what a writer picks an outline from. */
export function eligibleShapes(root: Element): readonly EligibleShape[] {
  const found: EligibleShape[] = []
  const walk = (parent: Element, path: readonly number[]): void => {
    for (const [index, child] of [...parent.children].entries()) {
      const here = [...path, index]
      if (isGroup(child)) walk(child, here)
      else if (isShapeElement(child) && hasArea(child)) found.push({ path: here, element: child })
    }
  }
  walk(root, [])
  return found
}

/**
 * The `transform` attribute of one element as a matrix: identity when it has none.
 *
 * The list's items multiplied in order, never `consolidate()`d: that rewrites the live list and
 * the attribute with it, so reading a shape would change the drawing (a selector such as
 * `[transform^="translate"]` would stop matching; CodeRabbit on #472).
 */
function ownTransform(element: Element): DOMMatrix {
  const list = (element as SVGGraphicsElement).transform?.baseVal
  let result = new DOMMatrix()
  for (let i = 0; i < (list?.numberOfItems ?? 0); i += 1) {
    const { a, b, c, d, e, f } = (list as SVGTransformList).getItem(i).matrix
    result = result.multiply(new DOMMatrix([a, b, c, d, e, f]))
  }
  return result
}

/**
 * The matrix from a shape's own user space to the plan's root user space: the product of every
 * `transform` attribute from the root's child down to the shape, its own included.
 *
 * Read from the attributes rather than `getCTM()`, so it is the same in a tree never rendered,
 * and needs no layout. The sanitiser keeps `transform` only as an attribute (never in CSS), and
 * an eligible shape has only groups above it, so this is every transform it has.
 */
function shapeMatrix(root: Element, shape: Element): DOMMatrix {
  const chain: Element[] = []
  for (let element: Element | null = shape; element !== null && element !== root; ) {
    chain.unshift(element)
    element = element.parentElement
  }
  return chain.reduce((matrix, element) => matrix.multiply(ownTransform(element)), new DOMMatrix())
}

/**
 * A matrix's component, without float noise: twelve significant digits, not a fixed number of
 * decimals, which would round a tiny scale (`scale(0.0000001)`) to a singular matrix.
 */
const component = (value: number): string => String(Number(value.toPrecision(12)) || 0)

/**
 * What an overlay outside the canvas draws for a shape: its element name, its geometry
 * attributes by name (never its paint, class, style or anything else), and its transform.
 * `undefined` when the path names no eligible shape.
 */
export function shapeOverlay(root: Element, path: ShapePath): ShapeOverlay | undefined {
  const shape = shapeAt(root, path)
  if (shape === undefined) return undefined
  const names = GEOMETRY[shape.localName] ?? []
  const geometry = Object.fromEntries(
    names.flatMap((name) => {
      const value = shape.getAttribute(name)
      return value === null ? [] : [[name, value]]
    }),
  )
  const { a, b, c, d, e, f } = shapeMatrix(root, shape)
  return {
    tag: shape.localName,
    geometry,
    transform: `matrix(${[a, b, c, d, e, f].map(component).join(' ')})`,
  }
}

/**
 * Where a room's label goes: the middle of the top edge of its shape's box, in the plan's user
 * units, or `undefined` when the path names no eligible shape. The top edge rather than the
 * middle, because the middle of a room is where its devices tend to be placed, and a label there
 * would sit under their markers. Asked of a rendered plan: a tree never rendered has no boxes.
 */
export function shapeLabelPoint(
  root: Element,
  path: ShapePath,
): { readonly x: number; readonly y: number } | undefined {
  const shape = shapeAt(root, path)
  if (shape === undefined) return undefined
  const box = shape.getBBox()
  const matrix = shapeMatrix(root, shape)
  const corners = [
    [box.x, box.y],
    [box.x + box.width, box.y],
    [box.x, box.y + box.height],
    [box.x + box.width, box.y + box.height],
  ].map(([x, y]) => matrix.transformPoint(new DOMPoint(x, y)))
  const xs = corners.map((corner) => corner.x)
  const ys = corners.map((corner) => corner.y)
  return {
    x: (Math.min(...xs) + Math.max(...xs)) / 2,
    y: Math.min(...ys),
  }
}

/**
 * Whether a point in the plan's user units lies inside a shape's fill, and how large the shape
 * is there (its box's area in user units), or `undefined` when outside.
 *
 * `isPointInFill` asks the browser's own geometry, so curves, holes and `fill-rule` are as drawn.
 * It is asked of a shape in the document, rendered: the canvas's.
 */
function hit(root: SVGSVGElement, shape: SVGGeometryElement, x: number, y: number) {
  const matrix = shapeMatrix(root, shape)
  if (!matrix.is2D || matrix.a * matrix.d - matrix.b * matrix.c === 0) return undefined
  const local = matrix.inverse().transformPoint(new DOMPoint(x, y))
  // An `SVGPoint` from the root, which every engine takes, rather than a `DOMPointInit`.
  const point = root.createSVGPoint()
  const box = shape.getBBox()
  // A shape's edge is part of it (security review of #464). Whether `isPointInFill` counts a
  // point exactly on the boundary is the engine's call, so a marker on a wall would be in a
  // room on one replica and not on another. The point and four neighbours a hair's breadth
  // away are asked instead: an edge always has one of them inside.
  const step = Math.max(box.width, box.height, 1) * 1e-6
  const inside = [
    [0, 0],
    [step, 0],
    [-step, 0],
    [0, step],
    [0, -step],
  ].some(([dx = 0, dy = 0]) => {
    point.x = local.x + dx
    point.y = local.y + dy
    return shape.isPointInFill(point)
  })
  if (!inside) return undefined
  return { area: Math.abs(box.width * box.height * (matrix.a * matrix.d - matrix.b * matrix.c)) }
}

/**
 * The eligible shape under a point, the smallest where several are (a room inside a floor),
 * the later in document order on a tie, since it is drawn on top. `undefined` when none is.
 *
 * @param root the rendered plan's root, the canvas's
 * @param x the point in the plan's user units
 */
export function shapeAtPoint(root: SVGSVGElement, x: number, y: number): ShapePath | undefined {
  let best: { readonly path: ShapePath; readonly area: number } | undefined
  for (const { path, element } of eligibleShapes(root)) {
    const found = hit(root, element, x, y)
    if (found !== undefined && (best === undefined || found.area <= best.area)) {
      best = { path, area: found.area }
    }
  }
  return best?.path
}

/**
 * The outline under a point: of the outlines whose shape contains it, edge included, the
 * smallest, so a marker in a kitchen outlined inside an outlined floor is "in Kitchen"; of two
 * the same size, the room first by code point. `undefined` when none does, or
 * when no outline's path resolves in this plan.
 */
export function outlineAt(
  root: SVGSVGElement,
  outlines: readonly RoomOutline[],
  x: number,
  y: number,
): RoomOutline | undefined {
  let best: { readonly outline: RoomOutline; readonly area: number } | undefined
  for (const outline of outlines) {
    const shape = shapeAt(root, outline.shape)
    const found = shape === undefined ? undefined : hit(root, shape, x, y)
    // On a tie (a wall shared by two rooms of one size) the room first by code point, so the
    // answer does not depend on the order the outlines came in.
    if (
      found !== undefined &&
      (best === undefined ||
        found.area < best.area ||
        (found.area === best.area && outline.room < best.outline.room))
    ) {
      best = { outline, area: found.area }
    }
  }
  return best?.outline
}
