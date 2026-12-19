import PouchDB from 'pouchdb-browser'
import { afterEach, describe, expect, it } from 'vitest'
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
const branch = (rev: string, ancestors: readonly string[], remark: string) => ({
  _id: DEVICE,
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
async function replicateConflict(database: PouchDB.Database): Promise<void> {
  const root = 'a'.repeat(32)
  await database.bulkDocs(
    [
      branch(`1-${root}`, [], ''),
      branch(`2-${'b'.repeat(32)}`, [root], 'Replaced the batteries'),
      branch(`2-${'c'.repeat(32)}`, [root], 'Behind the panel'),
    ] as never,
    { new_edits: false },
  )
}

/** The device's stored state: its live conflicts and its remarks, read raw. */
async function stored(database: PouchDB.Database) {
  const document = (await database.get(DEVICE, { conflicts: true })) as unknown as {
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

    forgetProject(name)
    await replicateConflict(database)
    await settle()

    expect(await stored(database)).toEqual(UNRESOLVED)
  })

  it('stops on sign-out', async () => {
    const name = uniqueName()
    useProjectDatabase(name)
    const database = rawDatabase(name)

    // The databases are kept, so what the watch would have done to this one is visible.
    await removeLocalDatabases({}, async () => {})
    await replicateConflict(database)
    await settle()

    expect(await stored(database)).toEqual(UNRESOLVED)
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
    await ensureDeviceKey()
    const name = uniqueName()
    const kid = 'f'.repeat(64)
    const database = rawDatabase(name)
    // Wrapped for another device only: this one resolves the project as locked.
    const { rev } = await database.put({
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

    // Not a real unlock (that is escrow's, `key-recovery.browser.test.ts`): the wrap goes, so
    // the project resolves as plaintext, which is enough to show the refresh restarts the watch
    // and its sweep finds what the locked one left.
    await database.remove(projectKeyDocumentId(kid), rev)
    refreshProjectKeyState(name)

    await eventually(async () => {
      expect(await stored(database)).toEqual(RESOLVED)
    })
  })
})
