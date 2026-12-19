import { describe, expect, it } from 'vitest'
import type { DrawingFetch, StoredDrawing } from '../../../src/data/index.js'
import { ProjectLockedError } from '../../../src/data/index.js'
import {
  ARCHIVE_LIMITS,
  projectArchiveEntries,
  readProjectArchive,
} from '../../../src/domain/archive/project-archive.js'
import { readZip, writeZip, type ZipEntry, ZipError } from '../../../src/domain/archive/zip.js'
import type { DeviceDocument, LayoutHead, StoredDevice } from '../../../src/domain/index.js'
import { streamCodecs } from '../../../src/ui/archive/codec.js'
import {
  type ExportDependencies,
  exportFilename,
  exportProject,
  PlansNotExportableError,
  projectDocumentIn,
} from '../../../src/ui/archive/project-export.js'
import { lockedDatabase } from '../support/locked-database.js'

/**
 * Exporting one project's copy on this device, with every outward reach faked: the database
 * reads, the clock and the download. That the bytes really land in a file the import reads back
 * through real databases is `project-import.browser.test.ts`.
 */

/** A moment by its local wall clock, so the expected date holds in every time zone. */
const at = (hour: number, minute = 0): Date => new Date(2026, 9, 19, hour, minute)

describe('the file name', () => {
  it('is the project name, then the local date', () => {
    expect(exportFilename('Hillside', at(12))).toBe('Hillside 2026-10-19.zip')
  })

  it('takes the local date, not the UTC one, late and early in the day', () => {
    // `toISOString` alone would give the UTC date, a day off for anyone far from Greenwich.
    expect(exportFilename('Hillside', at(23, 59))).toBe('Hillside 2026-10-19.zip')
    expect(exportFilename('Hillside', at(0, 1))).toBe('Hillside 2026-10-19.zip')
  })

  it('replaces each character a file system refuses, keeping the name readable', () => {
    expect(exportFilename('A/B\\C:D*E?F"G<H>I|J', at(12))).toBe(
      'A-B-C-D-E-F-G-H-I-J 2026-10-19.zip',
    )
  })

  it('collapses runs of white space and trims the ends', () => {
    expect(exportFilename('  Musterstraße \t 12  ', at(12))).toBe('Musterstraße 12 2026-10-19.zip')
  })

  it.each(['', '   '])('falls back to "project" when nothing is left (%j)', (name) => {
    expect(exportFilename(name, at(12))).toBe('project 2026-10-19.zip')
  })
})

const device = (uuid: string, extra: Partial<DeviceDocument> = {}): DeviceDocument => ({
  _id: `device:${uuid}`,
  _rev: '3-abc',
  updatedAt: '2026-10-01T08:00:00.000Z',
  type: 'device',
  name: `Lamp ${uuid}`,
  room: 'Ground Floor/Kitchen',
  manualCode: '34970112332',
  installedAt: '2026-08-19',
  addedAt: '2026-08-19T08:00:00.000Z',
  disabled: false,
  remarks: [],
  ...extra,
})

const LAMP = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
const PLUG = '6ba7b811-9dad-11d1-80b4-00c04fd430c8'

/** A project with no plans. */
const noLayouts: ReturnType<ExportDependencies['layouts']> = {
  list: async () => ({ heads: [], unreadable: [] }),
  drawing: async () => undefined,
  fetchDrawings: async () => [],
}

/** Fake dependencies that record what was asked and what was offered for download. */
function fakes(
  stored: { name: string; client?: string } | undefined,
  devices: readonly StoredDevice[] = [device(LAMP), device(PLUG, { room: 'Hall' })],
) {
  const asked: string[] = []
  const downloads: { bytes: Uint8Array; filename: string }[] = []
  const deps: ExportDependencies = {
    devices: async (dbName) => {
      asked.push(`devices ${dbName}`)
      return devices
    },
    projectDocument: async (dbName) => {
      asked.push(`project ${dbName}`)
      return stored
    },
    layouts: () => noLayouts,
    fetch: () => async () => undefined,
    now: () => at(14, 30),
    download: (bytes, filename) => downloads.push({ bytes, filename }),
  }
  return { deps, asked, downloads }
}

/** The one download's files, read back as the import reads them. */
async function offered(downloads: readonly { bytes: Uint8Array }[]): Promise<readonly ZipEntry[]> {
  expect(downloads).toHaveLength(1)
  return readZip((downloads[0] as { bytes: Uint8Array }).bytes, streamCodecs, ARCHIVE_LIMITS)
}

const row = { dbName: 'project_p1', name: 'Shown name', client: 'Shown client' }

describe('exporting a project', () => {
  it('reads the database the row names', async () => {
    const { deps, asked } = fakes({ name: 'Hillside' })

    await exportProject(row, deps)

    expect(asked.sort()).toEqual(['devices project_p1', 'project project_p1'])
  })

  it('takes the name and client from the project document', async () => {
    // The document is what travels with the data; the row is only what the page shows.
    const { deps, downloads } = fakes({ name: 'Hillside', client: 'Acme' })

    await exportProject(row, deps)

    expect(downloads[0]?.filename).toBe('Hillside 2026-10-19.zip')
    const { project } = readProjectArchive(await offered(downloads))
    expect(project).toEqual({ name: 'Hillside', client: 'Acme' })
  })

  it('records no client when the project document has none', async () => {
    const { deps, downloads } = fakes({ name: 'Hillside' })

    await exportProject(row, deps)

    expect(readProjectArchive(await offered(downloads)).project).toEqual({ name: 'Hillside' })
  })

  it('falls back to the row when the database has no project document', async () => {
    // The first-run catalogue may have none.
    const { deps, downloads } = fakes(undefined)

    await exportProject(row, deps)

    expect(downloads[0]?.filename).toBe('Shown name 2026-10-19.zip')
    expect(readProjectArchive(await offered(downloads)).project).toEqual({
      name: 'Shown name',
      client: 'Shown client',
    })
  })

  it('falls back to a row with no client without inventing one', async () => {
    const { deps, downloads } = fakes(undefined)

    await exportProject({ dbName: 'project_local_a', name: 'Alpha' }, deps)

    expect(readProjectArchive(await offered(downloads)).project).toEqual({ name: 'Alpha' })
  })

  it('offers a zip the import reads back to the same devices', async () => {
    const { deps, downloads } = fakes({ name: 'Hillside' })

    await exportProject(row, deps)

    const { devices, refiled } = readProjectArchive(await offered(downloads))
    expect(refiled).toBe(0)
    expect(devices.map((each) => [each._id, each.name, each.room]).sort()).toEqual([
      [`device:${LAMP}`, `Lamp ${LAMP}`, 'Ground Floor/Kitchen'],
      [`device:${PLUG}`, `Lamp ${PLUG}`, 'Hall'],
    ])
    // Replication state and the repository's stamp stay behind.
    for (const each of devices) {
      expect(each).not.toHaveProperty('_rev')
      expect(each).not.toHaveProperty('updatedAt')
    }
  })

  it('offers a zip with a draft that the import reads back as the same draft (#358)', async () => {
    // L46: a backup the importer refuses is a silent failure, so a draft must round-trip.
    const draft: StoredDevice = {
      _id: 'device:half-done',
      _rev: '1-a',
      updatedAt: '2026-11-24T08:00:00.000Z',
      type: 'device',
      status: 'draft',
      name: 'Fan',
      manualCode: '34970112332',
      addedAt: '2026-11-24T08:00:00.000Z',
      disabled: false,
      remarks: [],
    }
    const { deps, downloads } = fakes({ name: 'Hillside' }, [device(LAMP), draft])

    await exportProject(row, deps)

    const { devices } = readProjectArchive(await offered(downloads))
    expect(devices.find((each) => each._id === 'device:half-done')).toMatchObject({
      status: 'draft',
      name: 'Fan',
      manualCode: '34970112332',
    })
    expect(devices.find((each) => each._id === `device:${LAMP}`)).not.toHaveProperty('status')
  })

  it('stamps the manifest with the moment of the export', async () => {
    const { deps, downloads } = fakes({ name: 'Hillside' })

    await exportProject(row, deps)

    const manifest = (await offered(downloads)).find((entry) => entry.name === 'manifest.json')
    const parsed = JSON.parse(new TextDecoder().decode(manifest?.data)) as {
      exportedAt: string
      devices: number
    }
    expect(parsed.exportedAt).toBe(at(14, 30).toISOString())
    expect(parsed.devices).toBe(2)
  })

  it('exports a project with no devices', async () => {
    const { deps, downloads } = fakes({ name: 'Empty' }, [])

    await exportProject(row, deps)

    expect(readProjectArchive(await offered(downloads)).devices).toEqual([])
  })

  it('offers nothing when the devices cannot be read', async () => {
    const { deps, downloads } = fakes({ name: 'Hillside' })
    const failing: ExportDependencies = {
      ...deps,
      devices: async () => Promise.reject(new Error('indexed_db_went_bad')),
    }

    await expect(exportProject(row, failing)).rejects.toThrow('indexed_db_went_bad')
    expect(downloads).toEqual([])
  })
})

describe('an export with a password (#307)', () => {
  const PASSWORD = 'eleven words of nothing'

  it('seals the archive: nothing in the file reads without the password', async () => {
    const { deps, downloads } = fakes({ name: 'Hillside', client: 'Acme' })

    await exportProject(row, deps, PASSWORD)

    const bytes = (downloads[0] as { bytes: Uint8Array }).bytes
    // The raw file, as anyone holding it sees it: no setup code, no project name.
    const raw = new TextDecoder('latin1').decode(bytes)
    expect(raw).not.toContain('34970112332')
    expect(raw).not.toContain('Hillside')
    const failure = await readZip(bytes, streamCodecs, ARCHIVE_LIMITS).catch((e: unknown) => e)
    expect((failure as ZipError).problem).toBe('needsPassword')
  })

  it('opens with the password into the same project', async () => {
    const { deps, downloads } = fakes({ name: 'Hillside', client: 'Acme' })

    await exportProject(row, deps, PASSWORD)

    const bytes = (downloads[0] as { bytes: Uint8Array }).bytes
    const imported = readProjectArchive(
      await readZip(bytes, streamCodecs, ARCHIVE_LIMITS, PASSWORD),
    )
    expect(imported.project).toEqual({ name: 'Hillside', client: 'Acme' })
    expect(imported.devices.map((d) => d._id).sort()).toEqual([`device:${LAMP}`, `device:${PLUG}`])
    expect(downloads[0]?.filename).toBe('Hillside 2026-10-19.zip')
  })

  it('without a password, offers exactly the plain archive it always did', async () => {
    const { deps, downloads } = fakes({ name: 'Hillside' })

    await exportProject(row, deps)

    const expected = await writeZip(
      projectArchiveEntries(
        { name: 'Hillside' },
        [device(LAMP), device(PLUG, { room: 'Hall' })],
        at(14, 30).toISOString(),
      ),
      streamCodecs,
      at(14, 30),
    )
    expect(downloads[0]?.bytes).toEqual(expected)
  })

  it('refuses an empty password rather than falling back to a plain archive', async () => {
    // Fails closed: a caller that passes '' asked for protection it cannot have. Only an absent
    // password means "plain".
    const { deps, downloads } = fakes({ name: 'Hillside' })

    const failure = await exportProject(row, deps, '').catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(RangeError)
    expect(downloads).toEqual([])
  })

  it('writes a plain archive when the password is absent', async () => {
    const { deps, downloads } = fakes({ name: 'Hillside' })

    await exportProject(row, deps, undefined)

    expect(readProjectArchive(await offered(downloads)).project).toEqual({ name: 'Hillside' })
  })

  it('still refuses a locked project: a password adds no codes to a locked read', async () => {
    const encrypted = await lockedDatabase()
    try {
      const { _rev: _r, updatedAt: _u, ...fresh } = device(LAMP)
      await encrypted.unlocked.devices.save(fresh)
      const { deps, downloads } = fakes({ name: 'Hillside' })
      const locked: ExportDependencies = { ...deps, devices: () => encrypted.locked.devices.list() }

      const failure = await exportProject(row, locked, PASSWORD).catch((e: unknown) => e)

      expect(failure).toBeInstanceOf(ProjectLockedError)
      expect(downloads).toEqual([])
    } finally {
      await encrypted.destroy()
    }
  })
})

describe('a project locked on this device', () => {
  // Spec, "Locked projects": the archive format is plaintext, and a locked read carries no
  // codes at all — an archive of it would be a backup with every commissioning secret missing,
  // which its own import refuses. So the export is refused before anything is built.
  it('exportRefusesLocked', async () => {
    const encrypted = await lockedDatabase()
    try {
      const { _rev: _r, updatedAt: _u, ...fresh } = device(LAMP)
      await encrypted.unlocked.devices.save(fresh)
      const { deps, downloads } = fakes({ name: 'Hillside' })
      const locked: ExportDependencies = { ...deps, devices: () => encrypted.locked.devices.list() }

      const failure = await exportProject(row, locked).catch((error: unknown) => error)

      expect(failure).toBeInstanceOf(ProjectLockedError)
      expect(downloads).toEqual([])
    } finally {
      await encrypted.destroy()
    }
  })
})

describe('a project with no name yet', () => {
  // The first-run project has none until it is named. The import refuses a nameless archive,
  // so the export must still write one, or the backup could not be restored.
  it('takes the row’s name when the project document’s is blank', async () => {
    const { deps, downloads } = fakes({ name: '  ' })

    await exportProject(row, deps)

    expect(readProjectArchive(await offered(downloads)).project.name).toBe('Shown name')
  })

  it('is exported as an unnamed project when nothing names it, and imports back', async () => {
    const { deps, downloads } = fakes({ name: '' })

    await exportProject({ dbName: 'project_local_a', name: '' }, deps)

    expect(downloads[0]?.filename).toBe('Unnamed project 2026-10-19.zip')
    expect(readProjectArchive(await offered(downloads)).project.name).toBe('Unnamed project')
  })
})

describe('an export the import could not read back', () => {
  it('is refused, and nothing is offered, past the number of files an import reads', async () => {
    const many = Array.from({ length: ARCHIVE_LIMITS.maxEntries - 1 }, (_, n) => device(`d${n}`))
    const { deps, downloads } = fakes({ name: 'Hillside' }, many)

    const failure = await exportProject(row, deps).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ZipError)
    expect((failure as ZipError).problem).toBe('tooLarge')
    expect(downloads).toEqual([])
  })

  it('is refused past the inflated size an import reads', async () => {
    // Remarks are free text, so a few large devices reach the limit without many files.
    const remark = (n: number) => ({
      id: `r${n}`,
      text: 'x'.repeat(1024 * 1024),
      authorSub: 'sub-a',
      authorName: 'A',
      createdAt: '2026-10-01T08:00:00.000Z',
    })
    const heavy = Array.from({ length: 51 }, (_, n) => device(`h${n}`, { remarks: [remark(n)] }))
    const { deps, downloads } = fakes({ name: 'Hillside' }, heavy)

    const failure = await exportProject(row, deps).catch((error: unknown) => error)

    expect((failure as ZipError).problem).toBe('tooLarge')
    expect(downloads).toEqual([])
  })

  // Three times the default budget, for a reason worth naming: this writes a zip of 10,000
  // device files and reads every one back — pure CPU, ~2.4 s on a development laptop — and CI's
  // single-core runner executes it while other test files' iframes run in parallel on the same
  // core. At the default 15 s it sat close enough to the edge to time out under load (first
  // seen when #302 added WebCrypto work to the neighbouring suites); the assertion is
  // unchanged.
  it('is offered at exactly the number of files an import reads', { timeout: 45_000 }, async () => {
    const most = Array.from({ length: ARCHIVE_LIMITS.maxEntries - 2 }, (_, n) => device(`d${n}`))
    const { deps, downloads } = fakes({ name: 'Hillside' }, most)

    await exportProject(row, deps)

    expect(readProjectArchive(await offered(downloads)).devices).toHaveLength(most.length)
  })
})

describe('reading the project document', () => {
  const failing = (error: unknown) => ({ get: async () => Promise.reject(error) })

  it('is none when the database has no project document', async () => {
    expect(await projectDocumentIn(failing({ status: 404, name: 'not_found' }))).toBeUndefined()
  })

  it('fails, rather than exporting under the page’s name, when the read fails', async () => {
    const broken = { status: 500, name: 'unknown_error' }
    await expect(projectDocumentIn(failing(broken))).rejects.toBe(broken)
  })

  it('is the document when it is one', async () => {
    const stored = { _id: 'project', type: 'project', name: 'Hillside' }
    expect(await projectDocumentIn({ get: async () => stored })).toMatchObject({
      name: 'Hillside',
    })
  })
})

describe('plans in the archive (#463)', () => {
  const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
  const ID = `layout:${UUID}`
  const svg = (body = '<rect x="1" y="1" width="10" height="10"/>') =>
    new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50">${body}</svg>`,
    )
  const head: LayoutHead = {
    _id: ID,
    _rev: '1-a',
    type: 'layout',
    room: 'Ground Floor',
    title: 'Ground floor plan',
    viewBox: [0, 0, 100, 50],
    plan: { bytes: 1, digest: `sha256-${'A'.repeat(43)}=` },
    placements: { [LAMP]: { x: 20, y: 10, at: '2026-11-24T10:00:00.000Z' } },
    roomAt: '2026-11-24T09:58:00.000Z',
    titleAt: '2026-11-24T09:58:00.000Z',
    createdAt: '2026-11-24T09:58:00.000Z',
    updatedAt: '2026-11-24T10:05:00.000Z',
  }
  const drawingOf = (plan: Uint8Array): StoredDrawing => ({
    _id: `drawing:${UUID}`,
    _rev: '1-b',
    updatedAt: '2026-11-24T10:05:00.000Z',
    type: 'layoutDrawing',
    layoutId: ID,
    wovenFrom: 'sha256-x',
    plan,
    woven: new TextEncoder().encode('<svg>forged</svg>'),
  })

  /** One layout, its drawing here or arriving with the first fetch, or never. */
  function withLayout(
    options: {
      plan?: Uint8Array
      here?: boolean
      arrives?: boolean
      unreadable?: boolean
      fetchFails?: boolean
    } = {},
  ) {
    const { plan = svg(), arrives = false, unreadable = false, fetchFails = false } = options
    let here = options.here ?? true
    const fetched: string[] = []
    const base = fakes({ name: 'Hillside' })
    const fetch: DrawingFetch = async (ids) => {
      fetched.push(...ids)
      if (fetchFails) throw new Error('offline')
      if (arrives) here = true
    }
    const deps: ExportDependencies = {
      ...base.deps,
      layouts: () => ({
        list: async () => ({
          heads: unreadable ? [] : [head],
          unreadable: unreadable ? [{ _id: ID, _rev: '1-a' }] : [],
        }),
        drawing: async () => (here ? drawingOf(plan) : undefined),
        fetchDrawings: async (f) => {
          if (here) return []
          await f([`drawing:${UUID}`])
          return here ? [] : [ID]
        },
      }),
      fetch: () => fetch,
    }
    return { deps, downloads: base.downloads, fetched }
  }

  /** What `exportProject` refused with, as the reason a `PlansNotExportableError` gives. */
  const refusal = async (deps: ExportDependencies) => {
    const failure = await exportProject(row, deps).catch((error: unknown) => error)
    return failure instanceof PlansNotExportableError ? failure.reason : failure
  }

  it('writes each head and its plan, sanitised again, and never the woven copy', async () => {
    const { deps, downloads } = withLayout({
      plan: svg('<rect width="5" height="5" onclick="alert(1)"/>'),
    })

    await exportProject(row, deps)

    const entries = await offered(downloads)
    const names = entries.map((e) => e.name)
    expect(names).toContain(`layouts/${UUID}.json`)
    expect(names).toContain(`layouts/${UUID}/plan.svg`)
    expect(names.some((name) => name.includes('woven'))).toBe(false)
    const plan = new TextDecoder().decode(entries.find((e) => e.name.endsWith('plan.svg'))?.data)
    expect(plan).toContain('<rect')
    expect(plan).not.toContain('onclick')
    const imported = readProjectArchive(entries)
    expect(imported.layouts[0]?.head).toMatchObject({
      title: 'Ground floor plan',
      // The head describes the plan in the file, not the stored summary.
      plan: { bytes: imported.layouts[0]?.plan.length },
    })
  })

  it('fetches a plan that is not on this device yet, then exports it', async () => {
    const { deps, downloads, fetched } = withLayout({ here: false, arrives: true })

    await exportProject(row, deps)

    expect(fetched).toEqual([`drawing:${UUID}`])
    expect(readProjectArchive(await offered(downloads)).layouts).toHaveLength(1)
  })

  it('refuses, offering nothing, when a plan cannot be fetched', async () => {
    for (const options of [{ here: false }, { here: false, fetchFails: true }]) {
      const { deps, downloads } = withLayout(options)

      expect(await refusal(deps)).toBe('notDownloaded')
      expect(downloads).toEqual([])
    }
  })

  it('refuses a plan that cannot be shown, rather than leave it out', async () => {
    const { deps, downloads } = withLayout({ unreadable: true })

    expect(await refusal(deps)).toBe('unusable')
    expect(downloads).toEqual([])
  })

  it('refuses a stored plan the plan import checks refuse (lesson L46)', async () => {
    const doctype = new TextEncoder().encode(
      '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>',
    )
    const { deps, downloads } = withLayout({ plan: doctype })

    expect(await refusal(deps)).toBe('unusable')
    expect(downloads).toEqual([])
  })

  it('blames the plans when the archive is too large only with them', async () => {
    const { deps, downloads } = withLayout({
      plan: svg(`<g>${'<rect width="1" height="1"/>'.repeat(2000)}</g>`),
    })
    // Room for the devices and the project, not for the plan as well.
    const limits = { ...ARCHIVE_LIMITS, maxInflatedBytes: 20_000 }

    const failure = await exportProject(row, { ...deps, limits }).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(PlansNotExportableError)
    expect((failure as PlansNotExportableError).reason).toBe('tooLarge')
    expect((failure as PlansNotExportableError).limitBytes).toBe(limits.maxBytes)
    expect(downloads).toEqual([])
  })

  it('says only "too large" when the devices alone are, plans or not', async () => {
    const { deps, downloads } = withLayout()
    const limits = { ...ARCHIVE_LIMITS, maxInflatedBytes: 500 }

    const failure = await exportProject(row, { ...deps, limits }).catch((e: unknown) => e)

    expect((failure as ZipError).problem).toBe('tooLarge')
    expect(downloads).toEqual([])
  })

  it('refuses more plans than an import reads, before reading any (lesson L46)', async () => {
    const base = withLayout()
    let drawingsRead = 0
    const heads = Array.from({ length: 51 }, (_, i) => ({ ...head, _id: `layout:p${i}` }))
    const deps: ExportDependencies = {
      ...base.deps,
      layouts: () => ({
        list: async () => ({ heads, unreadable: [] }),
        drawing: async () => {
          drawingsRead += 1
          return undefined
        },
        fetchDrawings: async () => [],
      }),
    }

    const failure = await exportProject(row, deps).catch((error: unknown) => error)

    expect((failure as ZipError).problem).toBe('tooLarge')
    expect(drawingsRead).toBe(0)
    expect(base.downloads).toEqual([])
  })

  it('still refuses a locked project before reading any plan', async () => {
    const encrypted = await lockedDatabase()
    try {
      const { _rev: _r, updatedAt: _u, ...fresh } = device(LAMP)
      await encrypted.unlocked.devices.save(fresh)
      const { deps, downloads, fetched } = withLayout({ here: false, arrives: true })
      const locked: ExportDependencies = { ...deps, devices: () => encrypted.locked.devices.list() }

      expect(await exportProject(row, locked).catch((e: unknown) => e)).toBeInstanceOf(
        ProjectLockedError,
      )
      expect(fetched).toEqual([])
      expect(downloads).toEqual([])
    } finally {
      await encrypted.destroy()
    }
  })
})
