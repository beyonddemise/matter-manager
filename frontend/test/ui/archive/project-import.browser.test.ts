import PouchDB from 'pouchdb-browser'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ARCHIVE_LIMITS,
  ArchiveError,
  projectArchiveEntries,
} from '../../../src/domain/archive/project-archive.js'
import { readZip, writeZip, ZipError } from '../../../src/domain/archive/zip.js'
import { PROJECT_DOCUMENT_ID } from '../../../src/domain/documents/project.js'
import { type DeviceDocument, type LayoutHead, planNewLayout } from '../../../src/domain/index.js'
import { streamCodecs } from '../../../src/ui/archive/codec.js'
import { exportProject } from '../../../src/ui/archive/project-export.js'
import { importProjectFile } from '../../../src/ui/archive/project-import.js'
import {
  localProfileCache,
  openProject,
  rawDatabase,
  removeLocalDatabases,
} from '../../../src/ui/db/project-database.js'
import { preparePlan } from '../../../src/ui/layouts/import.js'
import { PLAN_MAX_BYTES } from '../../../src/ui/layouts/sanitise.js'
import {
  createLocalProject,
  importLocalProject,
  localProjectDefaults,
} from '../../../src/ui/local-projects.js'

/**
 * Importing a project export: always a new local-only project, written in the order
 * `createLocalProject` uses - database and devices first, the index entry last - so a failure
 * part-way leaves nothing listed and nothing behind.
 */

const MANUAL = '34970112332'

const device = (uuid: string, extra: Partial<DeviceDocument> = {}): DeviceDocument => ({
  _id: `device:${uuid}`,
  _rev: '1-a',
  updatedAt: '2026-10-01T08:00:00.000Z',
  type: 'device',
  name: `Lamp ${uuid}`,
  room: 'Ground Floor/Kitchen',
  manualCode: MANUAL,
  installedAt: '2026-08-19',
  addedAt: '2026-08-19T08:00:00.000Z',
  disabled: false,
  remarks: [],
  ...extra,
})

const zipOf = (name: string, devices: readonly DeviceDocument[], client?: string) =>
  writeZip(
    projectArchiveEntries(
      { name, ...(client === undefined ? {} : { client }) },
      devices,
      '2026-10-19T15:00:00.000Z',
    ),
    streamCodecs,
    new Date('2026-10-19T15:00:00Z'),
  )

/** Imports bytes the way the picker hands them over: as a file. */
const importBytes = (
  bytes: Uint8Array,
  deps?: Parameters<typeof importProjectFile>[1],
  password?: string,
) => importProjectFile(new Blob([bytes as BlobPart]), deps, password)

/** How many documents a database holds, opened fresh so no memoised handle answers. */
async function documentCount(name: string): Promise<number> {
  const database = new PouchDB(name)
  try {
    return (await database.info()).doc_count
  } finally {
    await database.close()
  }
}

afterEach(async () => {
  await removeLocalDatabases({ includeLocalCatalogue: true }).catch(() => undefined)
})

describe('importing a project export', () => {
  it('creates a new local project holding the devices, and lists it', async () => {
    const result = await importBytes(
      await zipOf('Hillside', [device('a'), device('b')], 'Ms Example'),
    )

    expect(result.devices).toBe(2)
    expect(result.refiled).toBe(0)
    expect(result.entry.dbName).toMatch(/^project_local_/)
    expect(result.entry.name).toBe('Hillside')
    expect(await rawDatabase(result.entry.dbName).get(PROJECT_DOCUMENT_ID)).toMatchObject({
      name: 'Hillside',
      client: 'Ms Example',
    })
    const devices = await openProject(result.entry.dbName).devices.list()
    expect(devices.map((d) => d.name).sort()).toEqual(['Lamp a', 'Lamp b'])
    expect(await localProfileCache().readLocalProjects()).toEqual([result.entry])
  })

  it('stamps the devices as written now, not with the stamp in the file', async () => {
    const result = await importBytes(await zipOf('Hillside', [device('a')]))

    const [stored] = await openProject(result.entry.dbName).devices.list()
    expect(stored?.updatedAt).not.toBe('2026-10-01T08:00:00.000Z')
  })

  it('gives a name that is taken a suffix, so two projects are not called the same', async () => {
    await createLocalProject({ name: 'Hillside' })

    const first = await importBytes(await zipOf('Hillside', [device('a')]))
    const second = await importBytes(await zipOf('Hillside', [device('a')]))

    expect(first.entry.name).toBe('Hillside (imported)')
    expect(second.entry.name).toBe('Hillside (imported 2)')
  })

  it('reports how many devices were filed under Imported', async () => {
    const result = await importBytes(await zipOf('Hillside', [device('a', { room: '' })]))

    expect(result.refiled).toBe(1)
  })

  it('reads back what an export wrote, plans included (#463)', async () => {
    const source = await createLocalProject({ name: 'Round trip', client: 'Acme' })
    // Without `_rev`: in a new database it is a first write, and a `_rev` would make it an
    // update of a document that is not there.
    const { _rev: _r, updatedAt: _u, ...fresh } = device('a', { spot: 'ceiling' })
    await openProject(source.dbName).devices.save(fresh)
    const choice = await preparePlan(
      new Blob([
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect width="9" height="9"/></svg>',
      ]),
    )
    if (!choice.ok) throw new Error('The fixture plan does not import.')
    const planned = planNewLayout(
      {
        uuid: 'p1',
        room: 'Ground Floor/Kitchen',
        title: 'Kitchen plan',
        now: '2026-11-24T09:58:00.000Z',
        viewBox: choice.plan.viewBox,
        bytes: choice.plan.bytes.length,
        digest: choice.plan.digest,
      },
      [],
    )
    if (!planned.ok) throw new Error('The fixture head does not plan.')
    await openProject(source.dbName).layouts.create(
      { ...planned.head, placements: { a: { x: 5, y: 5, at: '2026-11-24T10:00:00.000Z' } } },
      { plan: choice.plan.bytes, woven: choice.plan.bytes, wovenFrom: 'sha256-stale' },
    )
    let bytes: Uint8Array = new Uint8Array()

    await exportProject(
      { dbName: source.dbName, name: 'Round trip' },
      {
        devices: (dbName) => openProject(dbName).devices.list(),
        projectDocument: async () => ({ name: 'Round trip', client: 'Acme' }),
        layouts: (dbName) => openProject(dbName).layouts,
        fetch: () => async () => undefined,
        now: () => new Date('2026-10-19T15:00:00Z'),
        download: (written) => {
          bytes = written
        },
      },
    )
    const result = await importBytes(bytes)

    expect(result.entry.name).toBe('Round trip (imported)')
    const copy = openProject(result.entry.dbName)
    const [copied] = await copy.devices.list()
    expect(copied).toMatchObject({ _id: 'device:a', name: 'Lamp a', spot: 'ceiling' })
    expect(await copy.layouts.get('layout:p1')).toMatchObject({
      title: 'Kitchen plan',
      placements: { a: { x: 5, y: 5 } },
    })
    const drawing = await copy.layouts.drawing('layout:p1')
    expect(drawing?.plan).toEqual(choice.plan.bytes)
    expect(new TextDecoder().decode(drawing?.woven)).toContain('data-mm-device="a"')
  })
})

describe('an encrypted project, out and back in', () => {
  // Review focus 3 of the encryption plan: the archive is plaintext by format, so an unlocked
  // export must carry the codes in the clear, and the import must encrypt them again under the
  // new project's own key — never copy ciphertext across, never store plaintext.
  it('exportImportRoundTripsPlaintext', async () => {
    const PAYLOAD = 'MT:Y.K9042C00KA0648G00'
    const LONG = '749701123365521327687'
    const source = await createLocalProject({ name: 'Encrypted' })
    const {
      _rev: _r,
      updatedAt: _u,
      ...fresh
    } = device('a', { payload: PAYLOAD, manualCode: LONG })
    await openProject(source.dbName).devices.save(fresh)
    // The premise: the source really is encrypted, or the round trip proves nothing.
    const sourceRaw = (await rawDatabase(source.dbName).get('device:a')) as Record<string, unknown>
    expect(sourceRaw.payload).toMatch(/^enc:v1:/)
    let bytes: Uint8Array = new Uint8Array()

    await exportProject(
      { dbName: source.dbName, name: 'Encrypted' },
      {
        devices: (dbName) => openProject(dbName).devices.list(),
        projectDocument: async () => ({ name: 'Encrypted' }),
        layouts: (dbName) => openProject(dbName).layouts,
        fetch: () => async () => undefined,
        now: () => new Date('2026-10-19T15:00:00Z'),
        download: (written) => {
          bytes = written
        },
      },
    )

    // Every file in the archive, as text: the codes are there in the clear, and no ciphertext.
    const files = await readZip(bytes, streamCodecs, ARCHIVE_LIMITS)
    const text = files.map((file) => new TextDecoder().decode(file.data)).join('\n')
    expect(text).toContain(PAYLOAD)
    expect(text).toContain(LONG)
    expect(text).not.toContain('enc:')

    const result = await importBytes(bytes)

    const stored = (await rawDatabase(result.entry.dbName).get('device:a')) as Record<
      string,
      unknown
    >
    expect(stored.payload).toMatch(/^enc:v1:/)
    expect(stored.manualCode).toMatch(/^enc:v1:/)
    // Encrypted afresh under the new project's key, not the source's ciphertext carried over.
    expect(stored.payload).not.toBe(sourceRaw.payload)
    const read = await openProject(result.entry.dbName).devices.get('device:a')
    expect(read?.payload).toBe(PAYLOAD)
    expect(read?.manualCode).toBe(LONG)
  })
})

describe('an export sealed with a password (#307)', () => {
  const PASSWORD = 'eleven words of nothing'
  const sealed = () =>
    writeZip(
      projectArchiveEntries({ name: 'Hillside' }, [device('a')], '2026-10-19T15:00:00.000Z'),
      streamCodecs,
      new Date('2026-10-19T15:00:00Z'),
      { password: PASSWORD },
    )

  it('imports with its password', async () => {
    const result = await importBytes(await sealed(), undefined, PASSWORD)

    expect(result.devices).toBe(1)
    const [copied] = await openProject(result.entry.dbName).devices.list()
    expect(copied).toMatchObject({ _id: 'device:a', manualCode: MANUAL })
  })

  it.each([
    ['no password', undefined, 'needsPassword'],
    ['the wrong password', `${PASSWORD}.`, 'wrongPassword'],
  ])('refuses it with %s, and creates nothing', async (_case, password, problem) => {
    const failure = await importBytes(await sealed(), undefined, password).catch(
      (error: unknown) => error,
    )

    expect((failure as ZipError).problem).toBe(problem)
    expect(await localProfileCache().readLocalProjects()).toEqual([])
  })

  it('imports a plain export whether or not a password was typed', async () => {
    const result = await importBytes(await zipOf('Hillside', [device('a')]), undefined, 'unused')

    expect(result.devices).toBe(1)
  })
})

describe('refusing, and leaving nothing behind', () => {
  it('takes up to 24 MiB compressed, inflated within 50 MiB (#463: plans need the room)', () => {
    expect(ARCHIVE_LIMITS.maxBytes).toBe(24 * 1024 * 1024)
    expect(ARCHIVE_LIMITS.maxInflatedBytes).toBe(50 * 1024 * 1024)
  })

  it('imports an archive between 5 and 24 MiB compressed', { timeout: 45_000 }, async () => {
    // Random bytes do not compress, so a 6 MiB note makes a zip past the old 5 MB limit. The
    // reader ignores a file outside devices/ and layouts/, so the project itself is unchanged.
    const noise = new Uint8Array(6 * 1024 * 1024)
    for (let at = 0; at < noise.length; at += 65_536) {
      crypto.getRandomValues(noise.subarray(at, at + 65_536))
    }
    const zipped = await writeZip(
      [
        ...projectArchiveEntries({ name: 'Hillside' }, [device('a')], '2026-10-19T15:00:00.000Z'),
        { name: 'notes/noise.bin', data: noise },
      ],
      streamCodecs,
      new Date('2026-10-19T15:00:00Z'),
    )
    expect(zipped.length).toBeGreaterThan(5 * 1024 * 1024)

    const result = await importBytes(zipped)

    expect(result.devices).toBe(1)
  })

  it('refuses a file past the size limit without reading it', async () => {
    // A picked file can be any size; reading a large one whole just to refuse it would hold all
    // of it in memory first.
    let read = false
    const huge = {
      size: ARCHIVE_LIMITS.maxBytes + 1,
      arrayBuffer: async () => {
        read = true
        return new ArrayBuffer(0)
      },
    } as unknown as Blob

    const failure = await importProjectFile(huge).catch((error: unknown) => error)

    expect((failure as ZipError).problem).toBe('tooLarge')
    expect(read).toBe(false)
  })

  it('refuses a file that is not a zip, and creates nothing', async () => {
    const failure = await importBytes(new TextEncoder().encode('hello')).catch(
      (error: unknown) => error,
    )

    expect(failure).toBeInstanceOf(ZipError)
    expect(await localProfileCache().readLocalProjects()).toEqual([])
  })

  it('refuses an archive with a bad device before creating anything', async () => {
    const failure = await importBytes(
      await zipOf('Hillside', [device('a'), device('b', { name: '' })]),
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ArchiveError)
    expect(await localProfileCache().readLocalProjects()).toEqual([])
  })

  it('destroys the half-written database when a write fails, and lists nothing', async () => {
    let created = ''
    let puts = 0
    const failing = {
      ...localProjectDefaults,
      database: (dbName: string) => {
        created = dbName
        const database = rawDatabase(dbName)
        const put = database.put.bind(database)
        // The project document, then one device, then a failure.
        database.put = ((document: object) => {
          puts += 1
          if (puts === 3) return Promise.reject(new Error('disk full'))
          return put(document as PouchDB.Core.PutDocument<object>)
        }) as typeof database.put
        return database
      },
    }

    const failure = await importBytes(
      await zipOf('Hillside', [device('a'), device('b'), device('c')]),
      failing,
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect(created).not.toBe('')
    expect(await localProfileCache().readLocalProjects()).toEqual([])
    expect(await documentCount(created)).toBe(0)
  })

  it('destroys the written database when listing it fails', async () => {
    let created = ''
    const cache = localProjectDefaults.cache()
    const failing = {
      ...localProjectDefaults,
      cache: () => ({
        ...cache,
        readLocalProjects: () => cache.readLocalProjects(),
        addLocalProject: async () => Promise.reject(new Error('disk full')),
      }),
      database: (dbName: string) => {
        created = dbName
        return localProjectDefaults.database(dbName)
      },
    }

    const failure = await importBytes(
      await zipOf('Hillside', [device('a'), device('b')]),
      failing,
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect(created).not.toBe('')
    expect(await documentCount(created)).toBe(0)
  })
})

describe('plans in an archive (#463)', () => {
  const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
  const svg = (body = '<rect x="1" y="1" width="10" height="10"/>') =>
    new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50">${body}</svg>`,
    )

  const head = (extra: Partial<LayoutHead> = {}): LayoutHead => ({
    _id: `layout:${UUID}`,
    _rev: '1-a',
    type: 'layout',
    room: 'Ground Floor',
    title: 'Ground floor plan',
    viewBox: [0, 0, 100, 50],
    // The file's own summary: the import describes the plan it stores, not this.
    plan: { bytes: 1, digest: `sha256-${'A'.repeat(43)}=` },
    placements: { a: { x: 20, y: 10, at: '2026-11-24T10:00:00.000Z' } },
    roomAt: '2026-11-24T09:58:00.000Z',
    titleAt: '2026-11-24T09:58:00.000Z',
    createdAt: '2026-11-24T09:58:00.000Z',
    updatedAt: '2026-11-24T10:05:00.000Z',
    ...extra,
  })

  const zipWith = (plan: Uint8Array, devices = [device('a', { room: 'Ground Floor' })]) =>
    writeZip(
      projectArchiveEntries({ name: 'Hillside' }, devices, '2026-10-19T15:00:00.000Z', [
        { head: head(), plan },
      ]),
      streamCodecs,
      new Date('2026-10-19T15:00:00Z'),
    )

  it('stores each plan with its head, and weaves the copy from the imported devices', async () => {
    const result = await importBytes(await zipWith(svg()))

    const layouts = openProject(result.entry.dbName).layouts
    const stored = await layouts.get(`layout:${UUID}`)
    expect(stored).toMatchObject({
      title: 'Ground floor plan',
      room: 'Ground Floor',
      placements: { a: { x: 20, y: 10 } },
    })
    const drawing = await layouts.drawing(`layout:${UUID}`)
    expect(drawing).toBeDefined()
    // The head describes the plan stored, whatever the file said.
    expect(stored?.plan.bytes).toBe(drawing?.plan.length)
    expect(stored?.plan.digest).not.toBe(`sha256-${'A'.repeat(43)}=`)
    const woven = new TextDecoder().decode(drawing?.woven)
    expect(woven).toContain('data-mm-device="a"')
  })

  it('stores the plan as sanitised again, never as the file holds it', async () => {
    const result = await importBytes(
      await zipWith(svg('<rect width="5" height="5" onclick="alert(1)"/><script>x()</script>')),
    )

    const drawing = await openProject(result.entry.dbName).layouts.drawing(`layout:${UUID}`)
    const plan = new TextDecoder().decode(drawing?.plan)
    expect(plan).toContain('<rect')
    expect(plan).not.toContain('onclick')
    expect(plan).not.toContain('script')
  })

  it('refuses the whole archive for a plan the plan import checks refuse, naming it', async () => {
    const doctype = new TextEncoder().encode(
      '<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>',
    )

    const failure = await importBytes(await zipWith(doctype)).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ArchiveError)
    expect((failure as ArchiveError).problem).toBe('badLayout')
    expect((failure as ArchiveError).file).toBe(`layouts/${UUID}/plan.svg`)
    expect(await localProfileCache().readLocalProjects()).toEqual([])
  })

  it('refuses a plan that inflates past the plan size limit, small as the zip is', async () => {
    // Over 2 MiB of white space compresses to a few kilobytes: the zip's own limits let it
    // through, the plan's do not.
    const bomb = svg(`<rect width="1" height="1"/>${' '.repeat(PLAN_MAX_BYTES)}`)
    const zipped = await zipWith(bomb)
    expect(zipped.length).toBeLessThan(100_000)

    const failure = await importBytes(zipped).catch((error: unknown) => error)

    expect((failure as ArchiveError).problem).toBe('badLayout')
    expect(await localProfileCache().readLocalProjects()).toEqual([])
  })

  it('writes the drawing before its head, and leaves nothing when the head fails', async () => {
    let created = ''
    const written: string[] = []
    const failing = {
      ...localProjectDefaults,
      database: (dbName: string) => {
        created = dbName
        const database = rawDatabase(dbName)
        const put = database.put.bind(database)
        database.put = ((document: { _id: string }) => {
          written.push(document._id)
          if (document._id.startsWith('layout:')) return Promise.reject(new Error('disk full'))
          return put(document as PouchDB.Core.PutDocument<object>)
        }) as typeof database.put
        return database
      },
    }

    const failure = await importBytes(await zipWith(svg()), failing).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(Error)
    expect(written.indexOf(`drawing:${UUID}`)).toBeGreaterThan(-1)
    expect(written.indexOf(`drawing:${UUID}`)).toBeLessThan(written.indexOf(`layout:${UUID}`))
    expect(await localProfileCache().readLocalProjects()).toEqual([])
    expect(await documentCount(created)).toBe(0)
  })

  it('weaves each copy only when its layout is written, and rolls back a failure midway', async () => {
    let created = ''
    const events: string[] = []
    const failing = {
      ...localProjectDefaults,
      database: (dbName: string) => {
        created = dbName
        const database = rawDatabase(dbName)
        const put = database.put.bind(database)
        database.put = ((document: { _id: string }) => {
          events.push(`put ${document._id}`)
          if (document._id === 'layout:p2') return Promise.reject(new Error('disk full'))
          return put(document as PouchDB.Core.PutDocument<object>)
        }) as typeof database.put
        return database
      },
    }
    const { _rev: _hr, updatedAt: _hu, ...unsaved } = head()
    const layout = (uuid: string) => ({
      head: { ...unsaved, _id: `layout:${uuid}` },
      content: async () => {
        events.push(`weave ${uuid}`)
        return { plan: svg(), woven: svg(), wovenFrom: 'sha256-x' }
      },
    })
    const { _rev: _r, updatedAt: _u, ...fresh } = device('a')

    const failure = await importLocalProject(
      {
        project: { name: 'Hillside' },
        devices: [fresh],
        refiled: 0,
        layouts: [layout('p1'), layout('p2')],
      },
      failing,
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    // The second copy is made only once the first layout is written: never all held at once.
    expect(events.indexOf('weave p2')).toBeGreaterThan(events.indexOf('put layout:p1'))
    expect(await localProfileCache().readLocalProjects()).toEqual([])
    expect(await documentCount(created)).toBe(0)
  })
})
