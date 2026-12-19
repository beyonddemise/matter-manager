import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/dialog/dialog.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/input/input.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import PouchDB from 'pouchdb-browser'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type DrawingFetch,
  type ProjectRepositories,
  projectRepositories,
} from '../../../src/data/index.js'
import {
  type DeviceDocument,
  documentId,
  type LayoutHead,
  roomPathKey,
  type Unsaved,
} from '../../../src/domain/index.js'
import { PROJECT_CHANGED } from '../../../src/ui/current-project.js'
import { useProjectDatabase } from '../../../src/ui/db/project-database.js'
import { wovenFromOf } from '../../../src/ui/layouts/weave.js'
import type { RoomsView } from '../../../src/ui/views/rooms.js'
import '../../../src/ui/views/rooms.js'
import { browserDatabase, type TestDatabase } from '../support/browser-database.js'

/**
 * Plans on the Rooms page (#143, spec *Import* and *Fetching a drawing on demand*): each room's
 * plans, adding one through the import dialog, and "Download plans for offline use".
 *
 * The import checks themselves are `layouts/import.browser.test.ts`; here, the dialog says what
 * they found and saves only what passed.
 */

const SVG_NS = 'http://www.w3.org/2000/svg'
const AT = '2026-11-24T10:00:00.000Z'

let database: TestDatabase

const device = (id: string, room: string): Unsaved<DeviceDocument> => ({
  _id: id,
  type: 'device',
  name: 'Lamp',
  room,
  manualCode: '34970112332',
  installedAt: '2026-09-02',
  addedAt: '2026-09-02T09:00:00.000Z',
  disabled: false,
  remarks: [],
})

const plan = (uuid: string, room: string, title = `${room} plan`): Promise<LayoutHead> =>
  database.repositories.layouts.create(
    {
      _id: documentId('layout', uuid),
      type: 'layout',
      room,
      title,
      viewBox: [0, 0, 100, 100],
      plan: { bytes: 6, digest: `sha256-${'A'.repeat(43)}=` },
      placements: {},
      roomAt: AT,
      titleAt: AT,
      createdAt: AT,
    },
    {
      plan: new TextEncoder().encode('<svg/>'),
      woven: new TextEncoder().encode('<svg/>'),
      wovenFrom: '',
    },
  )

/** A head whose drawing is not on this device, as if it had never been fetched. */
const headWithoutDrawing = async (uuid: string) => {
  await plan('template', 'Attic')
  const { _rev, ...head } = (await database.repositories.layouts.get(
    'layout:template',
  )) as LayoutHead
  await database.repositories.layouts.save({ ...head, _id: `layout:${uuid}` })
}

const view = async (
  repositories: ProjectRepositories = database.repositories,
  fetchDrawing: DrawingFetch = async () => {},
): Promise<RoomsView> => {
  const element = (await fixture(
    html`<rooms-view .repositories=${repositories} .fetchDrawing=${fetchDrawing}></rooms-view>`,
  )) as RoomsView
  await waitUntil(() => element.loaded, 'never loaded')
  await element.updateComplete
  return element
}

const row = (element: RoomsView, path: string): HTMLElement =>
  element.querySelector(`[data-room-key="${CSS.escape(roomPathKey(path))}"]`) as HTMLElement

const text = (node: Element | null): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

/** Chooses `content` as the file in the open import dialog, as a person picking it would. */
async function choose(element: RoomsView, content: string): Promise<void> {
  const input = element.querySelector('[data-plan-file]') as HTMLInputElement
  const transfer = new DataTransfer()
  transfer.items.add(new File([content], 'ground-floor.svg', { type: 'image/svg+xml' }))
  input.files = transfer.files
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await waitUntil(
    () =>
      element.querySelector('[data-plan-preview] mm-plan-canvas') !== null ||
      element.querySelector('[data-plan-problem]') !== null,
    'the dialog never answered the file',
  )
  await element.updateComplete
}

const field = (element: RoomsView, name: string) =>
  element.querySelector(`[data-import-${name}]`) as HTMLElement & { value: string }

beforeEach(() => {
  database = browserDatabase()
  useProjectDatabase('project_local', true)
  window.location.hash = '#/rooms'
})

afterEach(async () => {
  window.location.hash = ''
  await database.destroy()
})

describe("a room's plans", () => {
  it('lists the plans filed in each room, linked to their page', async () => {
    await database.repositories.devices.save(device('device:a', 'Ground Floor/Kitchen'))
    await plan('floor', 'Ground Floor', 'Floor plan')
    await plan('wiring', 'Ground Floor', 'Electrical plan')
    await plan('kitchen', 'Ground Floor/Kitchen')
    const element = await view()
    const links = [...row(element, 'Ground Floor').querySelectorAll('[data-room-plan]')]
    expect(links.map((link) => [text(link), link.getAttribute('href')])).toEqual([
      ['Electrical plan', '#/layouts/wiring'],
      ['Floor plan', '#/layouts/floor'],
    ])
    expect(row(element, 'Ground Floor/Kitchen').querySelectorAll('[data-room-plan]')).toHaveLength(
      1,
    )
  })

  it('lists a plan it cannot read as one that cannot be shown', async () => {
    await plan('fine', 'Attic')
    // A head written past every client's checks: a viewBox with no area.
    const { _rev, ...fine } = (await database.repositories.layouts.get('layout:fine')) as LayoutHead
    await database.repositories.layouts.save({
      ...fine,
      _id: 'layout:broken',
      viewBox: [0, 0, 0, 0],
    })
    const element = await view()
    expect(element.querySelectorAll('[data-unreadable-plan]')).toHaveLength(1)
  })
})

describe('deleting a plan that cannot be shown', () => {
  /** A head no client would write: a viewBox with no area. Its drawing is not here. */
  const unreadable = async () => {
    await plan('fine', 'Attic')
    const { _rev, ...fine } = (await database.repositories.layouts.get('layout:fine')) as LayoutHead
    await database.repositories.layouts.save({
      ...fine,
      _id: 'layout:broken',
      viewBox: [0, 0, 0, 0],
    })
  }

  const confirmDelete = async (element: RoomsView) => {
    ;(element.querySelector('[data-delete-unreadable]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-confirm-delete-unreadable]') as HTMLElement).click()
  }

  it('deletes it, fetching its drawing first so the deletion reaches the server', async () => {
    await unreadable()
    const fetched: string[] = []
    const element = await view(database.repositories, async (ids) => {
      fetched.push(...ids)
    })
    await confirmDelete(element)
    await waitUntil(() => element.querySelector('[data-unreadable-plan]') === null, 'not deleted')
    expect(fetched).toEqual(['drawing:broken'])
    expect(await database.repositories.layouts.get('layout:broken')).toBeUndefined()
  })

  it('deletes nothing, and says why, with no connection', async () => {
    await unreadable()
    const element = await view(database.repositories, async () => {
      throw new TypeError('Failed to fetch')
    })
    await confirmDelete(element)
    await waitUntil(() => element.querySelector('[data-delete-offline]') !== null, 'no reason')
    expect(text(element.querySelector('[data-delete-offline]'))).toBe(
      'The plan was not deleted: deleting it needs a connection. Try again when you are online.',
    )
    expect(element.querySelectorAll('[data-unreadable-plan]')).toHaveLength(1)
  })
})

describe('adding a plan', () => {
  it('is offered for each room and for a new one, to writers only', async () => {
    await database.repositories.devices.save(device('device:a', 'Attic'))
    const writable = await view()
    expect(row(writable, 'Attic').querySelector('[data-add-plan]')).not.toBeNull()
    expect(writable.querySelector('[data-add-plan-page]')).not.toBeNull()
    writable.remove()

    useProjectDatabase('project_readonly', false)
    const readable = await view()
    expect(readable.querySelector('[data-add-plan]')).toBeNull()
    expect(readable.querySelector('[data-add-plan-page]')).toBeNull()
  })

  it('previews the sanitised plan, says what was removed, saves it and opens it', async () => {
    await database.repositories.devices.save(device('device:a', 'Ground Floor'))
    const element = await view()
    ;(row(element, 'Ground Floor').querySelector('[data-add-plan]') as HTMLElement).click()
    await element.updateComplete
    expect(field(element, 'room').value).toBe('Ground Floor')
    expect(field(element, 'title').value).toBe('Ground Floor plan')

    await choose(
      element,
      `<svg xmlns="${SVG_NS}" viewBox="0 0 40 20"><script>alert(1)</script><rect id="wall" width="40" height="20"/></svg>`,
    )
    const canvas = element.querySelector('[data-plan-preview] mm-plan-canvas') as HTMLElement
    expect(canvas.shadowRoot?.querySelector('#wall')).not.toBeNull()
    expect(canvas.shadowRoot?.querySelector('script')).toBeNull()
    expect(text(element.querySelector('[data-plan-removed]'))).toBe('Removed: 1 script.')

    ;(element.querySelector('[data-save-plan]') as HTMLElement).click()
    await waitUntil(() => window.location.hash.startsWith('#/layouts/'), 'never opened the plan')
    // Opened in placing mode (spec, *Import*: "After saving, the app opens the new layout in
    // placing mode").
    expect(window.location.hash).toMatch(/^#\/layouts\/[\w-]+\?place$/)
    const uuid = window.location.hash.slice('#/layouts/'.length, -'?place'.length)
    const saved = await database.repositories.layouts.get(documentId('layout', uuid))
    expect(saved).toMatchObject({
      room: 'Ground Floor',
      title: 'Ground Floor plan',
      placements: {},
    })
    const drawing = await database.repositories.layouts.drawing(documentId('layout', uuid))
    const stored = new TextDecoder().decode(drawing?.plan)
    expect(stored).toContain('id="wall"')
    expect(stored).not.toContain('script')
    // The woven copy is woven at import: the plan plus an empty device group, and current.
    const woven = new TextDecoder().decode(drawing?.woven)
    expect(woven).toContain('id="wall"')
    expect(woven).toMatch(/<g id="mm-devices" [^>]*data-mm-layout="[\w-]+"[^>]*\/>/)
    expect(drawing?.wovenFrom).toBe(await wovenFromOf(saved?.plan.digest ?? '', [], []))
  })

  it('says why a file was refused, and saves nothing', async () => {
    const element = await view()
    ;(element.querySelector('[data-add-plan-page]') as HTMLElement).click()
    await element.updateComplete
    await choose(element, `<svg xmlns="${SVG_NS}"><rect/></svg>`)
    expect(text(element.querySelector('[data-plan-problem]'))).toContain('no usable size')
    expect(element.querySelector('[data-save-plan]')?.hasAttribute('disabled')).toBe(true)
    expect((await database.repositories.layouts.list()).heads).toEqual([])
  })

  it('reuses the spelling of a room that exists', async () => {
    await database.repositories.devices.save(device('device:a', 'Ground Floor'))
    const element = await view()
    ;(element.querySelector('[data-add-plan-page]') as HTMLElement).click()
    await element.updateComplete
    await choose(
      element,
      `<svg xmlns="${SVG_NS}" viewBox="0 0 4 2"><rect width="4" height="2"/></svg>`,
    )
    field(element, 'room').value = 'ground floor/Hall'
    field(element, 'title').value = 'Hall'
    ;(element.querySelector('[data-save-plan]') as HTMLElement).click()
    await waitUntil(() => window.location.hash.startsWith('#/layouts/'), 'never saved')
    const { heads } = await database.repositories.layouts.list()
    expect(heads.map((head) => head.room)).toEqual(['Ground Floor/Hall'])
  })

  it('keeps the dialog open and says why when the room is not a room path', async () => {
    const element = await view()
    ;(element.querySelector('[data-add-plan-page]') as HTMLElement).click()
    await element.updateComplete
    await choose(
      element,
      `<svg xmlns="${SVG_NS}" viewBox="0 0 4 2"><rect width="4" height="2"/></svg>`,
    )
    field(element, 'room').value = ' '
    ;(element.querySelector('[data-save-plan]') as HTMLElement).click()
    await element.updateComplete
    expect(field(element, 'room').getAttribute('hint')).toBe('A room needs a name.')
    expect((await database.repositories.layouts.list()).heads).toEqual([])
  })
})

describe('downloading plans for offline use', () => {
  it('is offered once the project has a plan, and fetches every missing drawing', async () => {
    await plan('a', 'Attic')
    const asked: (readonly string[])[] = []
    const element = await view(database.repositories, async (ids) => {
      asked.push(ids)
    })
    ;(element.querySelector('[data-download-plans]') as HTMLElement).click()
    await waitUntil(() => text(element.querySelector('[data-download-status]')) !== '', 'no answer')
    // The drawing is already here, so nothing is fetched, and the page says all are here.
    expect(asked).toEqual([])
    expect(text(element.querySelector('[data-download-status]'))).toBe(
      'Every plan of this project is on this device.',
    )
    expect(element.querySelector('[data-download-status]')?.getAttribute('role')).toBe('status')
  })

  it('fetches the drawings that are not here, and says all are here once they are', async () => {
    // A server with the whole plan, and this device with its head alone, as the routine pull
    // leaves it. The fetch is the real one's shape: a pull of exactly the ids asked for.
    const server = new PouchDB(`rooms-download-server-${Date.now()}`)
    const here = new PouchDB(`rooms-download-local-${Date.now()}`)
    try {
      const head = await projectRepositories(server).layouts.create(
        {
          _id: documentId('layout', 'cellar'),
          type: 'layout',
          room: 'Cellar',
          title: 'Cellar plan',
          viewBox: [0, 0, 100, 100],
          plan: { bytes: 6, digest: `sha256-${'A'.repeat(43)}=` },
          placements: {},
          roomAt: AT,
          titleAt: AT,
          createdAt: AT,
        },
        {
          plan: new TextEncoder().encode('<svg/>'),
          woven: new TextEncoder().encode('<svg/>'),
          wovenFrom: '',
        },
      )
      await PouchDB.replicate(server, here, { doc_ids: [head._id] })
      const repositories = projectRepositories(here)
      expect(await repositories.layouts.drawing(head._id)).toBeUndefined()
      const asked: string[] = []
      const element = await view(repositories, async (ids) => {
        asked.push(...ids)
        await PouchDB.replicate(server, here, { doc_ids: [...ids] })
      })
      ;(element.querySelector('[data-download-plans]') as HTMLElement).click()
      await waitUntil(
        () => text(element.querySelector('[data-download-status]')) !== '',
        'no answer',
      )
      expect(asked).toEqual(['drawing:cellar'])
      expect(text(element.querySelector('[data-download-status]'))).toBe(
        'Every plan of this project is on this device.',
      )
      expect(await repositories.layouts.drawing(head._id)).toBeDefined()
    } finally {
      await server.destroy()
      await here.destroy()
    }
  })

  it('drops a download that ends after the project changed, and leaves the button idle', async () => {
    await headWithoutDrawing('a')
    let finish: () => void = () => {}
    const element = await view(
      database.repositories,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const button = () =>
      element.querySelector('[data-download-plans]') as HTMLElement & {
        loading: boolean
      }
    button().click()
    await waitUntil(() => button().loading, 'never started')

    // The same repositories stand in for project B: what matters is the page's own state.
    window.dispatchEvent(new CustomEvent(PROJECT_CHANGED))
    await element.updateComplete
    await waitUntil(() => element.querySelector('[data-download-plans]') !== null, 'never reloaded')
    await element.updateComplete
    expect(button().loading).toBe(false)

    finish()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await element.updateComplete
    expect(text(element.querySelector('[data-download-status]'))).toBe('')
    expect(button().loading).toBe(false)
  })

  it('says when it could not download them', async () => {
    await headWithoutDrawing('a')
    const element = await view(database.repositories, () =>
      Promise.reject(new TypeError('Failed to fetch')),
    )
    ;(element.querySelector('[data-download-plans]') as HTMLElement).click()
    await waitUntil(() => text(element.querySelector('[data-download-status]')) !== '', 'no answer')
    expect(text(element.querySelector('[data-download-status]'))).toBe(
      'The plans could not be downloaded. Try again when this device is online.',
    )
  })

  it('says which it could not, when the fetch worked but a drawing is gone or unusable', async () => {
    // Deleted on another device, or written without its plan: no connection would help, so the
    // sentence does not ask for one. Each plan says which when it is opened.
    await headWithoutDrawing('gone')
    const element = await view(database.repositories, async () => {})
    ;(element.querySelector('[data-download-plans]') as HTMLElement).click()
    await waitUntil(() => text(element.querySelector('[data-download-status]')) !== '', 'no answer')
    expect(text(element.querySelector('[data-download-status]'))).toBe(
      'Some plans could not be downloaded: they were deleted or are incomplete. Open one to see which.',
    )
  })

  it('is not offered when there is no plan', async () => {
    await database.repositories.devices.save(device('device:a', 'Attic'))
    const element = await view()
    expect(element.querySelector('[data-download-plans]')).toBeNull()
  })
})
