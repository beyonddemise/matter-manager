import PouchDB from 'pouchdb-browser'
import { afterEach, describe, expect, it } from 'vitest'
import { generateDek, wrapDek } from '../../../src/domain/crypto/envelope.js'
import { projectKeyDocumentId } from '../../../src/domain/documents/keys.js'
import { documentId } from '../../../src/domain/index.js'
import { withDestroyLock } from '../../../src/ui/db/db-lock.js'
import { ensureDeviceKey } from '../../../src/ui/db/device-key.js'
import {
  forgetProject,
  openProject,
  PROJECT_DATABASE_NAME,
  rawDatabase,
  refreshProjectKeyState,
  removeLocalDatabases,
  useProjectDatabase,
} from '../../../src/ui/db/project-database.js'

/**
 * #457: the application runs the conflict watch (ADR 0010) on the project that is open, and only
 * there, and stops it whenever that database stops being the open one.
 *
 * Every conflict here is made the way replication makes one — two branches written with
 * `new_edits: false` — and nothing reads the device afterwards, so a merge that happens is the
 * watch's and not a read's. The negative cases each wait the same short while and then check
 * the conflict is still there; each has a positive control beside it, so "still conflicted"
 * means "the watch did not run" and not "the watch is slow".
 */

const DEVICE = documentId('device', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')
/** A second device, for a conflict after a positive control has used the first. */
const OTHER = documentId('device', '1f0e4d1a-0000-4000-8000-000000000001')
const AT = '2026-12-19T09:00:00.000Z'

const names: string[] = []
function uniqueName(prefix = 'project_watch'): string {
  const name = `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
  names.push(name)
  return name
}

afterEach(async () => {
  useProjectDatabase(PROJECT_DATABASE_NAME)
  for (const name of names.splice(0)) {
    forgetProject(name)
    await new PouchDB(name).destroy().catch(() => undefined)
  }
})

/** A device revision with one remark of its own. */
const branch = (id: string, rev: string, ancestors: readonly string[], remark: string) => ({
  _id: id,
  _rev: rev,
  _revisions: { start: ancestors.length + 1, ids: [rev.split('-')[1], ...ancestors] },
  type: 'device',
  name: 'Kitchen ceiling light',
  room: 'Ground Floor/Kitchen',
  manualCode: '34970112332',
  installedAt: '2026-08-19',
  addedAt: AT,
  disabled: false,
  updatedAt: AT,
  remarks:
    remark === ''
      ? []
      : [{ id: remark, text: remark, authorSub: 'sub', authorName: 'Ada', createdAt: AT }],
})

/** Writes a device and two conflicting edits of it, as replication would deliver them. */
async function replicateConflict(database: PouchDB.Database, id = DEVICE): Promise<void> {
  const root = 'a'.repeat(32)
  await database.bulkDocs(
    [
      branch(id, `1-${root}`, [], ''),
      branch(id, `2-${'b'.repeat(32)}`, [root], 'Replaced the batteries'),
      branch(id, `2-${'c'.repeat(32)}`, [root], 'Behind the panel'),
    ] as never,
    { new_edits: false },
  )
}

/** The device's stored state: its live conflicts and its remarks, read raw. */
async function stored(database: PouchDB.Database, id = DEVICE) {
  const document = (await database.get(id, { conflicts: true })) as unknown as {
    _conflicts?: string[]
    remarks: { text: string }[]
  }
  return {
    conflicts: document._conflicts?.length ?? 0,
    remarks: document.remarks.map((remark) => remark.text).sort(),
  }
}

const RESOLVED = { conflicts: 0, remarks: ['Behind the panel', 'Replaced the batteries'] }
const UNRESOLVED = { conflicts: 1, remarks: expect.any(Array) as unknown }

/** Long enough for a running watch to have merged, which the positive controls confirm. */
const settle = () => new Promise((resume) => setTimeout(resume, 300))

async function eventually(check: () => Promise<void>): Promise<void> {
  await expect.poll(async () => check().then(() => true), { timeout: 5000 }).toBe(true)
}

describe('the open project', () => {
  it('resolves a conflict replicated in, without anything reading the device', async () => {
    const name = uniqueName()
    useProjectDatabase(name)
    const database = rawDatabase(name)

    await replicateConflict(database)

    await eventually(async () => {
      expect(await stored(database)).toEqual(RESOLVED)
    })
  })

  it('sweeps the conflicts that were there before it was opened', async () => {
    const name = uniqueName()
    // Opened while another project is the current one: no watch, and the conflict waits.
    const database = rawDatabase(name)
    await replicateConflict(database)
    await settle()
    expect(await stored(database)).toEqual(UNRESOLVED)

    useProjectDatabase(name)

    await eventually(async () => {
      expect(await stored(database)).toEqual(RESOLVED)
    })
  })
})

describe('stopping', () => {
  it('stops the old project’s watch on a switch, and starts the new one’s', async () => {
    const first = uniqueName()
    const second = uniqueName()
    // The second is already open, as a project switched back to is: the switch itself has to
    // move the watch, with no first open to do it.
    const current = rawDatabase(second)
    useProjectDatabase(first)
    const old = rawDatabase(first)
    useProjectDatabase(second)

    await replicateConflict(old)
    await replicateConflict(current)

    await eventually(async () => {
      expect(await stored(current)).toEqual(RESOLVED)
    })
    await settle()
    expect(await stored(old)).toEqual(UNRESOLVED)
  })

  it('stops when the project’s handle is forgotten, as a destroy does', async () => {
    const name = uniqueName()
    useProjectDatabase(name)
    const database = rawDatabase(name)
    // The positive control: the watch is running before the handle is forgotten.
    await replicateConflict(database)
    await eventually(async () => {
      expect(await stored(database)).toEqual(RESOLVED)
    })

    forgetProject(name)
    await replicateConflict(database, OTHER)
    await settle()

    expect(await stored(database, OTHER)).toEqual(UNRESOLVED)
  })

  it('stops on sign-out', async () => {
    const name = uniqueName()
    useProjectDatabase(name)
    const database = rawDatabase(name)
    await replicateConflict(database)
    await eventually(async () => {
      expect(await stored(database)).toEqual(RESOLVED)
    })

    // The databases are kept, so what the watch would have done to this one is visible.
    await removeLocalDatabases({}, async () => {})
    await replicateConflict(database, OTHER)
    await settle()

    expect(await stored(database, OTHER)).toEqual(UNRESOLVED)
  })

  it('waits for a destroy holding the lock before it writes', async () => {
    // The watch's writes go through the handle's `bulkDocs`, which takes the database's shared
    // Web Lock (`db-lock.ts`), so a resolution ready while a destroy holds the exclusive lock
    // waits for it — and after a real destroy fails against the dead handle, rather than landing
    // in a database that was just verified and removed.
    const name = uniqueName()
    useProjectDatabase(name)
    const database = rawDatabase(name)

    await withDestroyLock(name, async () => {
      // A second handle, uncoordinated, so the conflict lands without waiting on the lock held
      // here; the watch sees it through PouchDB's shared change notification.
      await replicateConflict(new PouchDB(name))
      await settle()
      expect(await stored(database)).toEqual(UNRESOLVED)
    })

    await eventually(async () => {
      expect(await stored(database)).toEqual(RESOLVED)
    })
  })
})

describe('a project this device may not resolve', () => {
  it('writes nothing in a project the reader may only read, and sweeps once it may write', async () => {
    const name = uniqueName()
    useProjectDatabase(name, false)
    const database = rawDatabase(name)

    await replicateConflict(database)
    await settle()
    expect(await stored(database)).toEqual(UNRESOLVED)

    useProjectDatabase(name, true)
    await eventually(async () => {
      expect(await stored(database)).toEqual(RESOLVED)
    })
  })

  it('writes nothing while locked, and sweeps when the key state changes', async () => {
    const device = await ensureDeviceKey()
    const dek = await generateDek()
    const name = uniqueName()
    const kid = 'f'.repeat(64)
    const database = rawDatabase(name)
    // Wrapped for another device only: this one resolves the project as locked.
    await database.put({
      _id: projectKeyDocumentId(kid),
      type: 'projectKey',
      kid,
      alg: 'RSA-OAEP-256',
      wrapped: 'AAAA',
      createdAt: AT,
    })
    useProjectDatabase(name)
    await openProject(name).devices.list()

    await replicateConflict(database)
    await settle()
    expect(await stored(database)).toEqual(UNRESOLVED)

    // This device's wrap arrives, as escrow recovery delivers it: locked becomes unlocked, and
    // the refresh restarts the watch, whose sweep finds what the locked one left.
    await database.put({
      _id: projectKeyDocumentId(device.kid),
      type: 'projectKey',
      kid: device.kid,
      alg: 'RSA-OAEP-256',
      wrapped: await wrapDek(dek, device.publicKeySpki),
      createdAt: AT,
    })
    refreshProjectKeyState(name)

    await eventually(async () => {
      expect(await stored(database)).toEqual(RESOLVED)
    })
  })
})

describe('a key refresh', () => {
  /** Resolves once the browser has been idle, which is when the app starts a watch. */
  const idle = () =>
    new Promise<void>((resolve) => {
      requestIdleCallback(() => resolve(), { timeout: 2000 })
    })

  it('does not sweep again when the key state did not change', async () => {
    // Review of #457: every inbound `key:*` document refreshes the key state, and a restart on
    // each one re-ran the whole sweep on a project that was never locked.
    //
    // Counted as sweeps (`style: 'all_docs'`, which only the sweep asks for), from the handle's
    // first call, and only after the first watch is fully started. A conflict reads resolved
    // while the first sweep is still finishing, before it opens its live feed, and that live
    // feed (and PouchDB's own reads behind it) is not a second sweep: counting every `changes`
    // call from the moment the conflict resolved made this test depend on which came first.
    const name = uniqueName()
    useProjectDatabase(name)
    const database = rawDatabase(name)
    const feeds: { readonly live?: boolean; readonly style?: string }[] = []
    const changes = database.changes.bind(database)
    database.changes = ((options?: { live?: boolean; style?: string }) => {
      feeds.push(options ?? {})
      return changes(options as never)
    }) as typeof database.changes
    const sweeps = () => feeds.filter((options) => options.style === 'all_docs').length

    try {
      await replicateConflict(database)
      await eventually(async () => {
        expect(await stored(database)).toEqual(RESOLVED)
        expect(feeds.some((options) => options.live === true)).toBe(true)
      })
      const before = sweeps()
      expect(before).toBeGreaterThan(0)

      refreshProjectKeyState(name)
      // Long enough for the refresh's key-state resolution to settle and for a restarted
      // watch, which starts when the browser is idle, to have issued its first sweep read.
      await settle()
      await idle()
      await idle()
      expect(sweeps()).toBe(before)
    } finally {
      database.changes = changes
    }
  })
})
