/**
 * Gives every browser test file IndexedDB of its own (#372).
 *
 * Listed in `setupFiles` for the `ui` and `ui-west` projects, so it runs at the start of every
 * browser test file, before the file imports anything that opens a database. Vitest loads each
 * file into a fresh page, but IndexedDB belongs to the origin and outlives the page: without this,
 * a device one file wrote into `project_local` was still in the next file's device list, and a
 * test downstream failed or passed by file order alone (#369).
 *
 * Why `PouchDB.prefix` rather than a name injected into `project-database.ts`: the prefix is
 * where PouchDB itself turns a database name into an IndexedDB name, so it reaches *every*
 * local database the file opens, the application's and the test's own alike. A test that opens
 * `new PouchDB('mm-local')` to check what sign-out left still sees the same store the
 * application wrote, and no test has to remember anything. Isolation lives in the structure, not
 * in each test's cleanup.
 *
 * `mm-keys`, the device key store, is plain IndexedDB and stays shared on purpose: minting the
 * RSA key is slow, and `mintDeviceKeyUpFront` pays for it once per file.
 */
import PouchDB from 'pouchdb-browser'

/**
 * The slice of PouchDB's constructor this file writes. `prefix` is a real static (`'_pouch_'` by
 * default, read by every local adapter at construction) that `@types/pouchdb` does not declare.
 */
const pouchStatics = PouchDB as unknown as { prefix: string }

pouchStatics.prefix = `_pouch_${crypto.randomUUID()}_`
