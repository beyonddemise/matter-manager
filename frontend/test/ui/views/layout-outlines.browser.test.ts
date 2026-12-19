import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/dialog/dialog.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import PouchDB from 'pouchdb-browser'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import { type ProjectRepositories, projectRepositories } from '../../../src/data/index.js'
import {
  type DeviceDocument,
  documentId,
  type LayoutHead,
  type Unsaved,
} from '../../../src/domain/index.js'
import { useProjectDatabase } from '../../../src/ui/db/project-database.js'
import type { LayoutView } from '../../../src/ui/views/layout.js'
import '@awesome.me/webawesome-pro/dist/styles/webawesome.css'
import '@awesome.me/webawesome-pro/dist/styles/themes/glossy.css'
import '@awesome.me/webawesome-pro/dist/styles/color/palettes/anodized.css'
import '../../../src/ui/styles/app.css'
import '../../../src/ui/views/layout.js'

/**
 * Room outlines on the layout view (#464, spec *Room outlines*).
 *
 * In view mode each outlined room is tinted on the plan and labelled with a link to its devices;
 * tapping the outline follows the same link. A writer outlines rooms in a mode of its own: pick a
 * room, then click a shape or activate it in a numbered list (the keyboard path), with every
 * change announced, Escape leaving without saving and Save writing the drawing, then the head.
 * While placing, the announcement names the outlined room under the marker.
 */

const SVG_NS = 'http://www.w3.org/2000/svg'
const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
const LAYOUT = documentId('layout', UUID)
const AT = '2026-11-24T10:00:00.000Z'

/** The kitchen is the left half (`[0]`), the hall the right (`[1]`), a rug in the hall (`[2, 0]`). */
const PLAN = `<svg xmlns="${SVG_NS}" viewBox="0 0 200 100">
  <rect width="100" height="100" fill="#eeeeee"/>
  <rect x="100" width="100" height="100" fill="#dddddd"/>
  <g transform="translate(150 50)"><circle r="10"/></g>
  <path d="M0 0 H200" stroke="#000000"/>
</svg>`

let count = 0
let local: PouchDB.Database
let repos: ProjectRepositories

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

const device = (uuid: string, name: string, room: string): Unsaved<DeviceDocument> => ({
  _id: documentId('device', uuid),
  type: 'device',
  name,
  room,
  manualCode: '34970112332',
  installedAt: '2026-09-02',
  addedAt: '2026-09-02T09:00:00.000Z',
  disabled: false,
  remarks: [],
})

const head = (outlines?: LayoutHead['outlines']): Unsaved<LayoutHead> => ({
  _id: LAYOUT,
  type: 'layout',
  room: 'Ground Floor',
  title: 'Ground floor plan',
  viewBox: [0, 0, 200, 100],
  plan: { bytes: 1024, digest: `sha256-${'A'.repeat(43)}=` },
  placements: {},
  ...(outlines === undefined ? {} : { outlines }),
  roomAt: AT,
  titleAt: AT,
  createdAt: AT,
})

const importWith = (outlines?: LayoutHead['outlines'], plan = PLAN) =>
  repos.layouts.create(head(outlines), { plan: encode(plan), woven: encode(plan), wovenFrom: '' })

/** A CAD-like plan: 1,000 small rooms, 50 across and 20 down, each 4 by 5. */
const GRID = `<svg xmlns="${SVG_NS}" viewBox="0 0 200 100">${Array.from(
  { length: 1000 },
  (_, i) => `<rect x="${(i % 50) * 4}" y="${Math.floor(i / 50) * 5}" width="4" height="5"/>`,
).join('')}</svg>`

const view = async (): Promise<LayoutView> => {
  const element = (await fixture(
    html`<layout-view .repositories=${repos} .fetchDrawing=${async () => {}} uuid=${UUID}></layout-view>`,
  )) as LayoutView
  await waitUntil(() => element.loaded, 'never loaded')
  await waitUntil(
    () => element.querySelector('[data-plan-state="shown"]') !== null,
    'plan never shown',
  )
  await element.updateComplete
  return element
}

const text = (element: Element | null): string =>
  element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

const announced = (element: LayoutView): string =>
  text(element.querySelector('[data-placing-status]'))

/** A click at a point of the plan, in its user units (the plan is 200 by 100). */
function clickPlan(element: LayoutView, x: number, y: number): void {
  const box = (element.querySelector('.app-plan') as HTMLElement).getBoundingClientRect()
  const target = element.querySelector('mm-plan-canvas') as HTMLElement
  target.dispatchEvent(
    new MouseEvent('click', {
      bubbles: true,
      clientX: box.left + (box.width * x) / 200,
      clientY: box.top + (box.height * y) / 100,
    }),
  )
}

beforeEach(async () => {
  count += 1
  local = new PouchDB(`layout-outlines-${count}`)
  repos = projectRepositories(local)
  useProjectDatabase('project_local', true)
  await repos.devices.save(device('kitchen', 'Kitchen light', 'Ground Floor/Kitchen'))
  await repos.devices.save(device('lamp', 'Floor lamp', 'Ground Floor'))
  await repos.devices.save(device('hall', 'Hall sensor', 'Ground Floor/Hall'))
})

afterEach(async () => {
  window.history.replaceState(null, '', '#/')
  await local.destroy()
})

describe('outlines in view mode', () => {
  it('tints each outlined room and labels it with a link to its devices', async () => {
    await importWith({
      'Ground Floor/Kitchen': { shape: [0], at: AT },
      'Ground Floor/Hall': { shape: [9], at: AT },
    })
    const element = await view()

    const drawn = [...element.querySelectorAll('[data-outline-room]')]
    expect(
      drawn.map((shape) => [shape.localName, shape.getAttribute('data-outline-room')]),
    ).toEqual([['rect', 'Ground Floor/Kitchen']])
    // Drawn outside the canvas's shadow root, and hidden from assistive technology: the label
    // is the room's one entry, so it is not announced twice.
    expect(element.querySelector('.app-plan-outlines svg')?.getAttribute('aria-hidden')).toBe(
      'true',
    )
    const labels = [...element.querySelectorAll<HTMLAnchorElement>('a[data-outline-label]')]
    expect(labels.map((label) => [text(label), label.getAttribute('href')])).toEqual([
      ['Kitchen', '#/devices?room=Ground+Floor%2FKitchen'],
    ])
    expect(labels[0]?.getAttribute('aria-label')).toBe('Devices in Ground Floor/Kitchen')
    // The label hangs from the middle of the room's top edge: a quarter across, at the top.
    expect(Number.parseFloat(labels[0]?.style.left ?? '')).toBeCloseTo(25, 0)
    expect(Number.parseFloat(labels[0]?.style.top ?? '')).toBeCloseTo(0, 0)
  })

  it('opens the room’s devices when its outline is tapped', async () => {
    await importWith({ 'Ground Floor/Kitchen': { shape: [0], at: AT } })
    const element = await view()
    ;(element.querySelector('[data-outline-room]') as Element).dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    )
    expect(window.location.hash).toBe('#/devices?room=Ground+Floor%2FKitchen')
  })

  it('draws nothing for a plan without outlines', async () => {
    await importWith()
    const element = await view()
    expect(element.querySelector('[data-outline-room]')).toBeNull()
    expect(element.querySelector('[data-outline-label]')).toBeNull()
  })
})

describe('outlining rooms', () => {
  const outlining = async (): Promise<LayoutView> => {
    const element = await view()
    ;(element.querySelector('[data-outline-rooms]') as HTMLElement).click()
    await element.updateComplete
    await waitUntil(() => element.querySelector('[data-outline-bar]') !== null, 'not outlining')
    return element
  }

  /** Chooses a room in the picker by its path. */
  const pick = async (element: LayoutView, room: string): Promise<void> => {
    const select = element.querySelector('[data-outline-room-picker]') as HTMLElement & {
      value: string
    }
    const option = [...select.querySelectorAll('wa-option')].find((item) => text(item) === room)
    if (option === undefined) throw new Error(`no option ${room}`)
    select.value = option.getAttribute('value') ?? ''
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await element.updateComplete
  }

  const shapeButton = (element: LayoutView, index: number) =>
    element.querySelectorAll<HTMLElement>('[data-shape]')[index] as HTMLElement

  it('is offered to a writer only, and not while placing', async () => {
    await importWith()
    const element = await view()
    expect(element.querySelector('[data-outline-rooms]')).not.toBeNull()
    ;(element.querySelector('[data-place-devices]') as HTMLElement).click()
    await element.updateComplete
    expect(element.querySelector('[data-outline-rooms]')).toBeNull()

    useProjectDatabase('project_local', false)
    const reader = await view()
    expect(reader.querySelector('[data-outline-rooms]')).toBeNull()
  })

  it('offers the rooms inside the plan’s room, and numbers every eligible shape', async () => {
    await importWith()
    const element = await outlining()
    const rooms = [...element.querySelectorAll('[data-outline-room-picker] wa-option')].map(text)
    expect(rooms).toEqual(['Ground Floor', 'Ground Floor/Hall', 'Ground Floor/Kitchen'])
    const shapes = [...element.querySelectorAll('[data-shape]')].map(text)
    expect(shapes).toEqual(['Shape 1', 'Shape 2', 'Shape 3'])
    expect(text(element.querySelector('[data-outline-instructions]'))).toContain('in the list')
    expect(element.querySelector('[data-marker]')).toBeNull()
  })

  it('outlines the chosen room with a shape from the list, and says so', async () => {
    await importWith()
    const element = await outlining()
    await pick(element, 'Ground Floor/Kitchen')
    shapeButton(element, 0).click()
    await element.updateComplete

    expect(announced(element)).toBe('Ground Floor/Kitchen is outlined by shape 1.')
    expect(text(shapeButton(element, 0))).toBe('Shape 1, Ground Floor/Kitchen')
    expect(element.holdsInput()).toBe(true)
  })

  it('highlights a shape on the plan while its entry has focus', async () => {
    await importWith()
    const element = await outlining()
    shapeButton(element, 1).focus()
    await element.updateComplete
    const highlighted = element.querySelector('[data-outline-highlight]')
    expect(highlighted?.localName).toBe('rect')
    expect(highlighted?.getAttribute('x')).toBe('100')
  })

  it('outlines the room with the smallest shape under a click', async () => {
    await importWith()
    const element = await outlining()
    await pick(element, 'Ground Floor/Hall')
    clickPlan(element, 150, 50)
    await element.updateComplete
    expect(announced(element)).toBe('Ground Floor/Hall is outlined by shape 3.')
    clickPlan(element, 120, 10)
    await element.updateComplete
    expect(announced(element)).toBe('Ground Floor/Hall is outlined by shape 2.')
  })

  it('takes a room’s outline off when its own shape is chosen again', async () => {
    await importWith({ 'Ground Floor/Kitchen': { shape: [0], at: AT } })
    const element = await outlining()
    await pick(element, 'Ground Floor/Kitchen')
    shapeButton(element, 0).click()
    await element.updateComplete
    expect(announced(element)).toBe('Ground Floor/Kitchen is no longer outlined.')
    expect(text(shapeButton(element, 0))).toBe('Shape 1')
  })

  it('moves a shape to the room chosen now, taking it off the room it outlined', async () => {
    await importWith({ 'Ground Floor/Kitchen': { shape: [0], at: AT } })
    const element = await outlining()
    await pick(element, 'Ground Floor/Hall')
    shapeButton(element, 0).click()
    await element.updateComplete
    expect(text(shapeButton(element, 0))).toBe('Shape 1, Ground Floor/Hall')
  })

  it('leaves with Escape, saving nothing', async () => {
    await importWith()
    const element = await outlining()
    await pick(element, 'Ground Floor/Kitchen')
    shapeButton(element, 0).click()
    await element.updateComplete
    shapeButton(element, 0).focus()
    await userEvent.keyboard('{Escape}')
    await element.updateComplete

    expect(element.querySelector('[data-outline-bar]')).toBeNull()
    expect(element.holdsInput()).toBe(false)
    expect((await repos.layouts.get(LAYOUT))?.outlines).toBeUndefined()
  })

  it('ignores Escape while a save is under way, and says it saved when it has', async () => {
    await importWith()
    const element = await outlining()
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { saveWoven } = repos.layouts
    repos.layouts.saveWoven = async (...args) => {
      await held
      return saveWoven(...args)
    }
    await pick(element, 'Ground Floor/Kitchen')
    shapeButton(element, 0).click()
    await element.updateComplete
    ;(element.querySelector('[data-save-outlines]') as HTMLElement).click()
    await element.updateComplete
    shapeButton(element, 0).focus()
    await userEvent.keyboard('{Escape}')
    await element.updateComplete

    expect(announced(element)).not.toBe('The outlines were not saved.')
    expect(element.querySelector('[data-outline-bar]')).not.toBeNull()
    release()
    await waitUntil(() => element.querySelector('[data-outline-bar]') === null, 'not saved')
    expect(announced(element)).toBe('The room outlines are saved.')
    expect((await repos.layouts.get(LAYOUT))?.outlines?.['Ground Floor/Kitchen']).toMatchObject({
      shape: [0],
    })
  })

  /**
   * A plan of thousands of shapes (security review of #464): a button for each froze the tab.
   * Past 200 the list gives way to a shape number, which the keyboard can still type, with the
   * same highlight; a click on the plan works as ever.
   */
  it('takes a shape by number, not from a list, on a plan of a thousand', async () => {
    await importWith(undefined, GRID)
    const element = await outlining()
    expect(element.querySelectorAll('[data-shape]')).toHaveLength(0)
    expect(text(element.querySelector('[data-shapes-many]'))).toContain('1000')
    // The instructions name the field, not a list there is none of.
    const instructions = text(element.querySelector('[data-outline-instructions]'))
    expect(instructions).toContain('enter its number')
    expect(instructions).not.toContain('list')

    await pick(element, 'Ground Floor/Kitchen')
    const number = element.querySelector('[data-shape-number]') as HTMLElement & { value: string }
    number.value = '1000'
    number.dispatchEvent(new Event('input', { bubbles: true }))
    await element.updateComplete
    const highlighted = element.querySelector('[data-outline-highlight]')
    expect([highlighted?.getAttribute('x'), highlighted?.getAttribute('y')]).toEqual(['196', '95'])
    ;(element.querySelector('[data-choose-shape-number]') as HTMLElement).click()
    await element.updateComplete
    expect(announced(element)).toBe('Ground Floor/Kitchen is outlined by shape 1000.')

    await pick(element, 'Ground Floor/Hall')
    clickPlan(element, 2, 2)
    await element.updateComplete
    expect(announced(element)).toBe('Ground Floor/Hall is outlined by shape 1.')
  })

  it('saves the drawing, with data-mm-room woven in, then the head', async () => {
    await importWith()
    const element = await outlining()
    const order: string[] = []
    const { saveWoven, save } = repos.layouts
    repos.layouts.saveWoven = (...args) => {
      order.push('drawing')
      return saveWoven(...args)
    }
    repos.layouts.save = (...args) => {
      order.push('head')
      return save(...args)
    }
    await pick(element, 'Ground Floor/Kitchen')
    shapeButton(element, 0).click()
    await element.updateComplete
    ;(element.querySelector('[data-save-outlines]') as HTMLElement).click()
    await waitUntil(() => element.querySelector('[data-outline-bar]') === null, 'not saved')

    expect(order).toEqual(['drawing', 'head'])
    const saved = await repos.layouts.get(LAYOUT)
    expect(saved?.outlines?.['Ground Floor/Kitchen']).toMatchObject({ shape: [0] })
    const woven = new TextDecoder().decode((await repos.layouts.drawing(LAYOUT))?.woven)
    expect(woven).toMatch(/<rect [^>]*data-mm-room="Ground Floor\/Kitchen"/)
    expect(element.querySelector('a[data-outline-label]')).not.toBeNull()
  })

  /**
   * CI flake on #478: a writer opening a plan whose woven copy is stale rewrites it in the
   * background. A save that read the drawing before that rewrite landed wrote on the old
   * revision, was refused as a conflict and kept the bar up. Here the rewrite is held until the
   * save has read the drawing, which is the interleaving CI hit by chance; a save that waits for
   * the rewrite first never reads before it, and the fallback release lets the rewrite land.
   */
  it('saves when the stale woven copy is still being rewritten from opening the plan', async () => {
    await importWith()
    let releaseRewrite!: () => void
    const rewriteHeld = new Promise<void>((resolve) => {
      releaseRewrite = resolve
    })
    let rewriteLanded!: Promise<unknown>
    let writes = 0
    const { saveWoven, drawing } = repos.layouts
    repos.layouts.saveWoven = (...args) => {
      writes += 1
      if (writes > 1) return saveWoven(...args)
      rewriteLanded = rewriteHeld.then(() => saveWoven(...args))
      return rewriteLanded as ReturnType<typeof saveWoven>
    }
    const element = await outlining()
    expect(writes).toBe(1)
    await pick(element, 'Ground Floor/Kitchen')
    shapeButton(element, 0).click()
    await element.updateComplete
    repos.layouts.drawing = async (...args) => {
      const read = await drawing(...args)
      releaseRewrite()
      await rewriteLanded.catch(() => undefined)
      return read
    }
    ;(element.querySelector('[data-save-outlines]') as HTMLElement).click()
    setTimeout(releaseRewrite, 100)
    await waitUntil(
      () =>
        element.querySelector('[data-outline-bar]') === null ||
        element.querySelector('[data-placing-failure]') !== null,
      'neither saved nor refused',
    )

    expect(element.querySelector('[data-outline-bar]')).toBeNull()
    expect(announced(element)).toBe('The room outlines are saved.')
    const woven = new TextDecoder().decode((await drawing(LAYOUT))?.woven)
    expect(woven).toMatch(/<rect [^>]*data-mm-room="Ground Floor\/Kitchen"/)
  })
})

describe('placing over outlines', () => {
  it('names the outlined room under the marker in each announcement', async () => {
    await importWith({ 'Ground Floor/Kitchen': { shape: [0], at: AT } })
    const element = await view()
    ;(element.querySelector('[data-place-devices]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-place="lamp"]') as HTMLElement).click()
    await element.updateComplete
    await waitUntil(() => document.activeElement?.hasAttribute('data-marker') === true)
    await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}')
    expect(announced(element)).toBe('Floor lamp, 40% across, 50% down, in Kitchen')
    await userEvent.keyboard('{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}')
    expect(announced(element)).toBe('Floor lamp, 70% across, 50% down')
  })
})
