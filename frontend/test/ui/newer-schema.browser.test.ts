import '@awesome.me/webawesome-pro/dist/components/page/page.js'
import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import { fixture, fixtureCleanup, html, waitUntil } from '@open-wc/testing-helpers'
import PouchDB from 'pouchdb-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectNeedsUpdateError } from '../../src/data/index.js'
import { documentId, SCHEMA_VERSION, schemaMarker } from '../../src/domain/index.js'
import '../../src/ui/app-shell.js'
import {
  checkProjectSchema,
  currentProjectDatabaseName,
  projectDatabase,
  rawDatabase,
  recheckSchemaOnInboundMarkers,
} from '../../src/ui/db/project-database.js'
import {
  destroyProjectStores,
  isolatedProjectStore,
  mintDeviceKeyUpFront,
} from './support/project-store.js'

mintDeviceKeyUpFront()

/** A marker no build of this version knows: written by some newer client. */
const NEWER = schemaMarker(SCHEMA_VERSION + 1)

/** The database the views read, which this file has to itself (#372). */
const views = () => rawDatabase(currentProjectDatabaseName())

async function shell(reloadPage = () => {}): Promise<HTMLElement> {
  return fixture<HTMLElement>(
    html`<app-shell .projectStore=${isolatedProjectStore()} .reloadPage=${reloadPage}></app-shell>`,
  )
}

const notice = (shell: HTMLElement) => shell.querySelector('[data-newer-schema]')
const addButton = (shell: HTMLElement) => shell.querySelector('[data-add-device]')

beforeEach(() => {
  window.location.hash = '#/devices'
})

afterEach(async () => {
  fixtureCleanup()
  window.location.hash = ''
  const marker = await views()
    .get(NEWER._id)
    .catch(() => undefined)
  if (marker !== undefined) await views().remove(marker)
  await checkProjectSchema(currentProjectDatabaseName())
  await destroyProjectStores()
})

describe('a project written by a newer build (#373)', () => {
  it('says why it cannot be changed, offers the update, and writes nothing', async () => {
    // On disk before the application opens the project: through a handle of the test's own.
    const onDisk = new PouchDB(currentProjectDatabaseName())
    await onDisk.put(NEWER)
    await onDisk.close()
    const reloadPage = vi.fn()
    const element = await shell(reloadPage)
    await waitUntil(() => notice(element) !== null, 'the shell never said the project is newer')
    await waitUntil(() => element.querySelector('device-list-view') !== null, 'no device list')

    expect(notice(element)?.textContent).toContain('newer version of Matter Manager')
    expect(addButton(element)).toBeNull()

    // Nothing the reader could still try writes: the repositories refuse it themselves.
    const before = (await views().info()).update_seq
    await expect(
      projectDatabase().devices.save({
        _id: documentId('device', crypto.randomUUID()),
        type: 'device',
        name: 'Lamp',
        room: 'Hall',
        addedAt: '2026-12-16T09:00:00.000Z',
        installedAt: '2026-12-16',
        disabled: false,
        remarks: [],
      } as never),
    ).rejects.toBeInstanceOf(ProjectNeedsUpdateError)
    expect((await views().info()).update_seq).toBe(before)

    element.querySelector<HTMLElement>('[data-update-for-schema]')?.click()
    expect(reloadPage).toHaveBeenCalledOnce()
  })

  it('turns read-only the moment replication delivers a newer marker', async () => {
    const element = await shell()
    await waitUntil(() => addButton(element) !== null, 'the project never offered Add')
    expect(notice(element)).toBeNull()

    await views().put(NEWER)
    recheckSchemaOnInboundMarkers(currentProjectDatabaseName(), [NEWER._id])

    await waitUntil(() => notice(element) !== null, 'the marker never reached the shell')
    await waitUntil(() => addButton(element) === null, 'Add was still offered')
  })
})
