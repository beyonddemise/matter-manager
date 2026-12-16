import { describe, expect, it } from 'vitest'
import { PROJECT_DATABASE_NAME, rawDatabase } from '../../../src/ui/db/project-database.js'
import { PROBE_ID, probe } from './probe.js'

/**
 * One half of a pair with `first.browser.test.ts` (#372). Each writes a document into the
 * project database the views use and leaves it there; each first checks that the other's is not
 * visible. Whichever file runs second would find the first one's document if browser test files
 * shared a database, so the pair fails in either order unless isolation holds.
 */
describe('browser test isolation (second file)', () => {
  it('does not see what another test file left in the project database', async () => {
    const database = rawDatabase(PROJECT_DATABASE_NAME)
    await expect(database.get(PROBE_ID)).rejects.toMatchObject({ status: 404 })
    await database.put(probe('second'))
  })
})
