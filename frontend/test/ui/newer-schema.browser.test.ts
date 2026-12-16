import '@awesome.me/webawesome-pro/dist/components/page/page.js'
import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/input/input.js'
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
import type { AddDeviceView } from '../../src/ui/views/add-device.js'
import {
  destroyProjectStores,
  isolatedProjectStore,
  mintDeviceKeyUpFront,
} from './support/project-store.js'
import { openGate } from './support/startup-gate.js'

mintDeviceKeyUpFront()

/** A marker no build of this version knows: written by some newer client. */
const NEWER = schemaMarker(SCHEMA_VERSION + 1)

/** The database the views read, which this file has to itself (#372). */
const views = () => rawDatabase(currentProjectDatabaseName())

async function shell(reloadPage = () => {}): Promise<HTMLElement> {
  return fixture<HTMLElement>(
    html`<app-shell
      .gate=${openGate()}
      .projectStore=${isolatedProjectStore()}
      .reloadPage=${reloadPage}
    ></app-shell>`,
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
    // The list drops Add on its own re-read, which follows the notice by a render.
    await waitUntil(() => addButton(element) === null, 'Add was still offered')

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

  it('keeps what a form holds when the marker arrives mid-entry, and says why it cannot save', async () => {
    window.location.hash = '#/devices/new'
    const element = await shell()
    await waitUntil(() => element.querySelector('add-device-view') !== null, 'no form')
    const add = element.querySelector('add-device-view') as AddDeviceView
    await add.updateComplete
    const credential = () =>
      (add.querySelector('[data-field="credential"]') as unknown as { value: string }).value
    ;(add.querySelector('[data-field="credential"]') as unknown as { value: string }).value =
      'MT:Y.K9042C00KA0648G00'

    await views().put(NEWER)
    recheckSchemaOnInboundMarkers(currentProjectDatabaseName(), [NEWER._id])
    await waitUntil(() => notice(element) !== null, 'the marker never reached the shell')

    // The same form, still holding the code: a marker is not a project switch.
    expect(element.querySelector('add-device-view')).toBe(add)
    expect(window.location.hash).toBe('#/devices/new')
    expect(credential()).toBe('MT:Y.K9042C00KA0648G00')

    const before = (await views().info()).update_seq
    add.querySelector<HTMLElement>('[data-save-draft]')?.click()
    await waitUntil(
      () => add.querySelector('[data-save-needs-update]') !== null,
      'the refusal never said to update',
    )
    expect(add.querySelector('[data-save-failed]')).toBeNull()
    expect(credential()).toBe('MT:Y.K9042C00KA0648G00')
    expect((await views().info()).update_seq).toBe(before)
  })
})
