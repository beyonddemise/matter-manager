import { describe, expect, it } from 'vitest'
import {
  conflictResolver,
  ProjectNeedsUpdateError,
  projectRepositories,
  readsNewerSchema,
} from '../../src/data/index.js'
import {
  type DeviceDocument,
  documentId,
  mergeDevice,
  SCHEMA_VERSION,
  type StoredDevice,
  schemaMarker,
  schemaMarkerRange,
  type Unsaved,
} from '../../src/domain/index.js'
import { memoryDatabase, replicas, syncOnce } from './support/memory-database.js'

const LAMP = documentId('device', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')

const lamp = (): Unsaved<DeviceDocument> => ({
  _id: LAMP,
  type: 'device',
  name: 'Kitchen ceiling light',
  room: 'Ground Floor/Kitchen',
  payload: 'MT:Y.K9042C00KA0648G00',
  manualCode: '34970112332',
  installedAt: '2026-08-19',
  addedAt: '2026-08-19T08:00:00.000Z',
  disabled: false,
  remarks: [],
})

const clock = () => '2026-12-16T09:00:00.000Z'

/** The ids of the schema markers in a database. */
async function markers(database: PouchDB.Database): Promise<string[]> {
  return (await database.allDocs(schemaMarkerRange())).rows.map((row) => row.id)
}

/** How many writes a database has seen: a read that wrote anything moves it. */
async function writes(database: PouchDB.Database): Promise<number | string> {
  return (await database.info()).update_seq
}

/** A database another client has marked with a schema this build does not know. */
async function fromANewerBuild(): Promise<PouchDB.Database> {
  const database = memoryDatabase()
  await database.put(schemaMarker(SCHEMA_VERSION + 1))
  return database
}

describe('the schema marker a save writes (#373)', () => {
  it('records schema 2 when the first draft is saved', async () => {
    const database = memoryDatabase()
    await projectRepositories(database, clock).devices.save({ ...lamp(), status: 'draft' })
    expect(await markers(database)).toEqual(['schema:2'])
  })

  it('writes no marker for a complete device, whose absence already means schema 1', async () => {
    const database = memoryDatabase()
    await projectRepositories(database, clock).devices.save(lamp())
    expect(await markers(database)).toEqual([])
  })

  it('writes the marker once however many drafts are saved', async () => {
    const database = memoryDatabase()
    const { devices } = projectRepositories(database, clock)
    const first = await devices.save({ ...lamp(), status: 'draft' })
    await devices.save(first)
    expect(await markers(database)).toEqual(['schema:2'])
  })

  it('says whether a database holds a schema newer than this build', async () => {
    expect(await readsNewerSchema(memoryDatabase())).toBe(false)
    expect(await readsNewerSchema(await fromANewerBuild())).toBe(true)
  })
})

describe('a project with a newer schema than this build (#373)', () => {
  it('refuses every write and writes nothing', async () => {
    const database = memoryDatabase()
    const stored = await projectRepositories(database, clock).devices.save(lamp())
    await database.put(schemaMarker(SCHEMA_VERSION + 1))
    const before = await writes(database)
    const { devices } = projectRepositories(database, clock)

    await expect(devices.save(stored)).rejects.toBeInstanceOf(ProjectNeedsUpdateError)
    await expect(devices.saveKeepingUpdatedAt(stored)).rejects.toBeInstanceOf(
      ProjectNeedsUpdateError,
    )
    await expect(devices.remove(stored)).rejects.toBeInstanceOf(ProjectNeedsUpdateError)
    await expect(devices.save({ ...lamp(), _id: documentId('device', 'new') })).rejects.toThrow(
      ProjectNeedsUpdateError,
    )
    expect(await writes(database)).toBe(before)
  })

  it('still reads what it holds', async () => {
    const database = await fromANewerBuild()
    await database.put({ ...lamp(), updatedAt: clock() })
    const { devices } = projectRepositories(database, clock)
    expect((await devices.get(LAMP))?.name).toBe('Kitchen ceiling light')
    expect((await devices.list()).map((device) => device._id)).toEqual([LAMP])
  })

  it('reads a conflicted device without resolving it, because resolving writes', async () => {
    const { deviceA, server, deviceB } = replicas()
    const stored = await projectRepositories(deviceA, clock).devices.save(lamp())
    await syncOnce(deviceA, server)
    await syncOnce(deviceB, server)
    await deviceA.put({ ...stored, name: 'On A', updatedAt: '2026-12-16T10:00:00.000Z' })
    const onB = await deviceB.get(LAMP)
    await deviceB.put({ ...onB, name: 'On B', updatedAt: '2026-12-16T11:00:00.000Z' })
    await deviceB.put(schemaMarker(SCHEMA_VERSION + 1))
    await syncOnce(deviceB, server)
    await syncOnce(deviceA, server)
    const before = await writes(deviceA)

    const { devices, watchConflicts } = projectRepositories(deviceA, clock)
    const errors: unknown[] = []
    const watch = watchConflicts((error) => errors.push(error))
    const read = await devices.get(LAMP)
    const listed = await devices.list()
    await new Promise((resolve) => setTimeout(resolve, 50))
    watch.cancel()

    expect(read).not.toHaveProperty('_conflicts')
    expect(listed[0]).not.toHaveProperty('_conflicts')
    expect(errors).toEqual([])
    expect(await writes(deviceA)).toBe(before)
    expect((await deviceA.get(LAMP, { conflicts: true }))._conflicts).toHaveLength(1)
  })

  it('stops writing the moment a marker arrives by replication', async () => {
    const { deviceA, server } = replicas()
    const { devices } = projectRepositories(deviceA, clock)
    const stored = await devices.save(lamp())
    await server.put(schemaMarker(SCHEMA_VERSION + 1))
    await syncOnce(deviceA, server)
    await expect(devices.save(stored)).rejects.toBeInstanceOf(ProjectNeedsUpdateError)
  })

  /**
   * A key state that delivers the marker while the operation awaits it, the way replication
   * can between the first check and the commit (#408 review).
   */
  const deliversMarkerMidway = (database: PouchDB.Database) => {
    let delivered = false
    return async () => {
      if (!delivered) {
        delivered = true
        await database.put(schemaMarker(SCHEMA_VERSION + 1))
      }
      return undefined
    }
  }

  /** The lamp with no secrets, so a keyless state lets it through to the commit point. */
  const plainLamp = (): Unsaved<DeviceDocument> => {
    const { payload: _payload, manualCode: _code, ...plain } = lamp()
    return plain as Unsaved<DeviceDocument>
  }

  it('refuses a save when the marker arrives while the save is under way', async () => {
    const database = memoryDatabase()
    const { devices } = projectRepositories(database, clock, deliversMarkerMidway(database))
    await expect(devices.save(plainLamp())).rejects.toBeInstanceOf(ProjectNeedsUpdateError)
    await expect(database.get(LAMP)).rejects.toMatchObject({ status: 404 })
  })

  it('refuses a deletion when the marker arrives while it is under way', async () => {
    const database = memoryDatabase()
    const stored = await projectRepositories(database, clock).devices.save(plainLamp())
    const { devices } = projectRepositories(database, clock, deliversMarkerMidway(database))
    await expect(devices.remove(stored)).rejects.toBeInstanceOf(ProjectNeedsUpdateError)
    expect((await database.get(LAMP))._rev).toBe(stored._rev)
  })

  it('has the resolver write nothing, merge or prune, once writing is refused', async () => {
    const { deviceA, server, deviceB } = replicas()
    const stored = await projectRepositories(deviceA, clock).devices.save(lamp())
    await syncOnce(deviceA, server)
    await syncOnce(deviceB, server)
    await deviceA.put({ ...stored, name: 'On A', updatedAt: '2026-12-16T10:00:00.000Z' })
    const onB = await deviceB.get(LAMP)
    await deviceB.put({ ...onB, name: 'On B', updatedAt: '2026-12-16T11:00:00.000Z' })
    await syncOnce(deviceB, server)
    await syncOnce(deviceA, server)
    const conflicted = await deviceA.get(LAMP, { conflicts: true })
    const before = await writes(deviceA)

    const resolver = conflictResolver(deviceA, async () => false)
    const answered = await resolver.resolve(conflicted as never, mergeDevice)

    expect((answered as StoredDevice)._rev).toBe(conflicted._rev)
    expect(answered).not.toHaveProperty('_conflicts')
    expect(await writes(deviceA)).toBe(before)
    expect((await deviceA.get(LAMP, { conflicts: true }))._conflicts).toHaveLength(1)
  })
})
