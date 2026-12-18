import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/dialog/dialog.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import PouchDB from 'pouchdb-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import {
  type DrawingFetch,
  type ProjectRepositories,
  projectRepositories,
} from '../../../src/data/index.js'
import {
  type DeviceDocument,
  type DraftDeviceDocument,
  documentId,
  type LayoutHead,
  type Unsaved,
} from '../../../src/domain/index.js'
import { PROJECT_DATA_CHANGED } from '../../../src/ui/current-project.js'
import { useProjectDatabase } from '../../../src/ui/db/project-database.js'
import { PlanCanvas } from '../../../src/ui/layouts/plan-canvas.js'
import { wovenFromOf } from '../../../src/ui/layouts/weave.js'
import type { LayoutView } from '../../../src/ui/views/layout.js'
import '@awesome.me/webawesome-pro/dist/styles/webawesome.css'
import '@awesome.me/webawesome-pro/dist/styles/themes/glossy.css'
import '@awesome.me/webawesome-pro/dist/styles/color/palettes/anodized.css'
import '../../../src/ui/styles/app.css'
import '../../../src/ui/views/layout.js'
import { lockedDatabase } from '../support/locked-database.js'

/**
 * The layout view, `#/layouts/:id` (#143, spec *Viewing* and *Fetching a drawing on demand*).
 *
 * The plan renders from `plan.svg`, sanitised at render, and the markers from the head and the
 * live devices. The head is local, so the page and its device list work before, and without,
 * the drawing: "downloading", "offline" and "deleted elsewhere" are states of the picture only.
 */

const SVG_NS = 'http://www.w3.org/2000/svg'
const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
const LAYOUT = documentId('layout', UUID)
const AT = '2026-11-24T10:00:00.000Z'

const PLAN = `<svg xmlns="${SVG_NS}" viewBox="0 0 200 100"><rect id="wall" width="200" height="100"/></svg>`

let count = 0
let local: PouchDB.Database
let server: PouchDB.Database
let repos: ProjectRepositories

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

const complete = (uuid: string, name: string, room: string): Unsaved<DeviceDocument> => ({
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

const draft = (uuid: string, name: string, room: string): Unsaved<DraftDeviceDocument> =>
  ({
    _id: documentId('device', uuid),
    type: 'device',
    status: 'draft',
    name,
    room,
    addedAt: '2026-09-02T09:00:00.000Z',
    remarks: [],
  }) as unknown as Unsaved<DraftDeviceDocument>

const head = (placements: LayoutHead['placements'] = {}): Unsaved<LayoutHead> => ({
  _id: LAYOUT,
  type: 'layout',
  room: 'Ground Floor',
  title: 'Ground floor plan',
  viewBox: [0, 0, 200, 100],
  plan: { bytes: 421_888, digest: `sha256-${'A'.repeat(43)}=` },
  placements,
  roomAt: AT,
  titleAt: AT,
  createdAt: AT,
})

/** Imports a layout into `into`: drawing, then head, as the import dialog does. */
const importInto = (into: ProjectRepositories, placements = {}, plan = PLAN) =>
  into.layouts.create(head(placements), {
    plan: encode(plan),
    woven: encode(plan),
    wovenFrom: '',
  })

/** The on-demand fetch, from the "server" database, as `drawingFetch` does it. */
const fromServer: DrawingFetch = async (docIds) => {
  await PouchDB.replicate(server, local, { doc_ids: [...docIds] })
}

/** A head on the server that only the head has reached this device of, as the live pull does. */
async function remoteOnly(placements = {}): Promise<void> {
  await importInto(projectRepositories(server), placements)
  await PouchDB.replicate(server, local, { doc_ids: [LAYOUT] })
}

const view = async (fetchDrawing: DrawingFetch = fromServer): Promise<LayoutView> => {
  const element = (await fixture(
    html`<layout-view .repositories=${repos} .fetchDrawing=${fetchDrawing} uuid=${UUID}></layout-view>`,
  )) as LayoutView
  await waitUntil(() => element.loaded, 'never loaded')
  await element.updateComplete
  return element
}

/** Waits until the picture reaches `state`. */
const settled = async (element: LayoutView, state: string): Promise<void> => {
  await waitUntil(
    () => element.querySelector(`[data-plan-state="${state}"]`) !== null,
    `never reached ${state}; at ${element.querySelector('[data-plan-state]')?.getAttribute('data-plan-state')}`,
  )
  await element.updateComplete
}

const text = (element: Element | null): string =>
  element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

beforeEach(() => {
  count += 1
  local = new PouchDB(`layout-view-local-${count}`)
  server = new PouchDB(`layout-view-server-${count}`)
  repos = projectRepositories(local)
  useProjectDatabase('project_local', true)
})

afterEach(async () => {
  await local.destroy()
  await server.destroy()
})

describe('a layout with its drawing here', () => {
  beforeEach(async () => {
    await repos.devices.save(complete('kitchen', 'Kitchen light', 'Ground Floor/Kitchen'))
    await repos.devices.save(draft('hall', 'Hall sensor', 'Ground Floor/Hall'))
    await repos.devices.save(complete('lamp', 'Floor lamp', 'Ground Floor'))
    await repos.devices.save(complete('attic', 'Attic fan', 'Attic'))
    await importInto(repos, {
      kitchen: { x: 100, y: 50, at: AT },
      hall: { x: 20, y: 80, at: AT },
      attic: { x: 1, y: 1, at: AT },
    })
  })

  it('shows the plan as one image named by the title, sanitised', async () => {
    const element = await view()
    await settled(element, 'shown')
    expect(text(element.querySelector('h1'))).toBe('Ground floor plan')
    const canvas = element.querySelector('mm-plan-canvas') as HTMLElement
    expect(canvas.getAttribute('role')).toBe('img')
    expect(canvas.getAttribute('aria-label')).toBe('Ground floor plan')
    expect(canvas.shadowRoot?.querySelector('#wall')).not.toBeNull()
  })

  it('draws the plan on paper that stays light in dark mode', async () => {
    // A plan is drawn for paper: dark strokes and labels over transparent areas. On the dark
    // theme's surface those would vanish, so the canvas keeps a light, opaque ground.
    document.documentElement.classList.add('wa-dark')
    try {
      const element = await view()
      await settled(element, 'shown')
      const canvas = element.querySelector('mm-plan-canvas') as HTMLElement
      const ground = getComputedStyle(canvas).backgroundColor
      const [r, g, b, a = 1] = (ground.match(/[\d.]+/g) ?? []).map(Number)
      expect(a).toBe(1)
      expect(Math.min(r ?? 0, g ?? 0, b ?? 0)).toBeGreaterThan(230)
      expect(getComputedStyle(canvas).colorScheme).toBe('light')
    } finally {
      document.documentElement.classList.remove('wa-dark')
    }
  })

  it('draws a marker per placed device in the room, a link to it, in name order', async () => {
    const element = await view()
    await settled(element, 'shown')
    const markers = [...element.querySelectorAll<HTMLAnchorElement>('[data-marker]')]
    // Name order, so Tab walks them predictably: the draft "Hall sensor", then "Kitchen light".
    // The attic fan has a position but is not in the room, so it has no marker.
    expect(markers.map((marker) => marker.getAttribute('aria-label'))).toEqual([
      'Hall sensor, draft',
      'Kitchen light',
    ])
    expect(markers.map((marker) => marker.getAttribute('href'))).toEqual([
      '#/devices/hall',
      '#/devices/kitchen',
    ])
    const kitchen = markers[1] as HTMLAnchorElement
    expect(kitchen.style.left).toBe('50%')
    expect(kitchen.style.top).toBe('50%')
    // WCAG 2.5.8: at least 24 by 24 CSS pixels.
    const box = kitchen.getBoundingClientRect()
    expect(box.width).toBeGreaterThanOrEqual(24)
    expect(box.height).toBeGreaterThanOrEqual(24)
  })

  it('marks a draft by more than colour: a dashed marker, and a tag in the list', async () => {
    const element = await view()
    await settled(element, 'shown')
    const hall = element.querySelector('[data-marker][href="#/devices/hall"]') as HTMLElement
    expect(hall.hasAttribute('data-draft')).toBe(true)
    expect(getComputedStyle(hall).borderStyle).toBe('dashed')
    const entry = element.querySelector('[data-placed] [data-device="hall"]') as HTMLElement
    expect(entry.querySelector('[data-draft-marker]')).not.toBeNull()
  })

  it('lists the placed devices as links, and the rest of the room as not on the plan', async () => {
    const element = await view()
    await settled(element, 'shown')
    const placed = [...element.querySelectorAll('[data-placed] a')].map((a) => text(a))
    expect(placed).toEqual(['Hall sensor', 'Kitchen light'])
    const unplaced = [...element.querySelectorAll('[data-unplaced] a')].map((a) => text(a))
    expect(unplaced).toEqual(['Floor lamp'])
  })

  it('never fetches a drawing that is here', async () => {
    let asked = 0
    const element = await view(async () => {
      asked += 1
    })
    await settled(element, 'shown')
    expect(asked).toBe(0)
  })
})

it('says the plan viewer could not load, offline, and shows the plan once back online', async () => {
  // The sanitiser's chunk could not be fetched: an empty canvas with no word would be the worst
  // answer, since the plan is on this device.
  await importInto(repos)
  const showPlan = vi
    .spyOn(PlanCanvas.prototype, 'showPlan')
    .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
  try {
    const element = await view()
    await settled(element, 'viewer-unavailable')
    expect(text(element.querySelector('[data-plan-status]'))).toBe(
      'The plan viewer could not be loaded. It loads the next time this device is online.',
    )
    window.dispatchEvent(new Event('online'))
    await settled(element, 'shown')
    expect(showPlan).toHaveBeenCalledTimes(2)
  } finally {
    showPlan.mockRestore()
  }
})

it('sanitises a stored plan again when it renders it', async () => {
  // A drawing written by a direct CouchDB write, past every client's import checks.
  const hostile = `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10"><script>window.__layoutRan = 1</script><rect id="r" width="5" height="5" onclick="window.__layoutRan = 1"/></svg>`
  await importInto(repos, {}, hostile)
  const element = await view()
  await settled(element, 'shown')
  const root = (element.querySelector('mm-plan-canvas') as HTMLElement).shadowRoot as ShadowRoot
  expect(root.querySelector('script')).toBeNull()
  expect(root.querySelector('#r')?.hasAttribute('onclick')).toBe(false)
  expect((window as { __layoutRan?: number }).__layoutRan).toBeUndefined()
})

it('says so when the stored plan cannot be shown', async () => {
  await importInto(repos, {}, `<svg xmlns="${SVG_NS}"><rect/></svg>`)
  const element = await view()
  await settled(element, 'unshowable')
  expect(element.querySelector('mm-plan-canvas')).toBeNull()
})

describe('a layout whose drawing is not here yet', () => {
  it('says it is downloading, with the size, then shows the plan', async () => {
    await remoteOnly()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const element = await view(async (ids) => {
      await gate
      await fromServer(ids)
    })
    await settled(element, 'downloading')
    expect(text(element.querySelector('[data-plan-status]'))).toBe('Downloading the plan (412 KB)…')
    expect(element.querySelector('[data-plan-status]')?.getAttribute('role')).toBe('status')
    release()
    await settled(element, 'shown')
  })

  it('offline: says when it will download, keeps the device list, and retries when online', async () => {
    await repos.devices.save(complete('kitchen', 'Kitchen light', 'Ground Floor/Kitchen'))
    await remoteOnly({ kitchen: { x: 1, y: 1, at: AT } })
    let online = false
    const element = await view(async (ids) => {
      if (!online) throw new TypeError('Failed to fetch')
      await fromServer(ids)
    })
    await settled(element, 'offline')
    expect(text(element.querySelector('[data-plan-status]'))).toBe(
      'The plan downloads the next time this device is online.',
    )
    expect([...element.querySelectorAll('[data-placed] a')].map((a) => text(a))).toEqual([
      'Kitchen light',
    ])
    online = true
    window.dispatchEvent(new Event('online'))
    await settled(element, 'shown')
  })

  it('says the drawing was deleted elsewhere, and offers Delete to a writer', async () => {
    // The head came back through a delete-versus-edit conflict; the server has no drawing.
    await importInto(projectRepositories(server))
    await PouchDB.replicate(server, local, { doc_ids: [LAYOUT] })
    const drawing = await server.get(`drawing:${UUID}`)
    await server.remove(drawing)
    const element = await view()
    await settled(element, 'missing')
    expect(text(element.querySelector('[data-plan-status]'))).toBe(
      'The drawing of this plan was deleted on another device.',
    )
    ;(element.querySelector('[data-delete-layout]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-confirm-delete-layout]') as HTMLElement).click()
    await waitUntil(async () => (await repos.layouts.get(LAYOUT)) === undefined, 'not deleted')
  })

  it('deletes nothing, and says why, when the connection went before Delete', async () => {
    // The deletion fetches the drawing first so that it reaches the server's copy too; with no
    // connection it is refused whole rather than leaving that copy behind.
    await importInto(projectRepositories(server))
    await PouchDB.replicate(server, local, { doc_ids: [LAYOUT] })
    await server.remove(await server.get(`drawing:${UUID}`))
    let online = true
    const element = await view(async (ids) => {
      if (!online) throw new TypeError('Failed to fetch')
      await fromServer(ids)
    })
    await settled(element, 'missing')
    online = false
    ;(element.querySelector('[data-delete-layout]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-confirm-delete-layout]') as HTMLElement).click()
    await waitUntil(() => element.querySelector('[data-delete-offline]') !== null, 'no reason')
    expect(text(element.querySelector('[data-delete-offline]'))).toBe(
      'The plan was not deleted: deleting it needs a connection. Try again when you are online.',
    )
    expect(await repos.layouts.get(LAYOUT)).toBeDefined()
  })

  it('says the drawing is incomplete when it has no plan, even after a fetch, and offers Delete', async () => {
    // A drawing some client wrote without `plan.svg`: neither loading nor offline, and never
    // going to show (the repository answers `incomplete`).
    await importInto(projectRepositories(server))
    await PouchDB.replicate(server, local, { doc_ids: [LAYOUT] })
    const { _attachments, ...bare } = (await server.get(
      `drawing:${UUID}`,
    )) as PouchDB.Core.Document<object> & { _attachments?: unknown }
    await server.put(bare)
    let fetches = 0
    const element = await view(async (ids) => {
      fetches += 1
      await fromServer(ids)
    })
    await settled(element, 'incomplete')
    expect(fetches).toBe(1)
    expect(text(element.querySelector('[data-plan-status]'))).toBe(
      'The drawing of this plan is incomplete and cannot be shown.',
    )
    expect(element.querySelector('[data-delete-layout]')).not.toBeNull()
  })

  it('offers no Delete to someone who may only read', async () => {
    await importInto(projectRepositories(server))
    await PouchDB.replicate(server, local, { doc_ids: [LAYOUT] })
    await server.remove(await server.get(`drawing:${UUID}`))
    useProjectDatabase('project_local', false)
    const element = await view()
    await settled(element, 'missing')
    expect(element.querySelector('[data-delete-layout]')).toBeNull()
  })
})

it('says there is no plan at an address that names none', async () => {
  const element = await view()
  expect(element.querySelector('[data-layout-missing]')).not.toBeNull()
  expect(element.querySelector('mm-plan-canvas')).toBeNull()
})

describe('placing devices', () => {
  /** Floor lamp is in the room and not yet placed; Kitchen light is at the centre. */
  beforeEach(async () => {
    await repos.devices.save(complete('kitchen', 'Kitchen light', 'Ground Floor/Kitchen'))
    await repos.devices.save(complete('lamp', 'Floor lamp', 'Ground Floor'))
    await repos.devices.save(draft('hall', 'Hall sensor', 'Ground Floor/Hall'))
    await importInto(repos, { kitchen: { x: 100, y: 50, at: AT } })
  })

  /** Opens the view and switches it to placing mode. */
  const placing = async (): Promise<LayoutView> => {
    const element = await view()
    await settled(element, 'shown')
    ;(element.querySelector('[data-place-devices]') as HTMLElement).click()
    await element.updateComplete
    return element
  }

  const marker = (element: LayoutView, uuid: string) =>
    element.querySelector<HTMLButtonElement>(`button[data-marker][data-device="${uuid}"]`)

  const announced = (element: LayoutView): string =>
    text(element.querySelector('[data-placing-status]'))

  const select = async (element: LayoutView, uuid: string): Promise<HTMLButtonElement> => {
    ;(element.querySelector(`[data-place="${uuid}"]`) as HTMLElement).click()
    await element.updateComplete
    await waitUntil(() => document.activeElement === marker(element, uuid), 'marker not focused')
    return marker(element, uuid) as HTMLButtonElement
  }

  const position = (button: HTMLElement | null) => [button?.style.left, button?.style.top]

  it('starts at once when the address asks for it, as after an import', async () => {
    window.history.replaceState(null, '', `#/layouts/${UUID}?place`)
    try {
      const element = await view()
      await settled(element, 'shown')
      await waitUntil(() => element.querySelector('[data-placing-bar]') !== null, 'not placing')
      // Once: the query goes, so a reload or Back does not start placing again.
      expect(window.location.hash).toBe(`#/layouts/${UUID}`)
    } finally {
      window.history.replaceState(null, '', '#/')
    }
  })

  it('is offered to a writer only', async () => {
    const element = await view()
    await settled(element, 'shown')
    expect(element.querySelector('[data-place-devices]')).not.toBeNull()
    useProjectDatabase('project_local', false)
    const reader = await view()
    await settled(reader, 'shown')
    expect(reader.querySelector('[data-place-devices]')).toBeNull()
  })

  it('makes every device in the room a Place or Move button, and every marker a button', async () => {
    const element = await placing()
    const buttons = [...element.querySelectorAll('[data-place]')].map((button) => text(button))
    expect(buttons).toEqual(['Move: Kitchen light', 'Place: Floor lamp', 'Place: Hall sensor'])
    expect(marker(element, 'kitchen')?.getAttribute('aria-label')).toBe('Kitchen light')
    expect(element.querySelector('a[data-marker]')).toBeNull()
  })

  it('places a device from the list at the centre, focused, and says where', async () => {
    const element = await placing()
    const lamp = await select(element, 'lamp')
    expect(position(lamp)).toEqual(['50%', '50%'])
    expect(lamp.hasAttribute('data-selected')).toBe(true)
    expect(element.querySelector('[data-placing-status]')?.getAttribute('aria-live')).toBe('polite')
    expect(announced(element)).toBe('Floor lamp, 50% across, 50% down')
  })

  it('moves the selected marker by 1 % with the arrows and 10 % with Shift', async () => {
    const element = await placing()
    const lamp = await select(element, 'lamp')
    await userEvent.keyboard('{ArrowRight}')
    await element.updateComplete
    expect(position(marker(element, 'lamp'))).toEqual(['51%', '50%'])
    expect(announced(element)).toBe('Floor lamp, 51% across, 50% down')
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}')
    await userEvent.keyboard('{ArrowUp}{ArrowLeft}{ArrowLeft}')
    await element.updateComplete
    expect(position(marker(element, 'lamp'))).toEqual(['49%', '59%'])
    expect(announced(element)).toBe('Floor lamp, 49% across, 59% down')
    expect(document.activeElement).toBe(lamp)
  })

  it('says so when a marker cannot move further, rather than repeating itself', async () => {
    const element = await placing()
    await select(element, 'kitchen')
    await userEvent.keyboard(
      '{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}',
    )
    await element.updateComplete
    expect(announced(element)).toBe('Kitchen light, 100% across, 50% down')
    await userEvent.keyboard('{ArrowRight}')
    await element.updateComplete
    expect(announced(element)).toBe('Kitchen light, 100% across, 50% down, at the edge of the plan')
  })

  it('returns a marker to where it was with Escape', async () => {
    const element = await placing()
    await select(element, 'kitchen')
    await userEvent.keyboard('{Shift>}{ArrowLeft}{ArrowLeft}{/Shift}')
    await element.updateComplete
    expect(position(marker(element, 'kitchen'))).toEqual(['30%', '50%'])
    await userEvent.keyboard('{Escape}')
    await element.updateComplete
    expect(position(marker(element, 'kitchen'))).toEqual(['50%', '50%'])
    expect(marker(element, 'kitchen')?.hasAttribute('data-selected')).toBe(false)
    expect(announced(element)).toBe('Kitchen light, 50% across, 50% down')
    // A device placed from the list goes back off the plan.
    await select(element, 'lamp')
    await userEvent.keyboard('{Escape}')
    await element.updateComplete
    expect(marker(element, 'lamp')).toBeNull()
  })

  it('keeps the position with Enter and lets the marker go', async () => {
    const element = await placing()
    await select(element, 'kitchen')
    await userEvent.keyboard('{ArrowDown}{Enter}')
    await element.updateComplete
    const kitchen = marker(element, 'kitchen')
    expect(position(kitchen)).toEqual(['50%', '51%'])
    expect(kitchen?.hasAttribute('data-selected')).toBe(false)
    // An arrow on a marker that is not selected does nothing.
    await userEvent.keyboard('{ArrowDown}')
    await element.updateComplete
    expect(position(marker(element, 'kitchen'))).toEqual(['50%', '51%'])
  })

  it('takes a marker off the plan with Delete, and saves that as a removal', async () => {
    const element = await placing()
    await select(element, 'kitchen')
    await userEvent.keyboard('{Delete}')
    await element.updateComplete
    expect(marker(element, 'kitchen')).toBeNull()
    expect(announced(element)).toBe('Kitchen light, removed from the plan')
    // Focus goes to the device's own button, not to the top of the page.
    expect(document.activeElement).toBe(element.querySelector('[data-place="kitchen"]'))
    ;(element.querySelector('[data-save-placing]') as HTMLElement).click()
    await waitUntil(() => element.querySelector('[data-place-devices]') !== null, 'not saved')
    const saved = await repos.layouts.get(LAYOUT)
    expect(saved?.placements.kitchen).toMatchObject({ removed: true })
  })

  it('walks the markers in name order with Tab', async () => {
    const element = await placing()
    await select(element, 'lamp')
    await userEvent.keyboard('{Enter}')
    await select(element, 'hall')
    await userEvent.keyboard('{Enter}')
    await element.updateComplete
    const order = [...element.querySelectorAll('button[data-marker]')].map((button) =>
      button.getAttribute('data-device'),
    )
    expect(order).toEqual(['lamp', 'hall', 'kitchen'])
    // And Tab really walks them so: each marker is in the focus order, one after the other.
    marker(element, 'lamp')?.focus()
    for (const next of ['hall', 'kitchen']) {
      await userEvent.keyboard('{Tab}')
      expect(document.activeElement).toBe(marker(element, next))
    }
  })

  it('moves the selected device to a point clicked on the plan, at any size', async () => {
    // Odd widths too: the plan's box then has fractional edges, while a click lands on whatever
    // coordinates the event carries. The expectation is derived from those, never assumed.
    for (const width of ['300px', '333px', '517px', '800px']) {
      const element = await placing()
      element.style.display = 'block'
      element.style.width = width
      await select(element, 'lamp')
      const box = (element.querySelector('.app-plan') as HTMLElement).getBoundingClientRect()
      const canvas = element.querySelector('mm-plan-canvas') as HTMLElement
      const click = new MouseEvent('click', {
        bubbles: true,
        clientX: box.left + box.width * 0.25,
        clientY: box.top + box.height * 0.75,
      })
      canvas.dispatchEvent(click)
      await element.updateComplete
      // Where the click really landed, as a percentage of the box: what the marker must show,
      // to the two decimals of user units a position keeps.
      const across = ((click.clientX - box.left) / box.width) * 100
      const down = ((click.clientY - box.top) / box.height) * 100
      const [left, top] = position(marker(element, 'lamp')).map((value) =>
        Number.parseFloat(value ?? ''),
      )
      expect(left).toBeCloseTo(across, 1)
      expect(top).toBeCloseTo(down, 1)
      expect(Math.abs(across - 25)).toBeLessThan(1)
      expect(Math.abs(down - 75)).toBeLessThan(1)
      expect(announced(element)).toBe(
        `Floor lamp, ${Math.round(left ?? 0)}% across, ${Math.round(top ?? 0)}% down`,
      )
    }
  })

  /** A pointer event at a fraction of the plan's box. */
  const pointer = (
    element: LayoutView,
    type: string,
    pointerId: number,
    across: number,
    down: number,
  ) => {
    const box = (element.querySelector('.app-plan') as HTMLElement).getBoundingClientRect()
    return new PointerEvent(type, {
      bubbles: true,
      pointerId,
      button: 0,
      clientX: box.left + box.width * across,
      clientY: box.top + box.height * down,
    })
  }

  /** Replication changed the devices: the view reads them again, as on a live pull. */
  const replicated = async (element: LayoutView, change: () => Promise<unknown>) => {
    await change()
    window.dispatchEvent(new Event(PROJECT_DATA_CHANGED))
    await new Promise((resolve) => setTimeout(resolve, 100))
    await element.updateComplete
  }

  it('keeps dragging the same device when a rename reorders the markers mid-drag', async () => {
    const element = await placing()
    await select(element, 'lamp')
    await userEvent.keyboard('{Enter}')
    // Markers in name order: Floor lamp, Kitchen light. The kitchen light is dragged.
    const kitchen = marker(element, 'kitchen') as HTMLButtonElement
    kitchen.dispatchEvent(pointer(element, 'pointerdown', 1, 0.5, 0.5))
    // Renamed elsewhere so that it now sorts after the kitchen light.
    await replicated(element, async () => {
      const lamp = (await repos.devices.get(documentId('device', 'lamp'))) as DeviceDocument
      await repos.devices.save({ ...lamp, name: 'Zed lamp' })
    })
    expect(marker(element, 'kitchen')).toBe(kitchen)
    kitchen.dispatchEvent(pointer(element, 'pointermove', 1, 0.1, 0.2))
    kitchen.dispatchEvent(pointer(element, 'pointerup', 1, 0.1, 0.2))
    await element.updateComplete
    expect(position(marker(element, 'kitchen'))).toEqual(['10%', '20%'])
    expect(position(marker(element, 'lamp'))).toEqual(['50%', '50%'])
  })

  it('ends a drag whose marker went away, so the next drag works', async () => {
    const element = await placing()
    await select(element, 'lamp')
    await userEvent.keyboard('{Enter}')
    const kitchen = marker(element, 'kitchen') as HTMLButtonElement
    kitchen.dispatchEvent(pointer(element, 'pointerdown', 1, 0.5, 0.5))
    // Deleted elsewhere mid-drag: its marker leaves the page, and with it the pointer capture.
    // The browser then sends the release to the document, not to the gone marker.
    await replicated(element, async () => {
      await repos.devices.remove(
        (await repos.devices.get(documentId('device', 'kitchen'))) as DeviceDocument,
      )
    })
    expect(marker(element, 'kitchen')).toBeNull()
    document.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 1, bubbles: true }))
    const lamp = marker(element, 'lamp') as HTMLButtonElement
    // Another pointer: a stuck drag of pointer 1 would refuse it.
    lamp.dispatchEvent(pointer(element, 'pointerdown', 2, 0.5, 0.5))
    lamp.dispatchEvent(pointer(element, 'pointermove', 2, 0.3, 0.3))
    await element.updateComplete
    expect(position(marker(element, 'lamp'))).toEqual(['30%', '30%'])
  })

  it('offers no Place to a device whose id a selector or a placement key cannot hold', async () => {
    // A direct write or another client: a device id that is not letters, digits, - and _.
    await local.put({ ...complete('x', 'Odd device', 'Ground Floor'), _id: 'device:a"]' })
    const element = await placing()
    const odd = [...element.querySelectorAll('[data-unplaced] li')].find((li) =>
      text(li).includes('Odd device'),
    ) as HTMLElement
    expect(odd).toBeDefined()
    expect(odd.querySelector('[data-place]')).toBeNull()
    // Every other device can still be placed and focused.
    await select(element, 'lamp')
  })

  it('saves even when the stored head carries a placement key no device can have', async () => {
    const stored = await local.get(LAYOUT)
    await local.put({
      ...stored,
      placements: { kitchen: { x: 100, y: 50, at: AT }, 'a"]': { x: 1, y: 1, at: AT } },
    })
    const element = await placing()
    await select(element, 'lamp')
    await userEvent.keyboard('{Enter}')
    ;(element.querySelector('[data-save-placing]') as HTMLElement).click()
    await waitUntil(() => element.querySelector('[data-place-devices]') !== null, 'not saved')
    const raw = (await local.get(LAYOUT)) as unknown as LayoutHead
    expect(Object.keys(raw.placements).sort()).toEqual(['kitchen', 'lamp'])
  })

  it('drags a marker with one pointer, and ignores a second pointer meanwhile', async () => {
    const element = await placing()
    const kitchen = marker(element, 'kitchen') as HTMLButtonElement
    const box = (element.querySelector('.app-plan') as HTMLElement).getBoundingClientRect()
    const at = (type: string, pointerId: number, across: number, down: number) =>
      new PointerEvent(type, {
        bubbles: true,
        pointerId,
        isPrimary: pointerId === 1,
        button: 0,
        clientX: box.left + box.width * across,
        clientY: box.top + box.height * down,
      })
    kitchen.dispatchEvent(at('pointerdown', 1, 0.5, 0.5))
    kitchen.dispatchEvent(at('pointermove', 1, 0.1, 0.2))
    await element.updateComplete
    expect(position(marker(element, 'kitchen'))).toEqual(['10%', '20%'])
    // A second finger, on the same marker: neither starts a drag nor moves anything.
    kitchen.dispatchEvent(at('pointerdown', 2, 0.9, 0.9))
    kitchen.dispatchEvent(at('pointermove', 2, 0.9, 0.9))
    await element.updateComplete
    expect(position(marker(element, 'kitchen'))).toEqual(['10%', '20%'])
    kitchen.dispatchEvent(at('pointerup', 1, 0.1, 0.2))
    kitchen.dispatchEvent(at('pointermove', 1, 0.7, 0.7))
    await element.updateComplete
    expect(position(marker(element, 'kitchen'))).toEqual(['10%', '20%'])
    expect(announced(element)).toBe('Kitchen light, 10% across, 20% down')
  })

  it('saves the drawing first, with the woven copy regenerated, then the head', async () => {
    const element = await placing()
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
    await select(element, 'lamp')
    await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}{Enter}')
    expect(element.holdsInput()).toBe(true)
    ;(element.querySelector('[data-save-placing]') as HTMLElement).click()
    await waitUntil(() => element.querySelector('[data-place-devices]') !== null, 'not saved')
    expect(order).toEqual(['drawing', 'head'])
    expect(element.holdsInput()).toBe(false)
    const saved = await repos.layouts.get(LAYOUT)
    expect(saved?.placements.lamp).toMatchObject({ x: 120, y: 50 })
    expect(saved?.placements.kitchen).toEqual({ x: 100, y: 50, at: AT })
    const drawing = await repos.layouts.drawing(LAYOUT)
    const woven = new TextDecoder().decode(drawing?.woven)
    expect(woven).toContain('href="#/devices/lamp"')
    expect(woven).toContain('href="#/devices/kitchen"')
    expect(woven).not.toContain('34970112332')
    expect(element.querySelector('[data-marker][href="#/devices/lamp"]')).not.toBeNull()
  })

  it('asks before leaving with unsaved moves, in words about the plan', async () => {
    const element = await placing()
    expect(element.hasAttribute('data-leave-guard')).toBe(true)
    expect(element.holdsInput()).toBe(false)
    await select(element, 'kitchen')
    await userEvent.keyboard('{ArrowRight}{Enter}')
    expect(element.holdsInput()).toBe(true)
    const answer = element.confirmLeave()
    await waitUntil(
      () => element.querySelector('[data-leave-dialog][open]') !== null,
      'no question',
    )
    expect(text(element.querySelector('[data-leave-dialog] p'))).toBe(
      'The devices you moved on this plan have not been saved. If you leave, the moves are lost.',
    )
    const dialog = element.querySelector('[data-leave-dialog]') as HTMLElement
    const hidden = new Promise((resolve) => dialog.addEventListener('wa-after-hide', resolve))
    ;(element.querySelector('[data-leave-discard]') as HTMLElement).click()
    expect(await answer).toBe(true)
    // Closed for good, so the focus it hands back cannot land in the next test.
    await hidden
    element.release()
    expect(element.holdsInput()).toBe(false)
  })

  it('takes back the leave question once a save has stored the moves', async () => {
    const element = await placing()
    await select(element, 'kitchen')
    await userEvent.keyboard('{ArrowRight}{Enter}')
    const answer = element.confirmLeave()
    await waitUntil(
      () => element.querySelector('[data-leave-dialog][open]') !== null,
      'no question',
    )
    ;(element.querySelector('[data-save-placing]') as HTMLElement).click()
    await waitUntil(() => element.querySelector('[data-place-devices]') !== null, 'not saved')
    // Withdrawn as Stay: nothing is unsaved any more, and the shell then reads where it is.
    expect(await answer).toBe(false)
    await waitUntil(
      () => element.querySelector('[data-leave-dialog][open]') === null,
      'the question still warns about saved moves',
    )
  })

  it('takes no move while a save is under way, so none is dropped as saved', async () => {
    const element = await placing()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { saveWoven } = repos.layouts
    repos.layouts.saveWoven = async (...args) => {
      await gate
      return saveWoven(...args)
    }
    const lamp = await select(element, 'lamp')
    await userEvent.keyboard('{ArrowRight}')
    await element.updateComplete
    ;(element.querySelector('[data-save-placing]') as HTMLElement).click()
    await waitUntil(() => element.saving, 'never saving')
    // Every way of moving, during the save: arrows, a click on the plan, a drag, the list.
    lamp.focus()
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}')
    const box = (element.querySelector('.app-plan') as HTMLElement).getBoundingClientRect()
    ;(element.querySelector('mm-plan-canvas') as HTMLElement).dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: box.left + 5, clientY: box.top + 5 }),
    )
    const kitchen = marker(element, 'kitchen') as HTMLButtonElement
    kitchen.dispatchEvent(pointer(element, 'pointerdown', 1, 0.5, 0.5))
    kitchen.dispatchEvent(pointer(element, 'pointermove', 1, 0.1, 0.1))
    kitchen.dispatchEvent(pointer(element, 'pointerup', 1, 0.1, 0.1))
    ;(element.querySelector('[data-place="hall"]') as HTMLElement).click()
    await element.updateComplete
    expect(position(marker(element, 'lamp'))).toEqual(['51%', '50%'])
    expect(position(marker(element, 'kitchen'))).toEqual(['50%', '50%'])
    expect(marker(element, 'hall')).toBeNull()
    release()
    await waitUntil(() => element.querySelector('[data-place-devices]') !== null, 'not saved')
    const saved = await repos.layouts.get(LAYOUT)
    expect(saved?.placements.lamp).toMatchObject({ x: 102, y: 50 })
    expect(saved?.placements.kitchen).toEqual({ x: 100, y: 50, at: AT })
    expect(saved?.placements.hall).toBeUndefined()
  })

  it('discards every change with Cancel', async () => {
    const element = await placing()
    await select(element, 'kitchen')
    await userEvent.keyboard('{ArrowRight}{Enter}')
    ;(element.querySelector('[data-cancel-placing]') as HTMLElement).click()
    await element.updateComplete
    expect(element.holdsInput()).toBe(false)
    expect(
      (element.querySelector('a[data-marker][href="#/devices/kitchen"]') as HTMLElement).style.left,
    ).toBe('50%')
  })
})

describe('regenerating a stale woven copy', () => {
  beforeEach(async () => {
    await repos.devices.save(complete('kitchen', 'Kitchen light', 'Ground Floor/Kitchen'))
    // Imported with a woven copy that is no weave at all, as before PR 7.
    await importInto(repos, { kitchen: { x: 100, y: 50, at: AT } })
  })

  const current = async (): Promise<string> => {
    const head = await repos.layouts.get(LAYOUT)
    const { wovenPlacements } = await import('../../../src/domain/index.js')
    return wovenFromOf(
      head?.plan.digest ?? '',
      wovenPlacements(head as LayoutHead, await repos.devices.list()),
    )
  }

  it('is regenerated when a writer opens the layout', async () => {
    const element = await view()
    await settled(element, 'shown')
    const expected = await current()
    await waitUntil(
      async () => (await repos.layouts.drawing(LAYOUT))?.wovenFrom === expected,
      'never regenerated',
    )
    const woven = new TextDecoder().decode((await repos.layouts.drawing(LAYOUT))?.woven)
    expect(woven).toContain('href="#/devices/kitchen"')
  })

  it('is not written again when it is current', async () => {
    const first = await view()
    await settled(first, 'shown')
    const expected = await current()
    await waitUntil(
      async () => (await repos.layouts.drawing(LAYOUT))?.wovenFrom === expected,
      'never regenerated',
    )
    const rev = (await repos.layouts.drawing(LAYOUT))?._rev
    first.remove()
    const second = await view()
    await settled(second, 'shown')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await repos.layouts.drawing(LAYOUT))?._rev).toBe(rev)
  })

  it('is left alone by someone who may only read', async () => {
    useProjectDatabase('project_local', false)
    const element = await view()
    await settled(element, 'shown')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await repos.layouts.drawing(LAYOUT))?.wovenFrom).toBe('')
  })
})

describe('exporting', () => {
  let downloads: { bytes: Uint8Array; filename: string }[]

  beforeEach(async () => {
    downloads = []
    await repos.devices.save(complete('kitchen', 'Kitchen light', 'Ground Floor/Kitchen'))
    await importInto(repos, { kitchen: { x: 100, y: 50, at: AT } })
  })

  const exporting = async (from: ProjectRepositories = repos): Promise<LayoutView> => {
    const element = (await fixture(
      html`<layout-view
        .repositories=${from}
        .fetchDrawing=${fromServer}
        .projectName=${'Home'}
        .download=${(bytes: Uint8Array, filename: string) => downloads.push({ bytes, filename })}
        uuid=${UUID}
      ></layout-view>`,
    )) as LayoutView
    await waitUntil(() => element.loaded, 'never loaded')
    await settled(element, 'shown')
    return element
  }

  /** Opens the ⋯ menu as a person does, and chooses `file`. */
  const choose = async (element: LayoutView, file: 'woven' | 'plan'): Promise<void> => {
    const trigger = element.querySelector('[data-layout-actions] wa-button[slot="trigger"]')
    await userEvent.click(trigger as HTMLElement)
    const item = element.querySelector(`wa-dropdown-item[data-export="${file}"]`) as HTMLElement
    await waitUntil(() => item.checkVisibility(), 'menu never opened')
    await userEvent.click(item)
    await waitUntil(() => downloads.length > 0, 'nothing downloaded')
  }

  it('offers both downloads in a menu named for the plan, to a writer and a reader alike', async () => {
    for (const editable of [true, false]) {
      useProjectDatabase('project_local', editable)
      const element = await exporting()
      const trigger = element.querySelector('[data-layout-actions] wa-button[slot="trigger"]')
      expect(trigger?.querySelector('wa-icon')?.getAttribute('label')).toBe('Plan actions')
      const items = [...element.querySelectorAll('[data-layout-actions] wa-dropdown-item')]
      expect(items.map((item) => [item.getAttribute('data-export'), text(item)])).toEqual([
        ['woven', 'Download plan with devices'],
        ['plan', 'Download original plan'],
      ])
      element.remove()
    }
  })

  it('downloads the plan with devices, woven now, named after the project and the plan', async () => {
    const element = await exporting()
    await choose(element, 'woven')
    expect(downloads[0]?.filename).toBe('Home – Ground floor plan.svg')
    const woven = new TextDecoder().decode(downloads[0]?.bytes)
    expect(woven).toContain('href="#/devices/kitchen"')
    expect(woven).not.toContain('34970112332')
  })

  it('downloads the original plan, without devices', async () => {
    const element = await exporting()
    await choose(element, 'plan')
    expect(downloads[0]?.filename).toBe('Home – Ground floor plan (original).svg')
    const plan = new TextDecoder().decode(downloads[0]?.bytes)
    expect(plan).toContain('id="wall"')
    expect(plan).not.toContain('#/devices/')
  })

  it('is not offered while placing', async () => {
    const element = await exporting()
    ;(element.querySelector('[data-place-devices]') as HTMLElement).click()
    await element.updateComplete
    expect(element.querySelector('[data-layout-actions]')).toBeNull()
  })

  it('exports from a locked project, which may view its plans', async () => {
    const store = await lockedDatabase()
    try {
      await store.unlocked.devices.save(
        complete('kitchen', 'Kitchen light', 'Ground Floor/Kitchen'),
      )
      await importInto(store.unlocked, { kitchen: { x: 100, y: 50, at: AT } })
      const rev = (await store.locked.layouts.drawing(LAYOUT))?._rev
      const element = await exporting(store.locked)
      await choose(element, 'woven')
      const woven = new TextDecoder().decode(downloads[0]?.bytes)
      expect(woven).toContain('<title>Kitchen light</title>')
      expect(woven).not.toMatch(/\d{11}/)
      expect((await store.locked.layouts.drawing(LAYOUT))?._rev).toBe(rev)
    } finally {
      await store.destroy()
    }
  })

  it('lets a placing save wait for an export still writing its copy back, so neither conflicts', async () => {
    const element = await exporting()
    // Opening regenerated the imported copy; a rename since makes it stale again, so the export
    // writes back. The page is not told, as replication would tell it, so only the export writes.
    await waitUntil(async () => (await repos.layouts.drawing(LAYOUT))?.wovenFrom !== '', 'open')
    await repos.devices.save({
      ...(await repos.devices.get(documentId('device', 'kitchen'))),
      name: 'Pendant',
    } as never)
    const { saveWoven } = repos.layouts
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    // The interleaving that conflicts: the export's write is held, the save reads the drawing,
    // the export's write lands, and the save then writes on top of the revision it read.
    let exportWrite: Promise<unknown> = Promise.resolve()
    let calls = 0
    repos.layouts.saveWoven = async (...args) => {
      calls += 1
      if (calls === 1) {
        exportWrite = held.then(() => saveWoven(...args))
        return exportWrite as ReturnType<typeof saveWoven>
      }
      await exportWrite.catch(() => undefined)
      return saveWoven(...args)
    }
    await choose(element, 'woven')
    ;(element.querySelector('[data-place-devices]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-place="kitchen"]') as HTMLElement).click()
    await element.updateComplete
    await userEvent.keyboard('{ArrowRight}{Enter}')
    ;(element.querySelector('[data-save-placing]') as HTMLElement).click()
    setTimeout(release, 100)
    await waitUntil(
      () =>
        element.querySelector('[data-place-devices]') !== null ||
        element.querySelector('[data-placing-failure]') !== null,
      'the save never finished',
    )
    expect(element.querySelector('[data-placing-failure]')).toBeNull()
    expect((await repos.layouts.get(LAYOUT))?.placements.kitchen?.x).toBe(102)
  })

  it('says so when the plan is gone by the time it is chosen', async () => {
    const element = await exporting()
    // Deleted on another device after the page read it.
    repos.layouts.get = async () => undefined
    const trigger = element.querySelector('[data-layout-actions] wa-button[slot="trigger"]')
    await userEvent.click(trigger as HTMLElement)
    const item = element.querySelector('wa-dropdown-item[data-export="woven"]') as HTMLElement
    await waitUntil(() => item.checkVisibility(), 'menu never opened')
    await userEvent.click(item)
    await waitUntil(() => element.querySelector('[data-export-failure]') !== null, 'no message')
    expect(text(element.querySelector('[data-export-failure]'))).toBe(
      'The plan was not downloaded. It may have been deleted on another device.',
    )
    expect(downloads).toEqual([])
  })
})
