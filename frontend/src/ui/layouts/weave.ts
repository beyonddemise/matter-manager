/**
 * The woven copy, `woven.svg` (#143, spec *The woven copy*): the plan with one generated group
 * of device links, the self-contained file a layout is when it leaves the app.
 *
 * **Only this module writes the device group, and only from trusted inputs.** The plan comes
 * through `sanitisePlan`, which also removes any `mm-` group a stored drawing carried; the
 * devices come as {@link WovenPlacement}s, whose device half is a named projection
 * (`wovenDeviceOf`) that has no field for a setup code or a serial. Every element is made with
 * `createElementNS`, every attribute with `setAttribute` and every text with `textContent`, and
 * the result is serialised with `XMLSerializer`: no name can be markup. {@link checkWovenGroup}
 * then checks the group before anything leaves, as defence in depth.
 *
 * **Deterministic.** The same inputs give the same bytes: placements come sorted by device id,
 * numbers are written in one fixed format, and nothing reads the locale or the clock. The words
 * in the file ("(draft)", "Untitled draft") are English for the same reason: a copy written by a
 * German and an English writer from the same data must be the same file, or `wovenFrom`, which
 * says whether a copy is current, would describe bytes that differ.
 *
 * Imports no value from `sanitise.ts`, whose DOMPurify must stay out of every static chunk
 * (`check:lazy-svg`): {@link wovenCopy} reaches the sanitiser with `import()`.
 *
 * @module
 */

import {
  isSafeUuid,
  type LayoutHead,
  liveOutlines,
  type RoomOutline,
  type StoredDevice,
  uuidOf,
  type ViewBox,
  type WovenDevice,
  type WovenPlacement,
  wovenPlacements,
} from '../../domain/index.js'
import { shapeAt } from './outline-shapes.js'

/**
 * The version of the group's format: `data-mm-format`, and an input of `wovenFrom`, so a change
 * of what the weave writes makes every stored copy stale and regenerated.
 *
 * 2: forced clipping, effects and geometry (#461's security review), and marker sizes that keep
 * their precision on plans measured in tiny units.
 * 3: room outlines (#464): `data-mm-room` on each outlined shape of the plan.
 */
export const WEAVE_FORMAT = 3

const SVG_NS = 'http://www.w3.org/2000/svg'

/** The longest name or room the file carries, in characters; longer ones are cut. */
const NAME_MAX = 200

/** The marker's fill and halo: the brand blue on white, 4.6:1, readable on any plan. */
const FILL = '#1f6feb'
const HALO = '#ffffff'
/** A draft is a dashed amber ring on white: a shape as well as a colour (WCAG 1.4.1). */
const DRAFT_RING = '#9a6700'

/** What a layout contributes to its woven copy: the uuid it is named by and its geometry. */
export interface WovenLayout {
  readonly uuid: string
  readonly viewBox: ViewBox
}

/**
 * The link to a device's page: `#/devices/<uuid>`, the route the device list links to.
 *
 * The weave has no other way to write an `href`, and this refuses any uuid that is not letters,
 * digits, `-` and `_` (`isSafeUuid`), so no link can lead off the page or out of the route.
 *
 * @throws {RangeError} If the uuid could make anything but that route.
 */
export function deviceHref(uuid: string): string {
  if (!isSafeUuid(uuid)) throw new RangeError('A device id a link cannot hold.')
  return `#/devices/${uuid}`
}

/**
 * Removes what XML 1.0 forbids (C0 controls other than tab, newline and carriage return; U+FFFE
 * and U+FFFF; lone surrogates) and caps the length.
 *
 * `XMLSerializer` writes those characters as they are, and the file would then be one no XML
 * parser accepts: a copy that opens nowhere. The cap is in code points, so it never splits a
 * surrogate pair.
 */
function cleaned(text: string): string {
  const allowed = [...text].filter((character) => {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20) return code === 0x09 || code === 0x0a || code === 0x0d
    if (code >= 0xd800 && code <= 0xdfff) return false
    return code !== 0xfffe && code !== 0xffff
  })
  return allowed.slice(0, NAME_MAX).join('')
}

/** A number in one fixed format: at most two decimals, no exponent, no trailing zeros. */
const number = (value: number): string => String(Math.round(value * 100) / 100)

/**
 * A marker's size (radius, stroke, dashes): as {@link number} from 1 up, so an ordinary plan's
 * file is unchanged, and to three significant digits below it. Two decimals would round the
 * radius on a plan of `viewBox="0 0 0.1 0.1"` to 0, and SVG draws no circle of radius 0.
 */
const size = (value: number): string =>
  value >= 1 ? number(value) : String(Number(value.toPrecision(3)))

/**
 * The inline style every element of the group carries, `!important` throughout.
 *
 * The plan's own `<style>` stays in the file, and a rule such as `circle { display: none
 * !important }` would otherwise reach the markers. An inline `!important` declaration beats any
 * `!important` declaration from a stylesheet, so this is what wins.
 */
function forcedStyle(paint: Readonly<Record<string, string>>): string {
  const declarations: Record<string, string> = {
    display: 'inline',
    visibility: 'visible',
    opacity: '1',
    transform: 'none',
    'pointer-events': 'auto',
    // The plan's CSS may clip, mask, filter or fade: the sanitiser keeps those properties for the
    // plan's own drawing, and they would reach a marker as well (security review of #461).
    'clip-path': 'none',
    mask: 'none',
    filter: 'none',
    'fill-opacity': '1',
    'stroke-opacity': '1',
    ...paint,
  }
  return Object.entries(declarations)
    .map(([property, value]) => `${property}: ${value} !important`)
    .join('; ')
}

/** The paint of a group or a link: nothing of its own, so a child's presentation shows. */
const NO_PAINT = { fill: 'none', stroke: 'none' }

/** Sets attributes in the order given, so the bytes do not depend on anything else. */
function element(
  document: XMLDocument,
  name: string,
  attributes: Readonly<Record<string, string>>,
): Element {
  const made = document.createElementNS(SVG_NS, name)
  for (const [attribute, value] of Object.entries(attributes)) made.setAttribute(attribute, value)
  return made
}

/** The marker's title: the name, and "(draft)" for a draft, so a tooltip says what it is. */
function titleOf(device: WovenDevice): string {
  const name = device.name === undefined ? '' : cleaned(device.name)
  const shown = name.trim() === '' ? 'Untitled draft' : name
  return device.draft ? `${shown} (draft)` : shown
}

/** One device: a link holding its title, its description and its marker. */
function link(
  document: XMLDocument,
  { device, x, y }: WovenPlacement,
  radius: number,
): Element | undefined {
  if (!isSafeUuid(device.uuid)) return undefined
  const room = device.room === undefined ? undefined : cleaned(device.room)
  const anchor = element(document, 'a', {
    href: deviceHref(device.uuid),
    'data-mm-device': device.uuid,
    ...(room === undefined ? {} : { 'data-mm-room': room }),
    ...(device.deviceTypeId === undefined
      ? {}
      : { 'data-mm-device-type': String(device.deviceTypeId) }),
    ...(device.draft ? { 'data-mm-status': 'draft' } : {}),
    style: forcedStyle(NO_PAINT),
  })
  const title = element(document, 'title', {})
  title.textContent = titleOf(device)
  anchor.append(title)
  const product = device.productName === undefined ? '' : cleaned(device.productName)
  const description = [product, room ?? ''].filter((part) => part.trim() !== '').join(' · ')
  if (description !== '') {
    const desc = element(document, 'desc', {})
    desc.textContent = description
    anchor.append(desc)
  }
  const paint = {
    fill: device.draft ? HALO : FILL,
    stroke: device.draft ? DRAFT_RING : HALO,
    'stroke-width': size(radius / 4),
    'stroke-dasharray': device.draft ? `${size(radius / 2)} ${size(radius / 4)}` : 'none',
  }
  anchor.append(
    element(document, 'circle', {
      cx: number(x),
      cy: number(y),
      r: size(radius),
      ...paint,
      // Geometry is CSS too (`circle { r: 0 }`), so the position and size are forced as well.
      // `px` is one user unit inside an SVG, so these are the attributes' values exactly.
      style: forcedStyle({
        cx: `${number(x)}px`,
        cy: `${number(y)}px`,
        r: `${size(radius)}px`,
        ...paint,
      }),
    }),
  )
  return anchor
}

/**
 * Tags each outlined shape of the plan with `data-mm-room`, its room's path cleaned as a name
 * is (#464), and answers the shapes tagged.
 *
 * The path is resolved with `shapeAt`, so only an eligible shape of this plan is ever tagged; an
 * outline whose path names none is left out. `setAttribute`, so the serialiser escapes the
 * value: a room name can never be markup.
 */
function tagOutlines(root: Element, outlines: readonly RoomOutline[]): ReadonlySet<Element> {
  const tagged = new Set<Element>()
  for (const { room, shape } of outlines) {
    const element = shapeAt(root, shape)
    if (element === undefined || tagged.has(element)) continue
    element.setAttribute('data-mm-room', cleaned(room))
    tagged.add(element)
  }
  return tagged
}

/**
 * Generates the woven SVG: the plan, with its outlined shapes tagged by room (#464), and as its
 * last child (so it paints on top) the device group, serialised with `XMLSerializer`.
 *
 * @param plan the plan as `sanitisePlan` answered it; cloned, never changed
 * @param layout the layout's uuid, for `data-mm-layout`, and its `viewBox`, for the marker size
 * @param placements what to weave, from `wovenPlacements`: sorted, visible, projected
 * @param outlines the rooms outlined on the plan, from `liveOutlines`; none for a new plan
 * @throws {Error} If the group fails {@link checkWovenGroup}, or the plan
 *   {@link checkWovenOutlines}: a generator bug, never input.
 */
export function weave(
  plan: SVGSVGElement,
  layout: WovenLayout,
  placements: readonly WovenPlacement[],
  outlines: readonly RoomOutline[] = [],
): string {
  const document = window.document.implementation.createDocument(SVG_NS, null) as XMLDocument
  const root = document.importNode(plan, true)
  document.append(root)
  checkWovenOutlines(root, tagOutlines(root, outlines))
  // 1 % of the shorter side, so markers scale with the plan whatever its units.
  const radius = Math.min(layout.viewBox[2], layout.viewBox[3]) / 100
  const group = element(document, 'g', {
    id: 'mm-devices',
    'data-mm-format': String(WEAVE_FORMAT),
    'data-mm-layout': layout.uuid,
    style: forcedStyle(NO_PAINT),
  })
  for (const placement of placements) {
    const made = link(document, placement, radius)
    if (made !== undefined) group.append(made)
  }
  checkWovenGroup(group)
  root.append(group)
  return new XMLSerializer().serializeToString(root)
}

/** The attributes each element of the group may carry; anything else is a generator bug. */
const ALLOWED: Readonly<Record<string, ReadonlySet<string>>> = {
  g: new Set(['id', 'data-mm-format', 'data-mm-layout', 'style']),
  a: new Set([
    'href',
    'data-mm-device',
    'data-mm-room',
    'data-mm-device-type',
    'data-mm-status',
    'style',
  ]),
  title: new Set(),
  desc: new Set(),
  circle: new Set(['cx', 'cy', 'r', 'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'style']),
}

/**
 * Checks a device group before it leaves `weave` (spec, *Sanitising*): only `g`, `a`, `title`,
 * `desc` and `circle`, all in the SVG namespace, only the attributes `weave` writes, and every
 * `href` exactly {@link deviceHref} of its own `data-mm-device`.
 *
 * Defence in depth: `weave` builds nothing else, so a failure here is a bug in it, and it throws
 * rather than writing a file that links somewhere it should not.
 *
 * @throws {Error} Naming the first thing out of place.
 */
export function checkWovenGroup(group: Element): void {
  for (const node of [group, ...group.querySelectorAll('*')]) {
    const allowed = node.namespaceURI === SVG_NS ? ALLOWED[node.localName] : undefined
    if (allowed === undefined || (node === group) !== (node.localName === 'g')) {
      throw new Error(`The woven group holds a <${node.localName}> it may not.`)
    }
    for (const attribute of node.attributes) {
      if (attribute.namespaceURI !== null || !allowed.has(attribute.name)) {
        throw new Error(`The woven group's <${node.localName}> has a ${attribute.name}.`)
      }
    }
    if (node.localName === 'a') {
      const device = node.getAttribute('data-mm-device') ?? ''
      if (!isSafeUuid(device) || node.getAttribute('href') !== deviceHref(device)) {
        throw new Error('A woven link does not lead to its own device.')
      }
    }
  }
}

/**
 * Checks the plan part of a woven copy (#464), the sibling of {@link checkWovenGroup}: outside
 * the device group, the only `data-mm-` attribute is `data-mm-room`, and only on the shapes the
 * weave tagged as outlines, never on the root. The sanitiser has already removed every `data-mm-` the plan brought,
 * so anything else is a generator bug, and it throws rather than writing a file that says a shape
 * is a room nobody outlined.
 *
 * Call it before the device group is appended: the group's own attributes are its check's.
 *
 * @param root the woven plan's root
 * @param outlined the shapes the weave tagged
 * @throws {Error} Naming the first attribute out of place.
 */
export function checkWovenOutlines(root: Element, outlined: ReadonlySet<Element>): void {
  for (const node of [root, ...root.querySelectorAll('*')]) {
    for (const attribute of node.attributes) {
      if (!attribute.name.toLowerCase().startsWith('data-mm-')) continue
      // Never on the root: it is the plan, not a shape of it, whatever the caller passed.
      if (attribute.name !== 'data-mm-room' || node === root || !outlined.has(node)) {
        throw new Error(`The woven plan's <${node.localName}> has a ${attribute.name}.`)
      }
    }
  }
}

/**
 * `wovenFrom`: the SHA-256 of everything a woven copy is generated from (spec, *Who writes
 * what*), as `sha256-<base64>`.
 *
 * The weave format, the plan's digest, per placement, in the order given (by device id), the
 * position and every woven device field, and per outline (#464), in the order given (by room),
 * the room and the shape path. The layout's uuid is left out: one drawing only ever
 * belongs to one layout. The marker size is left out too: it follows from the plan, which the
 * digest covers. So a copy is stale exactly when one of these changed, and two writers with the
 * same data compute the same value and stop rewriting the attachment.
 */
export async function wovenFromOf(
  planDigest: string,
  placements: readonly WovenPlacement[],
  outlines: readonly RoomOutline[],
): Promise<string> {
  // Arrays, not objects, so the text does not depend on the order fields were set in; `null` for
  // an absent field, so "absent" and "empty" differ.
  const inputs = JSON.stringify([
    WEAVE_FORMAT,
    planDigest,
    placements.map(({ device, x, y }) => [
      device.uuid,
      x,
      y,
      device.name ?? null,
      device.room ?? null,
      device.deviceTypeId ?? null,
      device.productName ?? null,
      device.draft,
    ]),
    outlines.map(({ room, shape }) => [room, shape]),
  ])
  const hash = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inputs)),
  )
  return `sha256-${btoa(String.fromCharCode(...hash))}`
}

/**
 * `wovenFrom` for a head and the project's devices: what a copy woven from them now would carry.
 * The one way the app computes it from a head, so the placements and the outlines are always both
 * inputs, picked as {@link wovenCopy} picks them.
 */
export function wovenFromHead(head: LayoutHead, devices: readonly StoredDevice[]): Promise<string> {
  return wovenFromOf(head.plan.digest, wovenPlacements(head, devices), liveOutlines(head))
}

/** A woven copy ready to store: its bytes and the hash of what it was made from. */
export interface WovenCopy {
  readonly woven: Uint8Array
  readonly wovenFrom: string
}

/**
 * Weaves a layout's copy from its stored plan: `weave(sanitisePlan(plan.svg), head, devices)`,
 * the outlines (`liveOutlines`) included.
 *
 * The stored plan is sanitised again, because a drawing that arrived by replication was written
 * by *some* client; the stored `woven.svg` is never read at all. Answers `undefined` when the
 * sanitiser refuses the plan: nothing can be woven from a plan nothing can show.
 *
 * Rejects only if the sanitiser's chunk cannot be loaded (offline, not yet cached).
 *
 * @param devices every device of the project; `wovenPlacements` picks those on the plan
 */
export async function wovenCopy(
  plan: Uint8Array,
  head: LayoutHead,
  devices: readonly StoredDevice[],
): Promise<WovenCopy | undefined> {
  const { sanitisePlan } = await import('./sanitise.js')
  const result = sanitisePlan(plan)
  if (!result.ok) return undefined
  const placements = wovenPlacements(head, devices)
  const outlines = liveOutlines(head)
  const text = weave(
    result.svg,
    { uuid: uuidOf(head._id) ?? '', viewBox: head.viewBox },
    placements,
    outlines,
  )
  return {
    woven: new TextEncoder().encode(text),
    wovenFrom: await wovenFromOf(head.plan.digest, placements, outlines),
  }
}
