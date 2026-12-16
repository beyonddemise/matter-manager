import PouchDB from 'pouchdb-browser'
import { beforeAll } from 'vitest'
import { localCache } from '../../../src/data/index.js'
import { ensureDeviceKey } from '../../../src/ui/db/device-key.js'
import type { LocalProjectDependencies } from '../../../src/ui/local-projects.js'

let counter = 0
const created: PouchDB.Database[] = []

/**
 * A local index and project databases of the test's own, for the shell's `projectStore` seam.
 *
 * The shell adopts the first-run catalogue and reads the index on every mount; without this, a
 * shell test would write a `project` document into the file's `project_local` and list it in the
 * file's `mm-local`, and the next test in the same file to read either would find it. Files are
 * already kept apart by `isolate-databases.ts` (#372); this keeps the tests within a file apart.
 * Names are unique per call, because PouchDB caches handles by name.
 */
export function isolatedProjectStore(): LocalProjectDependencies {
  counter += 1
  const prefix = `shell-test-${counter}-${Date.now()}`
  const cacheDatabase = new PouchDB(`${prefix}-mm-local`)
  created.push(cacheDatabase)
  const cache = localCache(cacheDatabase)
  const opened = new Map<string, PouchDB.Database>()
  return {
    cache: () => cache,
    account: async () => (await cache.readProfile().catch(() => undefined))?.sub,
    // Signed out unless a test says otherwise: the shell's sessions here are stubs that store no
    // refresh token, and a store that claimed one would filter listings no test asked to filter.
    signedIn: async () => false,
    database: (dbName) => {
      let database = opened.get(dbName)
      if (database === undefined) {
        database = new PouchDB(`${prefix}-${dbName}`)
        opened.set(dbName, database)
        created.push(database)
      }
      return database
    },
    forget: (dbName) => void opened.delete(dbName),
    uuid: () => crypto.randomUUID(),
    now: () => '2026-10-03T08:00:00.000Z',
  }
}

/**
 * Mints this browser's device key once, before any test in the calling file mounts the shell.
 * Call it at the top level of every file that mounts `<app-shell>` with {@link isolatedProjectStore}.
 *
 * Why: every shell mount adopts the first-run catalogue, and since #331 adoption keys it — which
 * on a fresh browser profile first generates the RSA-3072 device key. That keygen is heavy-tailed
 * (seconds on a contended CI core), runs in the background of whichever test mounted first, and
 * lands inside some later test's short `waitUntil` budget: #332's shell-projects timeout and the
 * sign-in "replication never set" one. Keying is not what those files test
 * (`local-projects.browser.test.ts` does), so the cost is paid up front, with the real key,
 * rather than faked or hidden behind a longer timeout. Per file, not once per run: test files do
 * not share an order, and `device-key.browser.test.ts` deletes the key store on purpose.
 */
export function mintDeviceKeyUpFront(): void {
  beforeAll(async () => {
    await ensureDeviceKey()
  })
}

/** Destroys every database the stores above created. For an `afterEach`. */
export async function destroyProjectStores(): Promise<void> {
  await Promise.all(created.splice(0).map((database) => database.destroy().catch(() => {})))
}
