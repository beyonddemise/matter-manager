import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/dialog/dialog.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import PouchDB from 'pouchdb-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { useProjectDatabase } from '../../../src/ui/db/project-database.js'
import { PlanCanvas } from '../../../src/ui/layouts/plan-canvas.js'
import type { LayoutView } from '../../../src/ui/views/layout.js'
import '@awesome.me/webawesome-pro/dist/styles/webawesome.css'
import '@awesome.me/webawesome-pro/dist/styles/themes/glossy.css'
import '@awesome.me/webawesome-pro/dist/styles/color/palettes/anodized.css'
import '../../../src/ui/styles/app.css'
import '../../../src/ui/views/layout.js'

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
