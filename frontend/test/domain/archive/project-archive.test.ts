import { describe, expect, it } from 'vitest'
import {
  ARCHIVE_FORMAT,
  ARCHIVE_MAX_LAYOUTS,
  ARCHIVE_VERSION,
  ArchiveError,
  IMPORTED_ROOM,
  projectArchiveEntries,
  readProjectArchive,
} from '../../../src/domain/archive/project-archive.js'
import type { ZipEntry } from '../../../src/domain/archive/zip.js'
import type { DeviceDocument, DraftDeviceDocument, LayoutHead } from '../../../src/domain/index.js'

/**
 * A project as a set of JSON files, and back.
 *
 * The export side is plain serialisation. The import side is the interesting one: the file
 * came from somewhere else, so every device is rebuilt through `planNewDevice` from its setup
 * code rather than trusted field by field, and anything that does not hold together is refused
 * with the file it was found in.
 */

const EXPORTED_AT = '2026-10-19T15:00:00.000Z'

/**
 * The standard SDK test device, as `new-device.test.ts` pins it (lesson L1). The payload
 * carries vendor and product ids, so the manual code derived from it is the 21-digit long form;
 * the 11-digit one is what a device with only a manual code has.
 */
const PAYLOAD = 'MT:Y.K9042C00KA0648G00'
const LONG_MANUAL = '749701123365521327687'
const MANUAL = '34970112332'

const device = (uuid: string, extra: Partial<DeviceDocument> = {}): DeviceDocument => ({
  _id: `device:${uuid}`,
  _rev: '3-abc',
  updatedAt: '2026-10-01T08:00:00.000Z',
  type: 'device',
  name: 'Kitchen light',
  room: 'Ground Floor/Kitchen',
  manualCode: MANUAL,
  installedAt: '2026-08-19',
  addedAt: '2026-08-19T08:00:00.000Z',
  disabled: false,
  remarks: [],
  ...extra,
})

const json = (entry: ZipEntry | undefined): unknown =>
  JSON.parse(new TextDecoder().decode(entry?.data ?? new Uint8Array()))

const entry = (name: string, value: unknown): ZipEntry => ({
  name,
  data: new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)),
})

const manifest = (extra: object = {}) =>
  entry('manifest.json', {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    exportedAt: EXPORTED_AT,
    ...extra,
  })

const archiveOf = (...devices: unknown[]): ZipEntry[] => [
  manifest(),
  entry('project.json', { name: 'Hillside' }),
  ...devices.map((value, index) => entry(`devices/${index}.json`, value)),
]

/** The problem code `readProjectArchive` refuses with, or `undefined` if it accepts. */
const problemOf = (entries: readonly ZipEntry[]): string | undefined => {
  try {
    readProjectArchive(entries)
    return undefined
  } catch (error) {
    return error instanceof ArchiveError ? error.problem : `not an ArchiveError: ${String(error)}`
  }
}

describe('exporting', () => {
  it('writes a manifest, the project and one file per device', () => {
    const entries = projectArchiveEntries(
      { name: 'Hillside', client: 'Ms Example' },
      [device('a'), device('b')],
      EXPORTED_AT,
    )

    expect(entries.map((e) => e.name)).toEqual([
      'manifest.json',
      'project.json',
      'devices/a.json',
      'devices/b.json',
    ])
    expect(json(entries[0])).toEqual({
      format: ARCHIVE_FORMAT,
      // No drafts: still a version 1 archive, which an older build can restore (#358).
      version: 1,
      exportedAt: EXPORTED_AT,
      devices: 2,
    })
    expect(json(entries[1])).toEqual({ name: 'Hillside', client: 'Ms Example' })
  })

  it('leaves out the replication state and the repository stamp', () => {
    const stored = {
      ...device('a'),
      _conflicts: ['2-x'],
      _attachments: {},
    } as unknown as DeviceDocument

    const [, , file] = projectArchiveEntries({ name: 'Hillside' }, [stored], EXPORTED_AT)
    const written = json(file) as Record<string, unknown>

    expect(written).not.toHaveProperty('_rev')
    expect(written).not.toHaveProperty('_conflicts')
    expect(written).not.toHaveProperty('_attachments')
    expect(written).not.toHaveProperty('updatedAt')
    expect(written._id).toBe('device:a')
    expect(written.room).toBe('Ground Floor/Kitchen')
  })

  it('omits a client that is not set', () => {
    const [, project] = projectArchiveEntries({ name: 'Hillside' }, [], EXPORTED_AT)

    expect(json(project)).toEqual({ name: 'Hillside' })
  })
})

describe('importing what was exported', () => {
  it('gives back the project and its devices', () => {
    const remark = {
      id: 'r1',
      text: 'Replaced batteries',
      authorSub: 'sub',
      authorName: 'Sam',
      createdAt: '2026-09-01T10:00:00.000Z',
    }
    const original = device('a', {
      payload: PAYLOAD,
      manualCode: LONG_MANUAL,
      spot: 'ceiling',
      serial: 'SN1',
      disabled: true,
      disabledAt: '2026-09-02T10:00:00.000Z',
      remarks: [remark],
      vendorName: 'Acme',
      productName: 'Lamp',
      productUrl: 'https://acme.example/lamp',
      catalogCheckedAt: '2026-09-01T00:00:00.000Z',
      catalogSource: 'found',
    })

    const imported = readProjectArchive(
      projectArchiveEntries({ name: 'Hillside', client: 'Ms Example' }, [original], EXPORTED_AT),
    )

    expect(imported.project).toEqual({ name: 'Hillside', client: 'Ms Example' })
    expect(imported.refiled).toBe(0)
    const { _rev: _r, updatedAt: _u, ...expected } = original
    expect(imported.devices).toEqual([expect.objectContaining(expected)])
    expect(imported.devices[0]).not.toHaveProperty('_rev')
  })

  it('accepts an archive with no devices', () => {
    const imported = readProjectArchive(projectArchiveEntries({ name: 'Empty' }, [], EXPORTED_AT))

    expect(imported.devices).toEqual([])
  })
})

describe('rebuilding each device rather than trusting it', () => {
  it('derives the credential fields from the payload, not from the file', () => {
    const forged = {
      ...device('a', { payload: PAYLOAD, manualCode: LONG_MANUAL }),
      vendorId: 1,
      productId: 2,
    }

    const [rebuilt] = readProjectArchive(archiveOf(forged)).devices

    // The SDK test device: vendor 0xFFF1, product 0x8000.
    expect(rebuilt?.vendorId).toBe(0xfff1)
    expect(rebuilt?.productId).toBe(0x8000)
  })

  it('refuses a payload and a manual code that disagree', () => {
    const mismatched = device('a', { payload: PAYLOAD, manualCode: '00000000000' })

    expect(problemOf(archiveOf(mismatched))).toBe('badDevice')
  })

  it('refuses a manual code that fails its check digit', () => {
    expect(problemOf(archiveOf(device('a', { manualCode: '34970112331' })))).toBe('badDevice')
  })

  it('files a device without a usable room under Imported, and counts it', () => {
    const imported = readProjectArchive(
      archiveOf(device('a', { room: '' }), device('b', { room: 'Floor//Kitchen' }), device('c')),
    )

    expect(imported.devices.map((d) => d.room)).toEqual([
      IMPORTED_ROOM,
      IMPORTED_ROOM,
      'Ground Floor/Kitchen',
    ])
    expect(imported.refiled).toBe(2)
  })

  it('files a device written before rooms moved onto devices under Imported', () => {
    const { room: _room, ...legacy } = device('a')

    const [rebuilt] = readProjectArchive(archiveOf({ ...legacy, roomId: 'room:x' })).devices

    expect(rebuilt?.room).toBe(IMPORTED_ROOM)
    expect(rebuilt).not.toHaveProperty('roomId')
  })

  it('drops a catalogue link that is not https', () => {
    const [rebuilt] = readProjectArchive(
      archiveOf(
        device('a', {
          productUrl: 'javascript:alert(1)',
          supportUrl: 'https://ok.example',
          catalogCheckedAt: '2026-09-01T00:00:00.000Z',
          catalogSource: 'found',
        }),
      ),
    ).devices

    expect(rebuilt).not.toHaveProperty('productUrl')
    expect(rebuilt?.supportUrl).toBe('https://ok.example')
  })

  it('drops a catalogue block that does not say when or what was found', () => {
    // Without these two the block cannot be told from a lookup that never happened; dropping it
    // lets the backfill ask the catalogue again.
    const [rebuilt] = readProjectArchive(
      archiveOf(device('a', { vendorName: 'Acme', catalogSource: 'found' })),
    ).devices

    expect(rebuilt).not.toHaveProperty('vendorName')
    expect(rebuilt).not.toHaveProperty('catalogSource')
  })

  it('drops fields a device does not have', () => {
    const [rebuilt] = readProjectArchive(
      archiveOf({ ...device('a'), owner: 'someone', _deleted: true }),
    ).devices

    expect(rebuilt).not.toHaveProperty('owner')
    expect(rebuilt).not.toHaveProperty('_deleted')
  })

  it('keeps a disabled device disabled, and its date', () => {
    const [rebuilt] = readProjectArchive(
      archiveOf(device('a', { disabled: true, disabledAt: '2026-09-02T10:00:00.000Z' })),
    ).devices

    expect(rebuilt?.disabled).toBe(true)
    expect(rebuilt?.disabledAt).toBe('2026-09-02T10:00:00.000Z')
  })

  it('refuses a remark that is not a remark', () => {
    const broken = { ...device('a'), remarks: [{ text: 'no id' }] }

    expect(problemOf(archiveOf(broken))).toBe('badDevice')
  })

  it.each(['device:../a', 'device:a/b', 'device:a.b', 'device:a b', 'device:a:b', 'device:ä'])(
    'refuses a device id with characters an id is not written with (%j)',
    (id) => {
      // The id names the file on the next export (`devices/<uuid>.json`): a slash or a dot
      // there writes an archive the import itself refuses.
      expect(problemOf(archiveOf({ ...device('a'), _id: id }))).toBe('badDevice')
    },
  )

  it('accepts the characters a uuid is written with, and underscores', () => {
    expect(() =>
      readProjectArchive(archiveOf(device('6ba7b810-9dad-11d1-80b4-00c04fd430c8_A'))),
    ).not.toThrow()
  })

  it('refuses an id that is not a device id', () => {
    expect(problemOf(archiveOf({ ...device('a'), _id: 'room:a' }))).toBe('badDevice')
    expect(problemOf(archiveOf({ ...device('a'), _id: 'project' }))).toBe('badDevice')
  })

  it('refuses two devices with one id', () => {
    expect(problemOf(archiveOf(device('a'), device('a')))).toBe('badDevice')
  })

  it('refuses a device without a name, and says which file', () => {
    try {
      readProjectArchive(archiveOf(device('a'), device('b', { name: '  ' })))
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ArchiveError)
      expect((error as ArchiveError).problem).toBe('badDevice')
      expect((error as ArchiveError).file).toBe('devices/1.json')
    }
  })

  it('refuses a device file that is not JSON', () => {
    const entries = [...archiveOf(), entry('devices/x.json', '{not json')]

    expect(problemOf(entries)).toBe('badDevice')
  })
})

describe('refusing what is not a project archive', () => {
  it('without a manifest', () => {
    expect(problemOf([entry('project.json', { name: 'x' })])).toBe('notAProject')
  })

  it('with somebody else’s manifest', () => {
    expect(
      problemOf([
        entry('manifest.json', { format: 'something-else', version: 1 }),
        entry('project.json', { name: 'x' }),
      ]),
    ).toBe('notAProject')
  })

  it('from a newer version of the application', () => {
    expect(
      problemOf([manifest({ version: ARCHIVE_VERSION + 1 }), entry('project.json', { name: 'x' })]),
    ).toBe('newerVersion')
  })

  it('without a project name', () => {
    expect(problemOf([manifest(), entry('project.json', { name: ' ' })])).toBe('notAProject')
    expect(problemOf([manifest()])).toBe('notAProject')
  })

  it('ignores files outside devices/, so a note added to the zip does no harm', () => {
    const imported = readProjectArchive([...archiveOf(device('a')), entry('README.txt', 'hi')])

    expect(imported.devices).toHaveLength(1)
  })
})

describe('drafts (#358)', () => {
  const draft = (uuid: string, extra: Partial<DraftDeviceDocument> = {}): DraftDeviceDocument => ({
    _id: `device:${uuid}`,
    _rev: '2-abc',
    updatedAt: '2026-11-24T08:00:00.000Z',
    type: 'device',
    status: 'draft',
    addedAt: '2026-11-24T08:00:00.000Z',
    disabled: false,
    remarks: [],
    ...extra,
  })

  it('writes an archive holding a draft as version 2, so an older build refuses it whole', () => {
    const entries = projectArchiveEntries(
      { name: 'Hillside' },
      [draft('a', { name: 'Fan' })],
      EXPORTED_AT,
    )
    expect(json(entries[0])).toMatchObject({ version: 2 })
  })

  it('round-trips: every draft the export writes, the import reads back as the same draft', () => {
    const stored = [
      draft('a', { name: 'Fan' }),
      draft('b', { serial: 'SN-1', room: 'Hall', installedAt: '2026-11-20' }),
      draft('c', {
        manualCode: LONG_MANUAL,
        payload: PAYLOAD,
        vendorId: 0xfff1,
        productId: 0x8000,
      }),
      device('d'),
    ]
    const imported = readProjectArchive(
      projectArchiveEntries({ name: 'Hillside' }, stored, EXPORTED_AT),
    )
    const byId = new Map(imported.devices.map((d) => [d._id, d]))

    expect(byId.get('device:a')).toMatchObject({ status: 'draft', name: 'Fan' })
    expect(byId.get('device:a')).not.toHaveProperty('room')
    expect(byId.get('device:b')).toMatchObject({ status: 'draft', room: 'Hall', serial: 'SN-1' })
    expect(byId.get('device:c')).toMatchObject({
      status: 'draft',
      manualCode: LONG_MANUAL,
      payload: PAYLOAD,
    })
    expect(byId.get('device:d')).not.toHaveProperty('status')
    expect(imported.refiled).toBe(0)
  })

  it('drops a catalogue block from a draft whose code names no product', () => {
    const block = {
      vendorName: 'Acme',
      catalogCheckedAt: '2026-11-24T09:00:00.000Z',
      catalogSource: 'found',
    }
    const imported = readProjectArchive(archiveOf({ ...draft('a', { name: 'Fan' }), ...block }))
    expect(imported.devices[0]).not.toHaveProperty('vendorName')
    const named = readProjectArchive(
      archiveOf({ ...draft('b', { manualCode: LONG_MANUAL, payload: PAYLOAD }), ...block }),
    )
    expect(named.devices[0]).toMatchObject({ vendorName: 'Acme' })
  })

  it('refuses a draft whose setup code does not read, as it refuses a device', () => {
    expect(problemOf(archiveOf({ ...draft('a'), manualCode: '1234' }))).toBe('badDevice')
  })

  it('refuses a draft with nothing in it, and a status it does not know', () => {
    expect(problemOf(archiveOf(draft('a')))).toBe('badDevice')
    expect(problemOf(archiveOf({ ...device('a'), status: 'archived' }))).toBe('badDevice')
  })
})

describe('plans (#463, archive version 3)', () => {
  const PLAN_UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
  const LAMP = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
  const PLAN = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')

  const head = (uuid = PLAN_UUID, extra: object = {}): LayoutHead =>
    ({
      _id: `layout:${uuid}`,
      _rev: '4-abc',
      type: 'layout',
      room: 'Ground Floor',
      title: 'Ground floor plan',
      viewBox: [0, 0, 1200, 800],
      plan: { bytes: PLAN.length, digest: `sha256-${'A'.repeat(43)}=` },
      placements: {
        [LAMP]: { x: 412.5, y: 220, at: '2026-11-24T10:00:00.000Z' },
      },
      roomAt: '2026-11-24T09:58:00.000Z',
      titleAt: '2026-11-24T09:58:00.000Z',
      createdAt: '2026-11-24T09:58:00.000Z',
      updatedAt: '2026-11-24T10:05:00.000Z',
      ...extra,
    }) as LayoutHead

  const withPlans = (...layouts: { head: LayoutHead; plan: Uint8Array }[]) =>
    projectArchiveEntries({ name: 'Hillside' }, [device(LAMP)], EXPORTED_AT, layouts)

  /** The archive's entries with one replaced, removed or added, by name. */
  const edited = (entries: ZipEntry[], name: string, replacement?: ZipEntry): ZipEntry[] => [
    ...entries.filter((e) => e.name !== name),
    ...(replacement === undefined ? [] : [replacement]),
  ]

  it('writes the head and the plan, never a woven copy, as version 3', () => {
    const entries = withPlans({ head: head(), plan: PLAN })

    expect(entries.map((e) => e.name)).toEqual([
      'manifest.json',
      'project.json',
      `devices/${LAMP}.json`,
      `layouts/${PLAN_UUID}.json`,
      `layouts/${PLAN_UUID}/plan.svg`,
    ])
    expect(json(entries[0])).toMatchObject({ version: 3, layouts: 1 })
    expect(ARCHIVE_VERSION).toBe(3)
    expect(entries[4]?.data).toEqual(PLAN)
  })

  it('stays the lowest version that reads it when there is no plan', () => {
    expect(json(withPlans()[0])).toMatchObject({ version: 1 })
  })

  it('writes only the fields a head has: no replication state, nothing a direct write added', () => {
    const forged = head(PLAN_UUID, {
      _conflicts: ['3-x'],
      payload: PAYLOAD,
      manualCode: LONG_MANUAL,
      placements: { [LAMP]: { x: 1, y: 2, at: '2026-11-24T10:00:00.000Z', code: MANUAL } },
    })

    const written = withPlans({ head: forged, plan: PLAN })[3]
    const text = new TextDecoder().decode(written?.data)

    expect(Object.keys(json(written) as object).sort()).toEqual(
      [
        '_id',
        'createdAt',
        'placements',
        'plan',
        'room',
        'roomAt',
        'title',
        'titleAt',
        'type',
        'viewBox',
      ].sort(),
    )
    expect(text).not.toContain(PAYLOAD)
    expect(text).not.toContain(LONG_MANUAL)
    expect(text).not.toContain(MANUAL)
  })

  it('writes placements only for devices in the archive, as the import keeps them', () => {
    // A device and its placement can arrive by sync between the export's two reads.
    const ghost = '1f0e4d1a-0000-4000-8000-000000000001'
    const crowded = head(PLAN_UUID, {
      placements: {
        [LAMP]: { x: 1, y: 2, at: '2026-11-24T10:00:00.000Z' },
        [ghost]: { x: 3, y: 4, at: '2026-11-24T10:00:00.000Z' },
      },
    })

    const written = json(withPlans({ head: crowded, plan: PLAN })[3]) as LayoutHead

    expect(Object.keys(written.placements)).toEqual([LAMP])
  })

  it('refuses to write a head whose id would make a path outside layouts/', () => {
    expect(() => withPlans({ head: head('../../evil'), plan: PLAN })).toThrow(RangeError)
  })

  it('reads back each plan with its head, the head as an unsaved document', () => {
    const imported = readProjectArchive(withPlans({ head: head(), plan: PLAN }))

    expect(imported.layouts).toHaveLength(1)
    const [layout] = imported.layouts
    const { _rev: _r, updatedAt: _u, ...expected } = head()
    expect(layout?.head).toEqual(expected)
    expect(layout?.plan).toEqual(PLAN)
    expect(layout?.file).toBe(`layouts/${PLAN_UUID}/plan.svg`)
  })

  it('reads a version 1 and a version 2 archive, which have no plans', () => {
    for (const version of [1, 2]) {
      const entries = edited(archiveOf(device('a')), 'manifest.json', manifest({ version }))
      expect(readProjectArchive(entries).layouts).toEqual([])
    }
  })

  it('drops a malformed placement, as any read of a head does', () => {
    const entries = withPlans({ head: head(), plan: PLAN })
    const name = `layouts/${PLAN_UUID}.json`
    const value = json(entries.find((e) => e.name === name)) as Record<string, unknown>
    const broken = { ...value, placements: { [LAMP]: { x: 'left', at: 'now' } } }

    const imported = readProjectArchive(edited(entries, name, entry(name, broken)))

    expect(imported.layouts[0]?.head.placements).toEqual({})
  })

  it('drops fields a head does not have, so nothing rides in on one', () => {
    const entries = withPlans({ head: head(), plan: PLAN })
    const name = `layouts/${PLAN_UUID}.json`
    const value = json(entries.find((e) => e.name === name)) as Record<string, unknown>

    const imported = readProjectArchive(
      edited(entries, name, entry(name, { ...value, payload: PAYLOAD, _rev: '9-z' })),
    )

    expect(imported.layouts[0]?.head).not.toHaveProperty('payload')
    expect(imported.layouts[0]?.head).not.toHaveProperty('_rev')
  })

  it('drops placements of devices the archive does not hold', () => {
    const ghost = '1f0e4d1a-0000-4000-8000-000000000001'
    const crowded = head(PLAN_UUID, {
      placements: {
        [LAMP]: { x: 1, y: 2, at: '2026-11-24T10:00:00.000Z' },
        [ghost]: { x: 3, y: 4, at: '2026-11-24T10:00:00.000Z' },
      },
    })

    const imported = readProjectArchive(withPlans({ head: crowded, plan: PLAN }))

    expect(Object.keys(imported.layouts[0]?.head.placements ?? {})).toEqual([LAMP])
  })

  describe('room outlines (#464)', () => {
    const AT = '2026-12-19T10:00:00.000Z'
    const outlined = (outlines: unknown) => head(PLAN_UUID, { outlines })
    const headIn = (entries: ZipEntry[]) =>
      json(entries.find((e) => e.name === `layouts/${PLAN_UUID}.json`)) as LayoutHead

    it('writes each outline with only the fields an outline has', () => {
      const written = headIn(
        withPlans({
          head: outlined({
            'Ground Floor/Kitchen': { shape: [2, 0], at: AT, code: MANUAL },
            'Ground Floor': { removed: true, at: AT, payload: PAYLOAD },
          }),
          plan: PLAN,
        }),
      )
      expect(written.outlines).toEqual({
        'Ground Floor': { removed: true, at: AT },
        'Ground Floor/Kitchen': { shape: [2, 0], at: AT },
      })
    })

    it('writes no outlines for a head that has none', () => {
      expect(headIn(withPlans({ head: head(), plan: PLAN }))).not.toHaveProperty('outlines')
    })

    it('drops the outline of a room the archive does not hold, both ways', () => {
      // The lamp is in Ground Floor/Kitchen, so Ground Floor and its Kitchen are in the archive.
      const crowded = outlined({
        'Ground Floor/Kitchen': { shape: [1], at: AT },
        'Ground Floor': { shape: [0], at: AT },
        'Ground Floor/Cellar': { shape: [2], at: AT },
      })
      const kept = ['Ground Floor', 'Ground Floor/Kitchen']

      const entries = withPlans({ head: crowded, plan: PLAN })
      expect(Object.keys(headIn(entries).outlines ?? {}).sort()).toEqual(kept)

      const name = `layouts/${PLAN_UUID}.json`
      const forged = entry(name, { ...headIn(entries), outlines: crowded.outlines })
      const imported = readProjectArchive(edited(entries, name, forged))
      expect(Object.keys(imported.layouts[0]?.head.outlines ?? {}).sort()).toEqual(kept)
    })

    /**
     * CodeRabbit on #472: whether an outline's room is held was asked of every filed room, for
     * every outline. Asked of a set of the held rooms and their ancestors, it is one lookup.
     */
    it('decides which outlines are held in time linear in outlines and rooms', () => {
      const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
      const devices = Array.from({ length: 20_000 }, (_, i) =>
        device(uuid(i), { room: `Annex/Room ${i}` }),
      )
      const outlines = Object.fromEntries(
        Array.from({ length: 1_000 }, (_, i) => [`Ground Floor/Room ${i}`, { shape: [i], at: AT }]),
      )
      const started = performance.now()
      const entries = projectArchiveEntries({ name: 'Hillside' }, devices, EXPORTED_AT, [
        { head: outlined({ ...outlines, 'Annex/Room 7': { shape: [5], at: AT } }), plan: PLAN },
      ])
      // The whole export of 20,000 devices, about a second under coverage; the scan this
      // replaced took 15 s here on its own.
      expect(performance.now() - started).toBeLessThan(5000)
      expect(Object.keys(headIn(entries).outlines ?? {})).toEqual(['Annex/Room 7'])
    })

    it('drops a malformed outline on import, as any read of a head does', () => {
      const entries = withPlans({ head: head(), plan: PLAN })
      const name = `layouts/${PLAN_UUID}.json`
      const value = json(entries.find((e) => e.name === name)) as Record<string, unknown>
      const broken = {
        ...value,
        outlines: {
          'Ground Floor/Kitchen': { shape: ['../x'], at: AT },
          'Ground Floor': { shape: [0], at: AT },
        },
      }

      const imported = readProjectArchive(edited(entries, name, entry(name, broken)))

      expect(imported.layouts[0]?.head.outlines).toEqual({ 'Ground Floor': { shape: [0], at: AT } })
    })
  })

  it(`refuses more than ${50} plans, so a small zip cannot make a huge import`, () => {
    expect(ARCHIVE_MAX_LAYOUTS).toBe(50)
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        head: head(`p${i}`),
        plan: PLAN,
      }))

    expect(readProjectArchive(withPlans(...many(50))).layouts).toHaveLength(50)
    expect(problemOf(withPlans(...many(51)))).toBe('tooManyLayouts')
  })

  describe('refusing the whole archive for one bad layout', () => {
    const good = () => withPlans({ head: head(), plan: PLAN })
    const headName = `layouts/${PLAN_UUID}.json`
    const planName = `layouts/${PLAN_UUID}/plan.svg`
    const headValue = () => json(good().find((e) => e.name === headName)) as Record<string, unknown>

    /** The problem and the file it names. */
    const refusal = (entries: readonly ZipEntry[]) => {
      try {
        readProjectArchive(entries)
        return undefined
      } catch (error) {
        return error instanceof ArchiveError ? { problem: error.problem, file: error.file } : error
      }
    }

    it('a head without its plan', () => {
      expect(refusal(edited(good(), planName))).toEqual({ problem: 'badLayout', file: headName })
    })

    it('a plan without its head', () => {
      expect(refusal(edited(good(), headName))).toEqual({ problem: 'badLayout', file: planName })
    })

    it('a head whose id is not the one its file name says', () => {
      const other = '1f0e4d1a-0000-4000-8000-000000000001'
      const moved = entry(headName, { ...headValue(), _id: `layout:${other}` })
      expect(refusal(edited(good(), headName, moved))).toEqual({
        problem: 'badLayout',
        file: headName,
      })
    })

    it('a head that does not read as a head', () => {
      const untitled = entry(headName, { ...headValue(), title: '' })
      expect(refusal(edited(good(), headName, untitled))).toMatchObject({ problem: 'badLayout' })
      expect(refusal(edited(good(), headName, entry(headName, '{nope')))).toMatchObject({
        problem: 'badLayout',
      })
    })

    it('a layout file whose name is not a safe id', () => {
      for (const name of ['layouts/a b.json', 'layouts/%2e%2e/plan.svg', 'layouts/x.y.json']) {
        expect(refusal([...good(), entry(name, '{}')])).toEqual({
          problem: 'badLayout',
          file: name,
        })
      }
    })

    it('two files with one name, which zip tools resolve differently', () => {
      const twice = [...good(), entry(planName, '<svg/>')]
      expect(refusal(twice)).toMatchObject({ problem: 'notAProject' })
    })

    it('ignores a woven copy someone added: it is derived, and never read', () => {
      const added = [...good(), entry(`layouts/${PLAN_UUID}/woven.svg`, '<svg/>')]
      expect(readProjectArchive(added).layouts).toHaveLength(1)
    })
  })
})
