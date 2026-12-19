import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type DrawingFetch,
  type KeyState,
  ProjectLockedError,
  ProjectNeedsUpdateError,
  type ProjectRepositories,
  projectRepositories,
} from '../../src/data/index.js'
import {
  documentId,
  drawingIdOf,
  type LayoutHead,
  schemaMarker,
  type Unsaved,
} from '../../src/domain/index.js'
import { ROUTINE_PULL_SELECTOR } from '../../src/ui/sync/replication.js'
import {
  fixedClock,
  memoryDatabase,
  type Replicas,
  reconnect,
  replicas,
  syncOnce,
} from './support/memory-database.js'

/**
 * The layout repository (#143, spec "Document shape", "Fetching a drawing on demand", "Who
 * writes what, and how conflicts resolve", "Import").
 *
 * Everything runs against a real in-memory PouchDB, and every conflict is made the honest way,
 * by replicating two databases that each wrote offline. Failures are injected by wrapping a real
 * database, so what is under test is still the real revision tree and the real change feed.
 */

const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'
const LAYOUT = documentId('layout', UUID)
const DRAWING = drawingIdOf(LAYOUT)
const LAMP = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
const SENSOR = '1f0e4d1a-0000-4000-8000-000000000001'
const DIGEST = `sha256-${'A'.repeat(43)}=`
const T0 = '2026-11-24T09:58:00.000Z'
const T1 = '2026-11-24T10:00:00.000Z'
const T2 = '2026-11-24T10:05:00.000Z'

const PLAN =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800"><title>Küche</title></svg>'
const WOVEN = `${PLAN.slice(0, -6)}<g id="mm-devices"/></svg>`

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const text = (data: Uint8Array | undefined): string => new TextDecoder().decode(data)

const newHead = (extra: Partial<Unsaved<LayoutHead>> = {}): Unsaved<LayoutHead> => ({
  _id: LAYOUT,
  type: 'layout',
  room: 'Ground Floor',
  title: 'Ground floor plan',
  viewBox: [0, 0, 1200, 800],
  plan: { bytes: bytes(PLAN).byteLength, digest: DIGEST },
  placements: {},
  roomAt: T0,
  titleAt: T0,
  createdAt: T0,
  ...extra,
})

const content = () => ({ plan: bytes(PLAN), woven: bytes(WOVEN), wovenFrom: 'sha256-first' })

const on = (database: PouchDB.Database, ...timestamps: readonly string[]): ProjectRepositories =>
  projectRepositories(database, fixedClock(...(timestamps.length > 0 ? timestamps : [T1])))

/** The document as stored, conflicts annotated, or `undefined` when there is none (or deleted). */
async function stored(database: PouchDB.Database, id: string) {
  try {
    return (await database.get(id, { conflicts: true })) as {
      _rev: string
      _conflicts?: string[]
      [field: string]: unknown
    }
  } catch (error) {
    // Only "not there": any other failure is the test's to see, not an absent document.
    if ((error as { status?: unknown }).status === 404) return undefined
    throw error
  }
}

/** Retries until the assertion holds, for changes that arrive through the change feed. */
async function eventually(check: () => Promise<void>, attempts = 50): Promise<void> {
  for (let remaining = attempts; remaining > 1; remaining -= 1) {
    try {
      await check()
      return
    } catch {
      await new Promise((resume) => setTimeout(resume, 10))
    }
  }
  await check()
}

/** Every document write, in order, by id: `put` and `bulkDocs` alike. */
function recording(database: PouchDB.Database, writes: string[], failPutOf?: string) {
  return new Proxy(database, {
    get(target, property, receiver): unknown {
      if (property === 'put') {
        return async (document: { _id: string }, ...rest: unknown[]): Promise<unknown> => {
          writes.push(`put ${document._id}`)
          if (document._id === failPutOf) {
            throw Object.assign(new Error('QuotaExceededError'), { status: 500 })
          }
          return (target.put as (...args: unknown[]) => Promise<unknown>)(document, ...rest)
        }
      }
      if (property === 'bulkDocs') {
        return async (documents: Array<{ _id: string; _deleted?: boolean }>) => {
          for (const document of documents) {
            writes.push(`${document._deleted === true ? 'delete' : 'put'} ${document._id}`)
          }
          return target.bulkDocs(documents as never)
        }
      }
      if (property === 'remove') {
        return async (id: string, rev: string) => {
          writes.push(`delete ${id}`)
          return target.remove(id, rev)
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** The on-demand fetch as the application makes it: a one-shot pull of exactly these ids. */
const fetchFrom =
  (local: PouchDB.Database, server: PouchDB.Database, asked: string[][] = []): DrawingFetch =>
  async (docIds) => {
    asked.push([...docIds])
    await local.replicate.from(server, { doc_ids: [...docIds] })
  }

/** The fetch of a project with no server copy, as `drawingFetch` answers a local-only one. */
const noServer: DrawingFetch = async () => {}

/**
 * The database with a schema marker from a newer build arriving the first time `id` is read,
 * as replication can deliver one while a write is between its gate and its commit.
 */
function markerArrivesOnRead(database: PouchDB.Database, id: string): PouchDB.Database {
  let arrived = false
  return new Proxy(database, {
    get(target, property, receiver): unknown {
      if (property === 'get') {
        return async (docId: string, ...rest: unknown[]) => {
          if (docId === id && !arrived) {
            arrived = true
            await target.put(schemaMarker(99))
          }
          return (target.get as (...args: unknown[]) => Promise<unknown>)(docId, ...rest)
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** Writes a new revision of the drawing on top of the stored one, as another writer would. */
async function writeOnTop(database: PouchDB.Database): Promise<void> {
  const current = await database.get(DRAWING)
  await database.put({ ...current, wovenFrom: `sha256-${Math.random()}` })
}

/** The routine pull: everything but drawings, as the live sync takes it. */
const routinePull = (local: PouchDB.Database, server: PouchDB.Database) =>
  local.replicate.from(server, { selector: ROUTINE_PULL_SELECTOR })

describe('importing a layout', () => {
  it('writes the drawing, then the head, and reads both back', async () => {
    const writes: string[] = []
    const database = memoryDatabase()
    const layouts = on(recording(database, writes), T1).layouts

    const head = await layouts.create(newHead(), content())

    expect(writes).toEqual([`put ${DRAWING}`, `put ${LAYOUT}`])
    expect(head).toMatchObject({ _id: LAYOUT, room: 'Ground Floor', updatedAt: T1 })
    expect(await layouts.get(LAYOUT)).toEqual(head)

    const drawing = await layouts.drawing(LAYOUT)
    expect(drawing).toMatchObject({ _id: DRAWING, type: 'layoutDrawing', layoutId: LAYOUT })
    expect(drawing?.wovenFrom).toBe('sha256-first')
    // Bytes in, the same bytes out: UTF-8 through base64 and back, `ü` included.
    expect(text(drawing?.plan)).toBe(PLAN)
    expect(text(drawing?.woven)).toBe(WOVEN)
  })

  it('stores both SVGs as attachments, never in the body', async () => {
    const database = memoryDatabase()
    await on(database).layouts.create(newHead(), content())

    const body = (await database.get(DRAWING)) as {
      _attachments: Record<string, { content_type: string; stub?: boolean }>
    }
    expect(Object.keys(body._attachments).sort()).toEqual(['plan.svg', 'woven.svg'])
    expect(body._attachments['plan.svg']).toMatchObject({
      content_type: 'image/svg+xml',
      stub: true,
    })
    expect(JSON.stringify(body)).not.toContain('Küche')
  })

  it('deletes the drawing again when the head cannot be written', async () => {
    const writes: string[] = []
    const database = memoryDatabase()
    const layouts = on(recording(database, writes, LAYOUT)).layouts

    await expect(layouts.create(newHead(), content())).rejects.toThrow('QuotaExceededError')

    // All or nothing, as the archive import: no drawing may exist without its head.
    expect(writes).toEqual([`put ${DRAWING}`, `put ${LAYOUT}`, `delete ${DRAWING}`])
    expect(await stored(database, DRAWING)).toBeUndefined()
    expect(await stored(database, LAYOUT)).toBeUndefined()
  })

  it('reports the head’s failure, not the rollback’s, when both fail', async () => {
    const database = memoryDatabase()
    const failing = new Proxy(database, {
      get(target, property, receiver): unknown {
        if (property === 'put') {
          return async (document: { _id: string }) => {
            if (document._id === LAYOUT) throw new Error('head refused')
            return target.put(document as never)
          }
        }
        if (property === 'remove') {
          return async () => {
            throw new Error('rollback refused')
          }
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    await expect(on(failing).layouts.create(newHead(), content())).rejects.toThrow('head refused')
  })

  it('writes nothing at all in a locked project', async () => {
    const writes: string[] = []
    const database = memoryDatabase()
    const layouts = projectRepositories(recording(database, writes), fixedClock(T1), {
      kind: 'locked',
    }).layouts

    await expect(layouts.create(newHead(), content())).rejects.toBeInstanceOf(ProjectLockedError)
    expect(writes).toEqual([])
  })

  it('writes nothing at all in a project of a newer schema', async () => {
    const writes: string[] = []
    const database = memoryDatabase()
    await database.put(schemaMarker(99))
    const layouts = on(recording(database, writes)).layouts

    await expect(layouts.create(newHead(), content())).rejects.toBeInstanceOf(
      ProjectNeedsUpdateError,
    )
    expect(writes).toEqual([])
  })
})

describe('reading heads', () => {
  it('lists readable heads, and the unreadable ones apart so they can be deleted', async () => {
    const database = memoryDatabase()
    const layouts = on(database).layouts
    await layouts.create(newHead(), content())
    const broken = documentId('layout', 'broken')
    await database.put({ _id: broken, type: 'layout', room: '', title: 'x' })

    const { heads, unreadable } = await layouts.list()

    expect(heads.map((head) => head._id)).toEqual([LAYOUT])
    expect(unreadable).toEqual([{ _id: broken, _rev: expect.any(String) }])
    expect(await layouts.get(broken)).toBeUndefined()
    expect(await layouts.get(documentId('layout', 'absent'))).toBeUndefined()
  })

  it('drops an invalid placement from the read and leaves it on disk', async () => {
    const database = memoryDatabase()
    const layouts = on(database).layouts
    const head = await layouts.create(newHead(), content())
    await database.put({
      ...head,
      placements: { [LAMP]: { x: 1, y: 2, at: T1 }, 'bad/key': { x: 1, y: 2, at: T1 } },
    })

    expect(Object.keys((await layouts.get(LAYOUT))?.placements ?? {})).toEqual([LAMP])
    expect(Object.keys((await stored(database, LAYOUT))?.placements as object)).toHaveLength(2)
  })

  it('answers nothing for an id that is not a layout’s, and resolves nothing', async () => {
    // Read through the layout merge, a conflicted device would keep its winner and lose every
    // other revision: somebody's offline edit, deleted by a lookup that answered "no layout".
    const three = replicas()
    const lamp = documentId('device', LAMP)
    await three.deviceA.put({ _id: lamp, type: 'device', name: 'Lamp', updatedAt: T0 })
    await reconnect(three)
    for (const [database, name] of [
      [three.deviceA, 'Lamp A'],
      [three.deviceB, 'Lamp B'],
    ] as const) {
      await database.put({ ...(await database.get(lamp)), name, updatedAt: T1 })
    }
    await reconnect(three)

    expect(await on(three.deviceA).layouts.get(lamp)).toBeUndefined()
    expect((await stored(three.deviceA, lamp))?._conflicts).toHaveLength(1)
  })

  it('saves a head with a fresh stamp, as a rename does', async () => {
    const database = memoryDatabase()
    const layouts = on(database, T1, T2).layouts
    const head = await layouts.create(newHead(), content())
    const { updatedAt: _, ...rest } = head

    const renamed = await layouts.save({ ...rest, room: 'Erdgeschoss', roomAt: T2 })

    expect(renamed).toMatchObject({ room: 'Erdgeschoss', roomAt: T2, updatedAt: T2 })
    expect((await layouts.get(LAYOUT))?.room).toBe('Erdgeschoss')
  })
})

describe('the woven copy', () => {
  it('is rewritten without touching the plan', async () => {
    const database = memoryDatabase()
    const layouts = on(database, T1, T2).layouts
    await layouts.create(newHead(), content())
    const before = await database.get(DRAWING)
    const drawing = await layouts.drawing(LAYOUT)
    if (drawing === undefined) throw new Error('no drawing')

    const saved = await layouts.saveWoven(drawing, bytes('<svg/>'), 'sha256-second')

    expect(saved).toMatchObject({ wovenFrom: 'sha256-second', updatedAt: T2 })
    const after = (await database.get(DRAWING)) as typeof before & {
      _attachments: Record<string, { digest: string; revpos: number }>
    }
    const was = before as typeof after
    // The plan's attachment is the stored one, untouched: same digest, from the first revision.
    expect(after._attachments['plan.svg']).toEqual(was._attachments['plan.svg'])
    expect(text((await layouts.drawing(LAYOUT))?.woven)).toBe('<svg/>')
    expect(text((await layouts.drawing(LAYOUT))?.plan)).toBe(PLAN)
  })

  it('is refused when a newer build’s marker arrives before the write', async () => {
    const database = memoryDatabase()
    await on(database).layouts.create(newHead(), content())
    const before = await stored(database, DRAWING)
    const layouts = on(markerArrivesOnRead(database, DRAWING), T2).layouts
    const drawing = await on(database).layouts.drawing(LAYOUT)
    if (drawing === undefined) throw new Error('no drawing')

    await expect(layouts.saveWoven(drawing, bytes('<svg/>'), 'x')).rejects.toBeInstanceOf(
      ProjectNeedsUpdateError,
    )
    expect((await stored(database, DRAWING))?._rev).toBe(before?._rev)
  })

  it('is refused in a locked project', async () => {
    const database = memoryDatabase()
    await on(database).layouts.create(newHead(), content())
    const locked = projectRepositories(database, fixedClock(T2), { kind: 'locked' }).layouts
    const drawing = await locked.drawing(LAYOUT)
    if (drawing === undefined) throw new Error('no drawing')

    await expect(locked.saveWoven(drawing, bytes('<svg/>'), 'x')).rejects.toBeInstanceOf(
      ProjectLockedError,
    )
  })
})

describe('deleting a layout', () => {
  it('keeps the head when the drawing could not be deleted, so it can be tried again', async () => {
    const database = memoryDatabase()
    const head = await on(database).layouts.create(newHead(), content())
    const refusing = new Proxy(database, {
      get(target, property, receiver): unknown {
        if (property === 'bulkDocs') {
          return async () => [{ error: true, name: 'unknown_error', id: DRAWING }]
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    await expect(on(refusing).layouts.remove(head, noServer)).rejects.toBeInstanceOf(AggregateError)
    // The other order would leave a drawing nothing can reach, here and on every replica.
    expect(await stored(database, LAYOUT)).toBeDefined()
  })

  it('raises a failed read rather than answering "no drawing"', async () => {
    const database = memoryDatabase()
    await on(database).layouts.create(newHead(), content())
    const broken = new Proxy(database, {
      get(target, property, receiver): unknown {
        if (property === 'get') {
          return async () => {
            throw Object.assign(new Error('IndexedDB is gone'), { status: 500 })
          }
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const layouts = on(broken).layouts

    // "Not here" would start a fetch, or say the plan was deleted on another device.
    await expect(layouts.drawing(LAYOUT)).rejects.toThrow('IndexedDB is gone')
    await expect(layouts.dropDrawing(LAYOUT)).rejects.toThrow('IndexedDB is gone')
    // Nor may a deletion take "not here" for granted and delete the head alone.
    await expect(layouts.remove({ _id: LAYOUT, _rev: '1-x' }, noServer)).rejects.toThrow(
      'IndexedDB is gone',
    )
  })

  it('refuses the drawing’s deletion when a newer build’s marker arrives during it', async () => {
    const database = memoryDatabase()
    const head = await on(database).layouts.create(newHead(), content())
    const layouts = on(markerArrivesOnRead(database, DRAWING)).layouts

    await expect(layouts.remove(head, noServer)).rejects.toBeInstanceOf(ProjectNeedsUpdateError)

    // Refused before the drawing was touched, not between the drawing and the head.
    expect(await stored(database, DRAWING)).toBeDefined()
    expect(await stored(database, LAYOUT)).toBeDefined()
  })

  it('deletes a revision written on top while the deletion ran', async () => {
    const database = memoryDatabase()
    const head = await on(database).layouts.create(newHead(), content())
    let raced = false
    const racing = new Proxy(database, {
      get(target, property, receiver): unknown {
        if (property === 'bulkDocs') {
          return async (documents: Array<{ _id: string }>, ...rest: unknown[]) => {
            if (!raced && documents.some((document) => document._id === DRAWING)) {
              raced = true
              await writeOnTop(target)
            }
            return (target.bulkDocs as (...args: unknown[]) => Promise<unknown>)(documents, ...rest)
          }
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    await on(racing).layouts.remove(head, noServer)

    // The tombstone for the read revision answers `conflict`; the new child is still live.
    expect(await stored(database, DRAWING)).toBeUndefined()
  })

  it('gives up, keeping the head, when revisions keep arriving on top', async () => {
    const database = memoryDatabase()
    const head = await on(database).layouts.create(newHead(), content())
    const racing = new Proxy(database, {
      get(target, property, receiver): unknown {
        if (property === 'bulkDocs') {
          return async (documents: Array<{ _id: string }>, ...rest: unknown[]) => {
            if (documents.some((document) => document._id === DRAWING)) await writeOnTop(target)
            return (target.bulkDocs as (...args: unknown[]) => Promise<unknown>)(documents, ...rest)
          }
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    await expect(on(racing).layouts.remove(head, noServer)).rejects.toThrow('still')
    expect(await stored(database, LAYOUT)).toBeDefined()
  })

  it('deletes the drawing first, then the head', async () => {
    const writes: string[] = []
    const database = memoryDatabase()
    const layouts = on(recording(database, writes)).layouts
    const head = await layouts.create(newHead(), content())
    writes.length = 0

    await layouts.remove(head, noServer)

    expect(writes).toEqual([`delete ${DRAWING}`, `delete ${LAYOUT}`])
    expect(await stored(database, DRAWING)).toBeUndefined()
    expect(await stored(database, LAYOUT)).toBeUndefined()
  })

  it('deletes an unreadable head whose drawing the server has not got either', async () => {
    const database = memoryDatabase()
    const layouts = on(database).layouts
    const broken = documentId('layout', 'broken')
    const { rev } = await database.put({ _id: broken, type: 'layout' })

    expect(await layouts.remove({ _id: broken, _rev: rev }, async () => {})).toEqual({
      kind: 'removed',
    })

    expect(await stored(database, broken)).toBeUndefined()
  })

  it('is refused in a locked project, before anything is deleted', async () => {
    const database = memoryDatabase()
    const head = await on(database).layouts.create(newHead(), content())
    const locked = projectRepositories(database, fixedClock(T2), { kind: 'locked' }).layouts

    await expect(locked.remove(head, noServer)).rejects.toBeInstanceOf(ProjectLockedError)
    expect(await stored(database, DRAWING)).toBeDefined()
  })
})

describe('fetching a drawing on demand', () => {
  let three: Replicas
  beforeEach(async () => {
    three = replicas()
    await on(three.deviceA).layouts.create(newHead(), content())
    await syncOnce(three.deviceA, three.server)
    // Device B syncs as the application does: the routine pull leaves the drawing behind.
    await routinePull(three.deviceB, three.server)
  })

  it('finds the head on a device that has not got the drawing', async () => {
    const layouts = on(three.deviceB).layouts
    expect((await layouts.get(LAYOUT))?.title).toBe('Ground floor plan')
    expect(await layouts.drawing(LAYOUT)).toBeUndefined()
  })

  it('pulls exactly that drawing by id, and keeps it', async () => {
    const asked: string[][] = []
    const layouts = on(three.deviceB).layouts

    const opened = await layouts.openDrawing(LAYOUT, fetchFrom(three.deviceB, three.server, asked))

    expect(asked).toEqual([[DRAWING]])
    expect(opened.kind).toBe('local')
    expect(text(opened.kind === 'local' ? opened.drawing.plan : undefined)).toBe(PLAN)
    // Once fetched, it stays: opening again asks nothing.
    expect(
      (await layouts.openDrawing(LAYOUT, fetchFrom(three.deviceB, three.server, asked))).kind,
    ).toBe('local')
    expect(asked).toHaveLength(1)
  })

  it('says the drawing is unavailable when the fetch fails, offline', async () => {
    const offline: DrawingFetch = async () => {
      throw new Error('Failed to fetch')
    }
    const opened = await on(three.deviceB).layouts.openDrawing(LAYOUT, offline)
    expect(opened.kind).toBe('unavailable')
  })

  it('does not count a drawing without its plan as here, and says so', async () => {
    // A direct write, as any member's client could make: the woven copy and no plan.
    const database = memoryDatabase()
    const layouts = on(database).layouts
    await layouts.create(newHead(), content())
    const current = (await database.get(DRAWING)) as { _attachments: PouchDB.Core.Attachments }
    await database.put({
      ...current,
      _attachments: { 'woven.svg': current._attachments['woven.svg'] as PouchDB.Core.Attachment },
    })

    expect(await layouts.drawing(LAYOUT)).toBeUndefined()
    expect((await layouts.openDrawing(LAYOUT, noServer)).kind).toBe('incomplete')
    // Not ready for offline use either.
    expect(await layouts.fetchDrawings(noServer)).toEqual([LAYOUT])
  })

  it('raises a failed read after the fetch rather than calling the drawing missing', async () => {
    const database = memoryDatabase()
    await on(database).layouts.create(newHead(), content())
    const current = (await database.get(DRAWING)) as { _attachments: PouchDB.Core.Attachments }
    await database.put({
      ...current,
      _attachments: { 'woven.svg': current._attachments['woven.svg'] as PouchDB.Core.Attachment },
    })
    // Only the bare read fails: the one that asks whether anything is here at all.
    const failing = new Proxy(database, {
      get(target, property, receiver): unknown {
        if (property === 'get') {
          return async (id: string, ...rest: unknown[]) => {
            if (rest.length === 0)
              throw Object.assign(new Error('IndexedDB is gone'), { status: 500 })
            return (target.get as (...args: unknown[]) => Promise<unknown>)(id, ...rest)
          }
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    await expect(on(failing).layouts.openDrawing(LAYOUT, noServer)).rejects.toThrow(
      'IndexedDB is gone',
    )
  })

  it('takes a complete drawing the fetch brings in place of an incomplete one', async () => {
    const current = (await three.server.get(DRAWING)) as { _attachments: PouchDB.Core.Attachments }
    const { _attachments, ...body } = current
    // B gets a revision without the plan; the server then gets its plan back on top of it.
    const broken = await three.server.put({
      ...body,
      _attachments: { 'woven.svg': _attachments['woven.svg'] as PouchDB.Core.Attachment },
    } as PouchDB.Core.PutDocument<object>)
    await three.deviceB.replicate.from(three.server, { doc_ids: [DRAWING] })
    await three.server.put({
      ...body,
      _rev: broken.rev,
      _attachments: {
        'plan.svg': { content_type: 'image/svg+xml', data: btoa(PLAN.replace('ü', 'u')) },
      },
    })

    const opened = await on(three.deviceB).layouts.openDrawing(
      LAYOUT,
      fetchFrom(three.deviceB, three.server),
    )
    expect(opened.kind).toBe('local')
    expect(text(opened.kind === 'local' ? opened.drawing.plan : undefined)).toBe(
      PLAN.replace('ü', 'u'),
    )
  })

  it('says the drawing is missing when the server has none either', async () => {
    const drawing = (await three.server.get(DRAWING)) as { _rev: string }
    await three.server.remove(DRAWING, drawing._rev)

    const opened = await on(three.deviceB).layouts.openDrawing(
      LAYOUT,
      fetchFrom(three.deviceB, three.server),
    )
    expect(opened.kind).toBe('missing')
  })

  it('downloads every drawing not yet here, for offline use, in one pull', async () => {
    const second = documentId('layout', 'second-plan')
    await on(three.deviceA).layouts.create(newHead({ _id: second }), content())
    await syncOnce(three.deviceA, three.server)
    await routinePull(three.deviceB, three.server)
    const asked: string[][] = []
    const layouts = on(three.deviceB).layouts
    await layouts.openDrawing(LAYOUT, fetchFrom(three.deviceB, three.server))

    const left = await layouts.fetchDrawings(fetchFrom(three.deviceB, three.server, asked))

    // The one already here is not asked for again.
    expect(asked).toEqual([[drawingIdOf(second)]])
    expect(left).toEqual([])
    expect(await layouts.drawing(second)).toBeDefined()
  })

  it('deletes the server’s drawing too, from a device that never fetched it', async () => {
    // The routine pull never brings a drawing, so without a fetch there would be no revision
    // here to delete, and the server's drawing would stay live with nothing pointing at it.
    const asked: string[][] = []
    const layouts = on(three.deviceB).layouts
    const head = await layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')

    const removal = await layouts.remove(head, fetchFrom(three.deviceB, three.server, asked))

    expect(removal).toEqual({ kind: 'removed' })
    expect(asked).toEqual([[DRAWING]])
    await syncOnce(three.deviceB, three.server)
    expect(await stored(three.server, DRAWING)).toBeUndefined()
    expect(await stored(three.server, LAYOUT)).toBeUndefined()
  })

  it('refuses the deletion, writing nothing, when the drawing cannot be fetched', async () => {
    const writes: string[] = []
    const layouts = on(recording(three.deviceB, writes)).layouts
    const head = await layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')
    const failure = new Error('Failed to fetch')

    const removal = await layouts.remove(head, async () => {
      throw failure
    })

    // Deleting the head alone would strand the server's drawing for good.
    expect(removal).toEqual({ kind: 'unavailable', error: failure })
    expect(writes).toEqual([])
    expect(await stored(three.deviceB, LAYOUT)).toBeDefined()
  })

  it('deletes the head alone when the server has no drawing either', async () => {
    const drawing = (await three.server.get(DRAWING)) as { _rev: string }
    await three.server.remove(DRAWING, drawing._rev)
    const layouts = on(three.deviceB).layouts
    const head = await layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')

    const removal = await layouts.remove(head, fetchFrom(three.deviceB, three.server))

    expect(removal).toEqual({ kind: 'removed' })
    expect(await stored(three.deviceB, LAYOUT)).toBeUndefined()
  })

  it('names the layouts whose drawings are still not here after the pull', async () => {
    const left = await on(three.deviceB).layouts.fetchDrawings(async () => {})
    expect(left).toEqual([LAYOUT])
  })
})

describe('conflicts', () => {
  let three: Replicas
  let watches: Array<{ cancel(): void }>
  beforeEach(async () => {
    three = replicas()
    watches = []
    await on(three.deviceA).layouts.create(newHead(), content())
    await reconnect(three)
  })
  afterEach(() => {
    for (const watch of watches) watch.cancel()
  })

  /** Places one device on the head of each replica, offline, at different times. */
  async function placeOnBoth(): Promise<void> {
    for (const [database, device, at] of [
      [three.deviceA, LAMP, T1],
      [three.deviceB, SENSOR, T2],
    ] as const) {
      const layouts = on(database, at).layouts
      const head = await layouts.get(LAYOUT)
      if (head === undefined) throw new Error('no head')
      const { updatedAt: _, ...rest } = head
      await layouts.save({ ...rest, placements: { [device]: { x: 10, y: 20, at } } })
    }
  }

  it('merges two offline placement saves when the head is read', async () => {
    await placeOnBoth()
    await reconnect(three)

    const head = await on(three.deviceA).layouts.get(LAYOUT)

    expect(Object.keys(head?.placements ?? {}).sort()).toEqual([SENSOR, LAMP].sort())
    expect((await stored(three.deviceA, LAYOUT))?._conflicts).toBeUndefined()
  })

  it('merges a head conflict nobody has read, from the change feed', async () => {
    watches.push(on(three.deviceA).watchConflicts())
    await placeOnBoth()
    await reconnect(three)

    await eventually(async () => {
      expect((await stored(three.deviceA, LAYOUT))?._conflicts).toBeUndefined()
    })
    const placements = (await stored(three.deviceA, LAYOUT))?.placements as object
    expect(Object.keys(placements).sort()).toEqual([SENSOR, LAMP].sort())
  })

  it('merges past a revision nobody can read, keeping the readable one', async () => {
    const a = (await three.deviceA.get(LAYOUT)) as unknown as LayoutHead
    const b = (await three.deviceB.get(LAYOUT)) as unknown as LayoutHead
    await three.deviceA.put({ ...a, placements: { [LAMP]: { x: 1, y: 2, at: T1 } } })
    // A direct write, as any member's client could make: no viewBox at all.
    await three.deviceB.put({ ...b, viewBox: 'none', updatedAt: T2 })
    await reconnect(three)

    const head = await on(three.deviceB).layouts.get(LAYOUT)

    expect(head?.viewBox).toEqual([0, 0, 1200, 800])
    expect(Object.keys(head?.placements ?? {})).toEqual([LAMP])
  })

  it('leaves a head whose every revision is unreadable unreadable, without inventing one', async () => {
    const a = (await three.deviceA.get(LAYOUT)) as unknown as LayoutHead
    const b = (await three.deviceB.get(LAYOUT)) as unknown as LayoutHead
    await three.deviceA.put({ ...a, title: '' })
    await three.deviceB.put({ ...b, title: '', viewBox: 'none' })
    await reconnect(three)

    const layouts = on(three.deviceB).layouts
    expect(await layouts.get(LAYOUT)).toBeUndefined()
    expect((await layouts.list()).unreadable.map((entry) => entry._id)).toEqual([LAYOUT])
  })

  it('keeps the winning drawing and deletes the losers when the drawing is read', async () => {
    for (const [database, woven] of [
      [three.deviceA, '<svg id="a"/>'],
      [three.deviceB, '<svg id="b"/>'],
    ] as const) {
      const layouts = on(database, T2).layouts
      const drawing = await layouts.drawing(LAYOUT)
      if (drawing === undefined) throw new Error('no drawing')
      await layouts.saveWoven(drawing, bytes(woven), `sha256-${woven}`)
    }
    await reconnect(three)
    const winner = await stored(three.deviceA, DRAWING)
    expect(winner?._conflicts).toHaveLength(1)

    const drawing = await on(three.deviceA).layouts.drawing(LAYOUT)

    // CouchDB's winner, as it was: a conflict between two derived values has nothing to merge.
    expect(drawing?._rev).toBe(winner?._rev)
    expect(drawing?.wovenFrom).toBe(winner?.wovenFrom)
    expect(text(drawing?.plan)).toBe(PLAN)
    expect((await stored(three.deviceA, DRAWING))?._conflicts).toBeUndefined()
  })

  it('keeps the winning drawing from the change feed too', async () => {
    watches.push(on(three.deviceA).watchConflicts())
    const revisions: string[] = []
    for (const database of [three.deviceA, three.deviceB]) {
      const layouts = on(database, T2).layouts
      const drawing = await layouts.drawing(LAYOUT)
      if (drawing === undefined) throw new Error('no drawing')
      revisions.push(
        (await layouts.saveWoven(drawing, bytes('<svg/>'), `sha256-${database.name}`))._rev,
      )
    }
    // CouchDB's deterministic winner between two leaves of one generation: the larger revision.
    const winner = [...revisions].sort().at(-1)
    await reconnect(three)

    await eventually(async () => {
      expect((await stored(three.deviceA, DRAWING))?._conflicts).toBeUndefined()
    })
    // That winner, still live: not a loser promoted, and not the drawing deleted.
    expect((await stored(three.deviceA, DRAWING))?._rev).toBe(winner)
  })

  it('deletes every revision of a conflicted drawing, so no loser comes back as the drawing', async () => {
    for (const database of [three.deviceA, three.deviceB]) {
      const layouts = on(database, T2).layouts
      const drawing = await layouts.drawing(LAYOUT)
      if (drawing === undefined) throw new Error('no drawing')
      await layouts.saveWoven(drawing, bytes('<svg/>'), `sha256-${database.name}`)
    }
    await reconnect(three)
    expect((await stored(three.deviceA, DRAWING))?._conflicts).toHaveLength(1)
    const layouts = on(three.deviceA).layouts
    const head = await layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')

    await layouts.remove(head, noServer)

    // Deleting only the winner would promote the losing branch to winner: a live drawing again.
    expect(await stored(three.deviceA, DRAWING)).toBeUndefined()
  })

  it('deletes the server’s newer drawing too, when the one here is behind it', async () => {
    // The routine pull never brings drawings, so a copy fetched once falls behind the server
    // when another writer saves. Deleting only the local revisions would leave the server's live.
    const a = on(three.deviceA, T2).layouts
    const drawing = await a.drawing(LAYOUT)
    if (drawing === undefined) throw new Error('no drawing')
    await a.saveWoven(drawing, bytes('<svg id="newer"/>'), 'sha256-newer')
    await syncOnce(three.deviceA, three.server)
    const b = on(three.deviceB).layouts
    const head = await b.get(LAYOUT)
    if (head === undefined) throw new Error('no head')

    expect(await b.remove(head, fetchFrom(three.deviceB, three.server))).toEqual({
      kind: 'removed',
    })
    await syncOnce(three.deviceB, three.server)

    expect(await stored(three.server, DRAWING)).toBeUndefined()
  })

  it('keeps the drawing of a head that is live again when the clean-up runs', async () => {
    // The head's deletion arrived, but another device's revision of the head came back before
    // the clean-up ran: that layout is live, and its drawing must stay.
    expect(await stored(three.deviceA, LAYOUT)).toBeDefined()

    await on(three.deviceA).layouts.dropDrawing(LAYOUT)

    expect(await stored(three.deviceA, DRAWING)).toBeDefined()
  })

  it('deletes the local drawing when the head’s deletion arrives', async () => {
    // Device B has the drawing; device A deletes the layout. The routine pull brings B the
    // head's deletion and not the drawing's, so without the watcher B would keep a drawing
    // nothing can reach, for good.
    watches.push(on(three.deviceB).watchConflicts())
    const head = await on(three.deviceA).layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')
    await on(three.deviceA).layouts.remove(head, noServer)
    await syncOnce(three.deviceA, three.server)
    await routinePull(three.deviceB, three.server)
    expect(await stored(three.deviceB, LAYOUT)).toBeUndefined()

    await eventually(async () => {
      expect(await stored(three.deviceB, DRAWING)).toBeUndefined()
    })
  })

  it('drops the drawing of a head deleted before the watch started, by its sweep', async () => {
    // #457: the deletion replicated in while the app was closed, so no live feed ever reports
    // it. The sweep on start is the only thing left that can.
    const head = await on(three.deviceA).layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')
    await on(three.deviceA).layouts.remove(head, noServer)
    await syncOnce(three.deviceA, three.server)
    await routinePull(three.deviceB, three.server)
    expect(await stored(three.deviceB, DRAWING)).toBeDefined()

    watches.push(on(three.deviceB).watchConflicts())

    await eventually(async () => {
      expect(await stored(three.deviceB, DRAWING)).toBeUndefined()
    })
  })

  it('drops the drawing a locked project kept, once a watch starts unlocked', async () => {
    // The deletion arrives while the project is locked, and the locked watch leaves it alone
    // (every write is refused locked). The watch the unlock restarts sweeps it up.
    let state: KeyState | undefined = { kind: 'locked' }
    const repositories = projectRepositories(three.deviceB, fixedClock(T2), () => state)
    watches.push(repositories.watchConflicts())
    const head = await on(three.deviceA).layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')
    await on(three.deviceA).layouts.remove(head, noServer)
    await syncOnce(three.deviceA, three.server)
    await routinePull(three.deviceB, three.server)
    await new Promise((resume) => setTimeout(resume, 50))
    expect(await stored(three.deviceB, DRAWING)).toBeDefined()

    state = undefined
    watches.push(repositories.watchConflicts())

    await eventually(async () => {
      expect(await stored(three.deviceB, DRAWING)).toBeUndefined()
    })
  })

  it('reports a drawing that could not be dropped, rather than losing the failure', async () => {
    const failing = new Proxy(three.deviceB, {
      get(target, property, receiver): unknown {
        if (property === 'bulkDocs') {
          return async (documents: Array<{ _id: string }>, ...rest: unknown[]) =>
            documents.some((document) => document._id === DRAWING)
              ? [{ error: true, name: 'unknown_error', id: DRAWING }]
              : (target.bulkDocs as (...args: unknown[]) => Promise<unknown>)(documents, ...rest)
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const errors: unknown[] = []
    watches.push(on(failing).watchConflicts((error) => errors.push(error)))
    const head = await on(three.deviceA).layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')
    await on(three.deviceA).layouts.remove(head, noServer)
    await syncOnce(three.deviceA, three.server)
    await routinePull(three.deviceB, three.server)

    await eventually(async () => {
      expect(errors).toHaveLength(1)
    })
    expect(errors[0]).toBeInstanceOf(AggregateError)
  })

  it('leaves the drawing alone when the head’s deletion arrives in a locked project', async () => {
    const locked = projectRepositories(three.deviceB, fixedClock(T2), { kind: 'locked' })
    watches.push(locked.watchConflicts())
    const head = await on(three.deviceA).layouts.get(LAYOUT)
    if (head === undefined) throw new Error('no head')
    await on(three.deviceA).layouts.remove(head, noServer)
    await syncOnce(three.deviceA, three.server)
    await routinePull(three.deviceB, three.server)

    await new Promise((resume) => setTimeout(resume, 50))
    expect(await stored(three.deviceB, DRAWING)).toBeDefined()
  })
})
