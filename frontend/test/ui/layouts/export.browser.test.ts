import PouchDB from 'pouchdb-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type DrawingFetch,
  type ProjectRepositories,
  projectRepositories,
} from '../../../src/data/index.js'
import {
  type DeviceDocument,
  documentId,
  drawingIdOf,
  type LayoutHead,
  type Unsaved,
  wovenPlacements,
} from '../../../src/domain/index.js'
import {
  exportLayout,
  type LayoutExportDependencies,
  layoutFilename,
  offerSvgDownload,
} from '../../../src/ui/layouts/export.js'
import { wovenFromOf } from '../../../src/ui/layouts/weave.js'
import { lockedDatabase } from '../support/locked-database.js'

/**
 * Exporting a layout (#143, spec *Export*): the original plan and the plan with devices, each
 * as an SVG file.
 *
 * What is pinned: both files come from `sanitisePlan` output, never from stored bytes as they
 * are, so a hostile `plan.svg` or a forged `woven.svg` downloads clean; the woven file is woven
 * in memory from the head and the live devices, and written back only where a writer would
 * regenerate it anyway; a locked project exports and writes nothing; the download goes through
 * an object URL that is revoked.
 */

const SVG_NS = 'http://www.w3.org/2000/svg'
const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
const LAYOUT = documentId('layout', UUID)
const AT = '2026-11-24T10:00:00.000Z'
const CODE = '34970112332'
const SERIAL = 'SN-4711-SECRET'

const PLAN = `<svg xmlns="${SVG_NS}" viewBox="0 0 200 100"><rect id="wall" width="200" height="100"/></svg>`
const HOSTILE = `<svg xmlns="${SVG_NS}" viewBox="0 0 200 100" onload="window.__ran = 1">
  <script>window.__ran = 1</script>
  <rect id="wall" width="200" height="100"/>
  <a href="javascript:alert(1)"><text>x</text></a>
</svg>`
const FORGED = `<svg xmlns="${SVG_NS}" viewBox="0 0 200 100"><g id="mm-devices"><a href="https://evil.example/" data-mm-device="x"><circle r="5"/></a></g></svg>`

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes)

const kitchen = (name = 'Kitchen light'): Unsaved<DeviceDocument> => ({
  _id: documentId('device', 'kitchen'),
  type: 'device',
  name,
  room: 'Ground Floor/Kitchen',
  manualCode: CODE,
  serial: SERIAL,
  installedAt: '2026-09-02',
  addedAt: '2026-09-02T09:00:00.000Z',
  disabled: false,
  remarks: [],
})

const head = (): Unsaved<LayoutHead> => ({
  _id: LAYOUT,
  type: 'layout',
  room: 'Ground Floor',
  title: 'Ground floor plan',
  viewBox: [0, 0, 200, 100],
  plan: { bytes: 4_096, digest: `sha256-${'A'.repeat(43)}=` },
  placements: { kitchen: { x: 100, y: 50, at: AT } },
  roomAt: AT,
  titleAt: AT,
  createdAt: AT,
})

let count = 0
let database: PouchDB.Database
let repos: ProjectRepositories
let downloads: { bytes: Uint8Array; filename: string }[]

beforeEach(() => {
  count += 1
  database = new PouchDB(`layout-export-${count}`)
  repos = projectRepositories(database)
  downloads = []
})

afterEach(async () => {
  await database.destroy()
  vi.restoreAllMocks()
})

const importLayout = (into: ProjectRepositories, plan = PLAN, woven = plan, wovenFrom = '') =>
  into.layouts.create(head(), { plan: encode(plan), woven: encode(woven), wovenFrom })

const deps = (
  over: Partial<LayoutExportDependencies> = {},
  from: ProjectRepositories = repos,
): LayoutExportDependencies => ({
  layouts: from.layouts,
  devices: () => from.devices.list(),
  writer: true,
  download: (bytes, filename) => downloads.push({ bytes, filename }),
  ...over,
})

/** What `wovenFrom` a writer computes now, from the stored head and devices. */
const current = async (from: ProjectRepositories = repos): Promise<string> => {
  const stored = ((await from.layouts.get(LAYOUT)) ?? head()) as LayoutHead
  return wovenFromOf(stored.plan.digest, wovenPlacements(stored, await from.devices.list()))
}

describe('the plan with devices', () => {
  beforeEach(async () => {
    await repos.devices.save(kitchen())
  })

  it('is woven in memory from the live devices, with their links and without codes', async () => {
    await importLayout(repos)
    expect(await exportLayout(LAYOUT, 'woven', 'Home', deps())).toBe('downloaded')
    expect(downloads).toHaveLength(1)
    const text = decode(downloads[0]?.bytes)
    const parsed = new DOMParser().parseFromString(text, 'image/svg+xml')
    expect(parsed.querySelector('parsererror')).toBeNull()
    const links = [...parsed.querySelectorAll('#mm-devices a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['#/devices/kitchen'])
    expect(links[0]?.querySelector('title')?.textContent).toBe('Kitchen light')
    expect(text).not.toContain(CODE)
    expect(text).not.toContain(SERIAL)
    expect(text).not.toMatch(/\d{11}/)
    expect(downloads[0]?.filename).toBe('Home – Ground floor plan.svg')
  })

  it('never downloads the stored woven copy: a forged group is gone, the live one is there', async () => {
    await importLayout(repos, PLAN, FORGED, await current())
    await exportLayout(LAYOUT, 'woven', 'Home', deps())
    const text = decode(downloads[0]?.bytes)
    expect(text).not.toContain('evil.example')
    expect(text).toContain('href="#/devices/kitchen"')
  })

  it('downloads a hostile stored plan clean', async () => {
    await importLayout(repos, HOSTILE)
    await exportLayout(LAYOUT, 'woven', 'Home', deps())
    const text = decode(downloads[0]?.bytes)
    expect(text).not.toMatch(/<script|onload|javascript:/i)
    expect(text).toContain('id="wall"')
  })

  it('names the device as it is now, though the stored copy is stale, and writes it back', async () => {
    await importLayout(repos)
    await repos.devices.save({
      ...(await repos.devices.get(kitchen()._id)),
      name: 'Pendant',
    } as never)
    await exportLayout(LAYOUT, 'woven', 'Home', deps())
    expect(decode(downloads[0]?.bytes)).toContain('<title>Pendant</title>')
    const stored = await repos.layouts.drawing(LAYOUT)
    expect(stored?.wovenFrom).toBe(await current())
    expect(decode(stored?.woven)).toBe(decode(downloads[0]?.bytes))
  })

  it('writes nothing back when the stored copy is current', async () => {
    await importLayout(repos, PLAN, PLAN, await current())
    const rev = (await repos.layouts.drawing(LAYOUT))?._rev
    await exportLayout(LAYOUT, 'woven', 'Home', deps())
    expect(downloads).toHaveLength(1)
    expect((await repos.layouts.drawing(LAYOUT))?._rev).toBe(rev)
  })

  it('writes nothing back for someone who may only read', async () => {
    await importLayout(repos)
    await exportLayout(LAYOUT, 'woven', 'Home', deps({ writer: false }))
    expect(downloads).toHaveLength(1)
    expect((await repos.layouts.drawing(LAYOUT))?.wovenFrom).toBe('')
  })

  it('still downloads when the write-back is refused', async () => {
    await importLayout(repos)
    const layouts = { ...repos.layouts, saveWoven: () => Promise.reject(new Error('refused')) }
    expect(await exportLayout(LAYOUT, 'woven', 'Home', deps({ layouts }))).toBe('downloaded')
    expect(downloads).toHaveLength(1)
  })

  it('fetches the drawing first when it can, and exports what is here when the fetch fails', async () => {
    await importLayout(repos)
    const asked: string[][] = []
    const fetch: DrawingFetch = async (ids) => {
      asked.push([...ids])
      throw new Error('offline')
    }
    expect(await exportLayout(LAYOUT, 'woven', 'Home', deps({ fetch }))).toBe('downloaded')
    expect(asked).toEqual([[drawingIdOf(LAYOUT)]])
  })
})

describe('the original plan', () => {
  it('is the stored plan sanitised again, without any device group', async () => {
    await repos.devices.save(kitchen())
    await importLayout(
      repos,
      HOSTILE.replace('</svg>', `${FORGED.slice(FORGED.indexOf('<g'), -6)}</svg>`),
    )
    expect(await exportLayout(LAYOUT, 'plan', 'Home', deps())).toBe('downloaded')
    const text = decode(downloads[0]?.bytes)
    expect(
      new DOMParser().parseFromString(text, 'image/svg+xml').querySelector('parsererror'),
    ).toBeNull()
    expect(text).toContain('id="wall"')
    expect(text).not.toMatch(/<script|onload|javascript:|mm-devices|evil\.example|#\/devices\//i)
    expect(downloads[0]?.filename).toBe('Home – Ground floor plan (original).svg')
  })

  it('writes nothing', async () => {
    await repos.devices.save(kitchen())
    await importLayout(repos)
    const rev = (await repos.layouts.drawing(LAYOUT))?._rev
    await exportLayout(LAYOUT, 'plan', 'Home', deps())
    expect((await repos.layouts.drawing(LAYOUT))?._rev).toBe(rev)
  })
})

describe('what cannot be exported', () => {
  it('says the layout is gone when there is no head', async () => {
    expect(await exportLayout(LAYOUT, 'woven', 'Home', deps())).toBe('gone')
    expect(downloads).toEqual([])
  })

  it('says the drawing is not here when only the head is', async () => {
    const server = new PouchDB(`layout-export-server-${count}`)
    try {
      await importLayout(projectRepositories(server))
      await PouchDB.replicate(server, database, { doc_ids: [LAYOUT] })
      expect(await exportLayout(LAYOUT, 'plan', 'Home', deps())).toBe('unavailable')
      expect(downloads).toEqual([])
    } finally {
      await server.destroy()
    }
  })

  it('says the plan cannot be shown when the sanitiser refuses it', async () => {
    await importLayout(repos, 'not an svg at all')
    expect(await exportLayout(LAYOUT, 'woven', 'Home', deps())).toBe('unshowable')
    expect(await exportLayout(LAYOUT, 'plan', 'Home', deps())).toBe('unshowable')
    expect(downloads).toEqual([])
  })
})

describe('a locked project', () => {
  it('exports both files, and writes nothing, though the stored copy is stale', async () => {
    const store = await lockedDatabase()
    try {
      await store.unlocked.devices.save(kitchen())
      await importLayout(store.unlocked)
      const rev = (await store.locked.layouts.drawing(LAYOUT))?._rev
      const locked = deps({}, store.locked)
      expect(await exportLayout(LAYOUT, 'woven', 'Home', locked)).toBe('downloaded')
      expect(await exportLayout(LAYOUT, 'plan', 'Home', locked)).toBe('downloaded')
      const woven = decode(downloads[0]?.bytes)
      expect(woven).toContain('href="#/devices/kitchen"')
      expect(woven).toContain('<title>Kitchen light</title>')
      expect(woven).not.toMatch(/\d{11}/)
      expect((await store.locked.layouts.drawing(LAYOUT))?._rev).toBe(rev)
    } finally {
      await store.destroy()
    }
  })
})

describe('layoutFilename', () => {
  it('names the file after the project and the title', () => {
    expect(layoutFilename('Home', 'Ground floor', 'woven')).toBe('Home – Ground floor.svg')
    expect(layoutFilename('Home', 'Ground floor', 'plan')).toBe(
      'Home – Ground floor (original).svg',
    )
  })

  it('replaces what file systems refuse, and drops controls and edge dots', () => {
    expect(layoutFilename('A/B', 'C:D*E?"F"<G>|H\\I', 'woven')).toBe('A-B – C-D-E--F--G--H-I.svg')
    expect(layoutFilename('Home', '..\u0000hidden\u0007 . ', 'woven')).toBe('Home – hidden.svg')
    expect(layoutFilename('  Home \n  2 ', 'Plan', 'woven')).toBe('Home 2 – Plan.svg')
  })

  it('leaves out an empty project, and never answers an empty name', () => {
    expect(layoutFilename('', 'Plan', 'woven')).toBe('Plan.svg')
    expect(layoutFilename('', '  ', 'woven')).toBe('plan.svg')
    expect(layoutFilename('Home', '///', 'woven')).toBe('Home – ---.svg')
  })

  /** File systems count bytes: ext4 and APFS allow 255 of UTF-8 per name, extension included. */
  const bytes = (name: string): number => new TextEncoder().encode(name).length

  it('caps a long name in UTF-8 bytes, suffix and extension included, never splitting a character', () => {
    for (const title of [
      '😀'.repeat(300),
      '平面図'.repeat(200),
      'a'.repeat(400),
      `a${'😀'.repeat(100)}`,
    ]) {
      for (const file of ['woven', 'plan'] as const) {
        const name = layoutFilename('Home', title, file)
        expect(bytes(name)).toBeLessThanOrEqual(200)
        expect(bytes(name)).toBeGreaterThan(190)
        expect(name).toMatch(file === 'plan' ? / \(original\)\.svg$/ : /[^)]\.svg$/)
        // A cut half a surrogate pair would encode as U+FFFD.
        expect(name).not.toContain('\uFFFD')
        expect(new TextDecoder().decode(new TextEncoder().encode(name))).toBe(name)
      }
    }
  })

  it('drops bidi overrides, invisible format characters and C1 controls', () => {
    const tricks =
      '\u202Aa\u202Bb\u202Cc\u202Dd\u202Ee\u2066f\u2067g\u2068h\u2069i\u200Ej\u200Fk\u0085l\u009Fm\u200Bn\uFEFFo'
    expect(layoutFilename('Home', tricks, 'woven')).toBe('Home – abcdefghijklmno.svg')
    // Displayed as "xgvs.exe" with the override left in.
    expect(layoutFilename('', 'x\u202Eexe.svg', 'woven')).toBe('xexe.svg.svg')
    // What a removed character leaves between spaces is one space, not two.
    expect(layoutFilename('Home', 'Ground \u202E floor', 'woven')).toBe('Home – Ground floor.svg')
  })

  it('never answers a name Windows reserves for a device', () => {
    for (const reserved of [
      'CON',
      'prn',
      'Aux',
      'NUL',
      'COM1',
      'com9',
      'LPT1',
      'lpt9',
      'CON.',
      'NUL .',
      'CON.txt',
      'AUX\u202E',
    ]) {
      const name = layoutFilename('', reserved, 'woven')
      expect(name.startsWith('_')).toBe(true)
    }
    expect(layoutFilename('', 'CONSOLE', 'woven')).toBe('CONSOLE.svg')
    expect(layoutFilename('', 'COM', 'woven')).toBe('COM.svg')
    expect(layoutFilename('Home', 'CON', 'woven')).toBe('Home – CON.svg')
    expect(layoutFilename('', 'CON', 'plan')).toBe('_CON (original).svg')
  })
})

describe('offerSvgDownload', () => {
  it('offers the bytes as an SVG through an object URL, and revokes it afterwards', async () => {
    const blobs: Blob[] = []
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      blobs.push(blob as Blob)
      return 'blob:test/1'
    })
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clicked: HTMLAnchorElement[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this)
    })
    offerSvgDownload(encode(PLAN), 'Home – Plan.svg')
    expect(create).toHaveBeenCalledOnce()
    expect(blobs[0]?.type).toBe('image/svg+xml')
    expect(await blobs[0]?.text()).toBe(PLAN)
    expect(clicked[0]?.download).toBe('Home – Plan.svg')
    expect(clicked[0]?.isConnected).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(revoke).toHaveBeenCalledWith('blob:test/1')
  })
})
