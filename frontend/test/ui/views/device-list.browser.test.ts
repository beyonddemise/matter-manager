import '@awesome.me/webawesome-pro/dist/components/badge/badge.js'
import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/checkbox/checkbox.js'
import '@awesome.me/webawesome-pro/dist/components/checkbox-group/checkbox-group.js'
import '@awesome.me/webawesome-pro/dist/components/popover/popover.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/dialog/dialog.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown/dropdown.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown-item/dropdown-item.js'
import '@awesome.me/webawesome-pro/dist/components/option/option.js'
import '@awesome.me/webawesome-pro/dist/components/select/select.js'
import '@awesome.me/webawesome-pro/dist/components/input/input.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, fixtureCleanup, html, waitUntil } from '@open-wc/testing-helpers'
import { PDFDocument } from 'pdf-lib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import {
  BROTHER_DK11209,
  type DeviceDocument,
  LABEL_STOCKS,
  MM,
  type StoredDevice,
  TEST_VENDOR_NAME,
  type Unsaved,
} from '../../../src/domain/index.js'
import { PROJECT_CHANGED, PROJECT_DATA_CHANGED } from '../../../src/ui/current-project.js'
import { activateLocale } from '../../../src/ui/i18n/localization.js'
import type { DeviceListView } from '../../../src/ui/views/device-list.js'
import '../../../src/ui/views/device-list.js'
import { extractText } from '../pdf/text-extraction.js'
import { browserDatabase, type TestDatabase } from '../support/browser-database.js'
import { lockedDatabase } from '../support/locked-database.js'

let database: TestDatabase

beforeEach(() => {
  database = browserDatabase()
})

afterEach(async () => {
  await database.destroy()
  // The list writes its filters into the address (#394, #428); the next test starts unfiltered.
  history.replaceState(null, '', window.location.pathname + window.location.search)
})

const device = (
  id: string,
  name: string,
  room: string,
  extra: Partial<DeviceDocument> = {},
): Unsaved<DeviceDocument> => ({
  _id: id,
  type: 'device',
  name,
  room,
  manualCode: '34970112332',
  installedAt: '2026-08-26',
  addedAt: '2026-08-26T09:00:00.000Z',
  disabled: false,
  remarks: [],
  ...extra,
})

/** The list, waited past its first read. */
async function list(): Promise<DeviceListView> {
  await Promise.all([
    customElements.whenDefined('wa-input'),
    customElements.whenDefined('wa-checkbox'),
  ])
  const element = (await fixture(
    html`<device-list-view .repositories=${database.repositories}></device-list-view>`,
  )) as DeviceListView
  await waitUntil(() => element.loaded, 'the device list never finished its first read')
  await element.updateComplete
  return element
}

/** Types into the search box the way a user does: set the value, then let it report. */
async function search(element: DeviceListView, query: string): Promise<void> {
  const box = element.querySelector('[data-search]') as HTMLElement & { value?: string }
  box.value = query
  box.dispatchEvent(new Event('input', { bubbles: true }))
  await element.updateComplete
}

async function showDisabled(element: DeviceListView): Promise<void> {
  const toggle = element.querySelector('[data-include-disabled]') as HTMLElement & {
    checked?: boolean
  }
  toggle.checked = true
  toggle.dispatchEvent(new Event('change', { bubbles: true }))
  await element.updateComplete
}

/** Room headings, in the order they are rendered. */
const roomsShown = (element: DeviceListView) =>
  [...element.querySelectorAll('[data-room]')].map((node) => node.getAttribute('data-room'))

/** Device ids, in the order they are rendered. */
const shown = (element: DeviceListView) =>
  [...element.querySelectorAll('[data-device-id]')].map((node) =>
    node.getAttribute('data-device-id'),
  )

async function seed(): Promise<void> {
  const { devices } = database.repositories
  await devices.save(
    device('device:ceiling', 'Ceiling light', 'Ground Floor/Kitchen', { serial: 'SN-000123' }),
  )
  await devices.save(device('device:extractor', 'Extractor', 'Ground Floor/Kitchen'))
  await devices.save(device('device:mirror', 'Mirror light', 'First Floor/Bathroom'))
  await devices.save(device('device:old', 'Old sensor', 'First Floor/Bathroom', { disabled: true }))
}

describe('when the catalogue cannot be read', () => {
  /** Repositories whose reads reject, the way a storage failure arrives. */
  const failing = () =>
    ({
      devices: { list: async () => Promise.reject(new Error('indexed_db_went_bad')) },
    }) as never

  it('says so rather than showing an empty catalogue', async () => {
    // **The state that did not exist.** `loaded` distinguishes "you have no devices" from "we
    // have not looked yet"; a rejected read left it false forever, so the page rendered its
    // header, its search box and nothing else — indistinguishable from a broken application,
    // and shown to somebody standing in a basement in front of the device they came to look up.
    const element = (await fixture(
      html`<device-list-view .repositories=${failing()}></device-list-view>`,
    )) as DeviceListView
    await waitUntil(() => element.failed, 'the read never reported a failure')
    await element.updateComplete

    expect(element.querySelector('[data-read-failed]')).not.toBeNull()
  })

  it('does not claim the catalogue is empty', async () => {
    // The worst possible message here: this application's entire promise is that a device
    // recorded is a device kept, and "no devices yet" says the opposite of what happened.
    const element = (await fixture(
      html`<device-list-view .repositories=${failing()}></device-list-view>`,
    )) as DeviceListView
    await waitUntil(() => element.failed, 'the read never reported a failure')
    await element.updateComplete

    expect(element.textContent).not.toContain('No devices yet')
  })

  it('is not left in the "not looked yet" state', async () => {
    const element = (await fixture(
      html`<device-list-view .repositories=${failing()}></device-list-view>`,
    )) as DeviceListView
    await waitUntil(() => element.failed, 'the read never reported a failure')

    expect(element.loaded).toBe(false)
    expect(element.failed).toBe(true)
  })

  it('reports nothing when the read works', async () => {
    // The positive control. Without it, a view that rendered the failure permanently would
    // pass every case above.
    const element = await list()

    expect(element.failed).toBe(false)
    expect(element.querySelector('[data-read-failed]')).toBeNull()
  })
})

describe('grouping', () => {
  it('groups by room path and counts what is in each', async () => {
    await seed()
    const element = await list()

    expect(roomsShown(element)).toEqual(['First Floor/Bathroom', 'Ground Floor/Kitchen'])

    const counts = [...element.querySelectorAll('[data-room]')].map(
      (section) => section.querySelectorAll('[data-device-id]').length,
    )
    expect(counts).toEqual([1, 2])
    // The count is on screen, not merely implied by the number of rows.
    expect(element.querySelector('[data-room] wa-badge')?.textContent?.trim()).toBe('1')
  })

  it('names the group for devices with no room, rather than leaving it blank', async () => {
    // Only a document from before ADR 0021 has no `room`; it renders rather than crashing.
    await database.repositories.devices.save(device('device:orphan', 'Orphan', ''))
    const element = await list()

    expect(element.querySelector('[data-room=""] h2')?.textContent?.trim()).toBe('Without a room')
    expect(shown(element)).toEqual(['device:orphan'])
  })

  it('says so when there is nothing at all', async () => {
    const element = await list()
    expect(element.textContent).toContain('No devices')
  })
})

/**
 * #242: a sub-room follows its parent directly and its heading is a breadcrumb,
 * `Attic › Studio`, with the parents quiet and the room itself emphasised.
 */
describe('sub-rooms', () => {
  async function seedAttic(): Promise<void> {
    const { devices } = database.repositories
    await devices.save(device('device:attic', 'Roof sensor', 'Attic'))
    await devices.save(device('device:studio', 'Desk lamp', 'Attic/Studio'))
    await devices.save(device('device:bedroom', 'Bedside lamp', 'Attic Bedroom'))
    await devices.save(device('device:kitchen', 'Oven plug', 'Ground Floor/Kitchen'))
    await devices.save(device('device:pantry', 'Fridge plug', 'Ground Floor/Kitchen/Pantry'))
  }

  /** The heading of the group for `path`. */
  const heading = (element: DeviceListView, path: string) =>
    element.querySelector(`[data-room="${path}"] h2`) as HTMLHeadingElement

  it('puts a sub-room straight after its parent', async () => {
    await seedAttic()
    const element = await list()

    expect(roomsShown(element)).toEqual([
      'Attic',
      'Attic/Studio',
      'Attic Bedroom',
      'Ground Floor/Kitchen',
      'Ground Floor/Kitchen/Pantry',
    ])
  })

  it('shows the full path as a breadcrumb, the room itself emphasised', async () => {
    await seedAttic()
    const element = await list()
    const studio = heading(element, 'Attic/Studio')

    // Parents quiet, the room's own segment last and emphasised.
    expect(
      [...studio.querySelectorAll('[data-room-parent]')].map((node) => node.textContent),
    ).toEqual(['Attic'])
    expect(studio.querySelector('[data-room-own]')?.textContent).toBe('Studio')
    // What a sighted reader sees: the angle, not the slash the path is stored with.
    const visible = [
      ...studio.querySelectorAll('[data-room-parent], [aria-hidden], [data-room-own]'),
    ]
      .map((node) => node.textContent)
      .join(' ')
    expect(visible).toBe('Attic › Studio')

    const pantry = heading(element, 'Ground Floor/Kitchen/Pantry')
    expect(
      [...pantry.querySelectorAll('[data-room-parent]')].map((node) => node.textContent),
    ).toEqual(['Ground Floor', 'Kitchen'])
    expect(pantry.querySelector('[data-room-own]')?.textContent).toBe('Pantry')
  })

  it('reads the path as a place to a screen reader, with the angle hidden', async () => {
    await seedAttic()
    const element = await list()

    // The `›` is decoration; a screen reader hears a place, `Attic, Studio` (#248): a comma
    // reads as a pause at every punctuation level, where a slash was read out or skipped.
    const separators = [...heading(element, 'Attic/Studio').querySelectorAll('[aria-hidden]')]
    expect(separators.map((node) => [node.textContent, node.getAttribute('aria-hidden')])).toEqual([
      ['›', 'true'],
    ])
    // Scoped to this list: fixtures from earlier tests can still be in the document.
    const view = page.elementLocator(element)
    await expect
      .element(view.getByRole('heading', { level: 2, name: 'Attic, Studio', exact: true }))
      .toBeInTheDocument()
    await expect
      .element(
        view.getByRole('heading', { level: 2, name: 'Ground Floor, Kitchen, Pantry', exact: true }),
      )
      .toBeInTheDocument()
    await expect
      .element(view.getByRole('heading', { level: 2, name: 'Attic', exact: true }))
      .toBeInTheDocument()
  })

  /** What assistive technology reads for `node`: its text without the `aria-hidden` parts. */
  const spokenRaw = (node: Element): string =>
    [...node.childNodes]
      .map((child) => {
        if (child.nodeType === Node.TEXT_NODE) return child.textContent ?? ''
        if (child instanceof Element && child.getAttribute('aria-hidden') !== 'true')
          return spokenRaw(child)
        return ''
      })
      .join('')
  // Collapsed once, at the top: trimming each level would eat the space after a hidden comma.
  const spoken = (node: Element): string => spokenRaw(node).replace(/\s+/g, ' ').trim()

  /** The export items under the heading for `path`: what each exports, and what it says. */
  const exportItems = (element: DeviceListView, path: string) =>
    [...element.querySelectorAll(`[data-room="${path}"] wa-dropdown-item[data-export-room]`)].map(
      (item) => [item.getAttribute('data-export-room'), spoken(item)],
    )

  it('keeps a single button on a top-level heading, saying whether sub-rooms go with it', async () => {
    await seedAttic()
    const element = await list()

    // `Attic` has `Attic/Studio` below it, so its export takes both and says so.
    const attic = element.querySelector('[data-room="Attic"] wa-button[data-export-room]')
    expect(attic?.getAttribute('data-export-room')).toBe('Attic')
    expect(spoken(attic as Element)).toBe('Export this room and its sub-rooms')
    expect(element.querySelector('[data-room="Attic"] wa-dropdown')).toBeNull()

    // `Attic Bedroom` has nothing below it; `Attic` is not its parent.
    const bedroom = element.querySelector('[data-room="Attic Bedroom"] [data-export-room]')
    expect(spoken(bedroom as Element)).toBe('Export this room')
  })

  it('offers a sub-room, then each level above it, from a menu', async () => {
    await seedAttic()
    const element = await list()

    // Ground Floor holds no devices itself and so has no heading; this menu is the only way
    // to export it, and each item says exactly what it takes.
    expect(exportItems(element, 'Ground Floor/Kitchen/Pantry')).toEqual([
      ['Ground Floor/Kitchen/Pantry', 'Ground Floor, Kitchen, Pantry'],
      ['Ground Floor/Kitchen', 'Ground Floor, Kitchen, and its sub-rooms'],
      ['Ground Floor', 'Ground Floor, and its sub-rooms'],
    ])
    // The room itself, when it has sub-rooms, says that they come too.
    expect(exportItems(element, 'Ground Floor/Kitchen')).toEqual([
      ['Ground Floor/Kitchen', 'Ground Floor, Kitchen, and its sub-rooms'],
      ['Ground Floor', 'Ground Floor, and its sub-rooms'],
    ])
    expect(exportItems(element, 'Attic/Studio')).toEqual([
      ['Attic/Studio', 'Attic, Studio'],
      ['Attic', 'Attic, and its sub-rooms'],
    ])
    // Visibly, the items read as the heading does.
    const item = element.querySelector(
      '[data-room="Attic/Studio"] wa-dropdown-item[data-export-room="Attic"]',
    )
    expect(item?.textContent?.replace(/\s+/g, ' ').trim()).toContain('Attic, and its sub-rooms')
  })

  it('says "samt Unterräumen" after the room in German, so it is not read as another room', async () => {
    await seedAttic()
    await activateLocale('de')
    try {
      const element = await list()
      expect(exportItems(element, 'Attic/Studio')[1]).toEqual(['Attic', 'Attic samt Unterräumen'])
    } finally {
      await activateLocale('en')
    }
  })

  it('exports a parent with all its sub-rooms from a sub-room menu', async () => {
    await seedAttic()
    const saved: Uint8Array[] = []
    const element = await list()
    ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
      saved.push(bytes)

    ;(
      element.querySelector(
        '[data-room="Ground Floor/Kitchen/Pantry"] wa-dropdown-item[data-export-room="Ground Floor"]',
      ) as HTMLElement
    ).click()
    await waitUntil(() => saved.length === 1, 'the room export never finished', { timeout: 10000 })

    const lines = await extractText(saved[0] as Uint8Array)
    expect(lines).toContain('Ground Floor › Kitchen')
    expect(lines).toContain('Ground Floor › Kitchen › Pantry')
    expect(lines.indexOf('Ground Floor › Kitchen')).toBeLessThan(
      lines.indexOf('Ground Floor › Kitchen › Pantry'),
    )
    expect(lines).not.toContain('Attic')
  })

  it('names each room section by its heading, so its export control is heard in context', async () => {
    // Every sub-room's trigger says "Export…"; inside a section named for the room, a screen
    // reader announces which room's export it is.
    await seedAttic()
    const element = await list()
    const view = page.elementLocator(element)

    const spokenNames: Record<string, string> = {
      Attic: 'Attic',
      'Attic/Studio': 'Attic, Studio',
      'Ground Floor/Kitchen/Pantry': 'Ground Floor, Kitchen, Pantry',
    }
    for (const [path, name] of Object.entries(spokenNames)) {
      await expect.element(view.getByRole('region', { name, exact: true })).toBeInTheDocument()
      const section = element.querySelector(`section[data-room="${path}"]`) as HTMLElement
      const id = section.getAttribute('aria-labelledby') ?? ''
      expect(section.querySelector('h2')?.id).toBe(id)
    }
    // Ids differ between rooms and between two lists on one page.
    const ids = [...document.querySelectorAll('section[data-room]')].map((s) =>
      s.getAttribute('aria-labelledby'),
    )
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('exports an ancestor chosen from the menu with the keyboard', async () => {
    await seedAttic()
    const saved: Uint8Array[] = []
    const element = await list()
    ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
      saved.push(bytes)

    const menu = element.querySelector('[data-export-menu="Attic/Studio"]') as HTMLElement & {
      open: boolean
    }
    const trigger = menu.querySelector('wa-button[slot="trigger"]') as HTMLElement
    trigger.focus()
    await userEvent.keyboard('{Enter}')
    await waitUntil(() => menu.open, 'Enter on the trigger never opened the menu')
    // The first item is the room itself; one step down is its parent, `Attic`.
    await userEvent.keyboard('{ArrowDown}')
    await userEvent.keyboard('{Enter}')
    await waitUntil(() => saved.length === 1, 'the keyboard export never finished', {
      timeout: 10000,
    })

    const lines = await extractText(saved[0] as Uint8Array)
    expect(lines).toContain('Attic')
    expect(lines).toContain('Attic › Studio')
    expect(lines).not.toContain('Attic Bedroom')
  })

  it('still finds a sub-room by the stored path, whatever the heading reads as', async () => {
    await seedAttic()
    const element = await list()
    await search(element, 'attic/studio')

    expect(shown(element)).toEqual(['device:studio'])
  })

  it('keeps the room export on the full path', async () => {
    await seedAttic()
    const element = await list()

    expect(
      element
        .querySelector('[data-room="Attic/Studio"] [data-export-room]')
        ?.getAttribute('data-export-room'),
    ).toBe('Attic/Studio')
  })
})

describe('search', () => {
  it('finds the test vendor by the name the interface shows, in German', async () => {
    await database.repositories.devices.save(
      device('device:tv', 'Bench lamp', 'Lab', { vendorName: TEST_VENDOR_NAME }),
    )
    await database.repositories.devices.save(device('device:other', 'Mirror light', 'Lab'))
    await activateLocale('de')
    try {
      const element = await list()
      await search(element, 'Testhersteller')
      expect(shown(element)).toEqual(['device:tv'])
      // The stored English name keeps working.
      await search(element, 'test vendor')
      expect(shown(element)).toEqual(['device:tv'])
    } finally {
      await activateLocale('en')
    }
  })

  it('matches a device name', async () => {
    await seed()
    const element = await list()
    await search(element, 'mirror')

    expect(shown(element)).toEqual(['device:mirror'])
  })

  it('matches a room, so typing a room name shows what is in it', async () => {
    await seed()
    const element = await list()
    await search(element, 'kitchen')

    expect(shown(element)).toEqual(['device:ceiling', 'device:extractor'])
  })

  it('matches a serial number', async () => {
    await seed()
    const element = await list()
    await search(element, 'SN-000123')

    expect(shown(element)).toEqual(['device:ceiling'])
  })

  it('distinguishes "nothing matched" from "you have no devices"', async () => {
    // Telling someone with a full catalogue that it is empty because they mistyped a word is
    // the kind of small lie that makes people stop trusting an application.
    await seed()
    const element = await list()
    await search(element, 'zzzz')

    expect(shown(element)).toEqual([])
    expect(element.textContent).toContain('zzzz')
    expect(element.textContent).not.toContain('No devices yet')
  })

  it('goes back to everything when the box is cleared', async () => {
    await seed()
    const element = await list()
    await search(element, 'mirror')
    await search(element, '')

    expect(shown(element)).toHaveLength(3)
  })
})

describe('disabled devices', () => {
  it('leaves them out until asked for', async () => {
    await seed()
    const element = await list()
    expect(shown(element)).not.toContain('device:old')

    await showDisabled(element)
    expect(shown(element)).toContain('device:old')
  })

  it('does not blame a search nobody made when the filter hid everything', async () => {
    // The third empty state, and the one that was missing. Every device disabled, box
    // unticked: `browseDevices` returns nothing while `devices` is non-empty and the query is
    // blank, so the search sentence would render with an empty pair of quotes in it - blaming
    // the user for a filter they did not notice they had on.
    await database.repositories.devices.save(
      device('device:old', 'Old sensor', 'Ground Floor/Kitchen', { disabled: true }),
    )

    const element = await list()

    expect(shown(element)).toEqual([])
    expect(element.textContent).not.toContain('Nothing matches')
    expect(element.textContent).not.toContain('No devices yet')
    // Names the control, because the remedy is one tick away and the message has to say which.
    //
    // Scoped to the empty-state paragraph, not the whole view: the checkbox's own label *is*
    // "Show disabled devices", so `element.textContent` contains that string however the
    // message is worded — including when it says nothing useful at all. Verified with the
    // mutation probe, which reported the unscoped version as SURVIVED against a message
    // rewritten to "Nothing to show."
    expect(element.querySelector('p.app-empty')?.textContent).toContain('Show disabled devices')

    await showDisabled(element)
    expect(shown(element)).toEqual(['device:old'])
  })

  it('keeps them shown in the address, so a reload or Back keeps the same list (#428)', async () => {
    await seed()
    const element = await list()
    await showDisabled(element)
    expect(window.location.hash).toBe('#/devices?disabled=1')

    ;(element.querySelector('[data-active-filter="disabled"]') as HTMLElement).click()
    await element.updateComplete
    expect(window.location.hash).toBe('#/devices')
  })

  it('marks the ones it shows, so they are not mistaken for working devices', async () => {
    await seed()
    const element = await list()
    await showDisabled(element)

    const row = element.querySelector('[data-device-id="device:old"]')
    expect(row?.hasAttribute('data-disabled')).toBe(true)
    expect(row?.querySelector('wa-tag')).not.toBeNull()

    // And the ones that are fine are not marked, or the distinction says nothing.
    expect(
      element.querySelector('[data-device-id="device:mirror"]')?.hasAttribute('data-disabled'),
    ).toBe(false)
  })
})

describe('the view itself', () => {
  it('offers a way to add a device', async () => {
    const element = await list()
    expect(element.querySelector('wa-button[href="#/devices/new"]')).not.toBeNull()
  })

  it('renders into the light DOM so global utility classes apply', async () => {
    // wa-stack and friends are document-level CSS. A shadow root would leave them inert
    // while --wa-* tokens kept working, which is the half-right failure this pins.
    const element = await list()
    expect(element.shadowRoot).toBeNull()
    expect(element.querySelector('.wa-stack')).not.toBeNull()
  })
})

describe('exporting a project locked on this device', () => {
  // The same gate as the project archive (#303): a locked read carries no codes, so a PDF or a
  // sheet built from it would be an inventory with every commissioning secret missing. Each of
  // the three exports is refused, says why, and offers nothing.
  it.each([
    ['the inventory PDF', ['[data-export]']],
    ['the Excel sheet', ['[data-export-xlsx]']],
    ['the label sheet', ['[data-labels]', '[data-print-labels]']],
  ])('refuses %s, says why, and downloads nothing', async (_what, presses) => {
    await Promise.all([
      customElements.whenDefined('wa-input'),
      customElements.whenDefined('wa-checkbox'),
      customElements.whenDefined('wa-dialog'),
      customElements.whenDefined('wa-select'),
    ])
    const encrypted = await lockedDatabase()
    try {
      await encrypted.unlocked.devices.save(device('device:a', 'Lamp', 'Kitchen'))
      const element = (await fixture(
        html`<device-list-view .repositories=${encrypted.locked}></device-list-view>`,
      )) as DeviceListView
      await waitUntil(() => element.loaded, 'the device list never finished its first read')
      const saved: unknown[] = []
      ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
        saved.push(bytes)
      await element.updateComplete

      for (const press of presses) {
        ;(element.querySelector(press) as HTMLElement).click()
        await element.updateComplete
      }
      await waitUntil(() => element.querySelector('[data-export-locked]') !== null, 'no message', {
        timeout: 10000,
      })

      expect(element.querySelector('[data-export-locked]')?.textContent).toContain(
        'after the next sync',
      )
      expect(element.querySelector('[data-export-failed]')).toBeNull()
      expect(element.exporting).toBe(false)
      expect(saved).toHaveLength(0)
    } finally {
      await encrypted.destroy()
    }
  })
})

describe('a locked-export refusal, once the reason is gone', () => {
  /** The list over a project that starts locked, after one refused export. */
  async function refusedOnce() {
    await Promise.all([
      customElements.whenDefined('wa-input'),
      customElements.whenDefined('wa-checkbox'),
    ])
    const encrypted = await lockedDatabase()
    await encrypted.unlocked.devices.save(device('device:a', 'Lamp', 'Kitchen'))
    const element = (await fixture(
      html`<device-list-view .repositories=${encrypted.unlockable}></device-list-view>`,
    )) as DeviceListView
    await waitUntil(() => element.loaded, 'the device list never finished its first read')
    ;(element as DeviceListView & { download?: unknown }).download = () => undefined
    await element.updateComplete
    ;(element.querySelector('[data-export-xlsx]') as HTMLElement).click()
    await waitUntil(() => element.querySelector('[data-export-locked]') !== null, 'no refusal')
    return { element, encrypted }
  }

  it('clears when the key arrives and the list re-reads', async () => {
    const { element, encrypted } = await refusedOnce()
    try {
      encrypted.unlock()
      window.dispatchEvent(new CustomEvent(PROJECT_DATA_CHANGED))

      await waitUntil(
        () => element.querySelector('[data-export-locked]') === null,
        'the stale refusal stayed on screen after the key arrived',
      )
    } finally {
      await encrypted.destroy()
    }
  })

  it('clears when the reader switches project', async () => {
    const { element, encrypted } = await refusedOnce()
    try {
      window.dispatchEvent(new CustomEvent(PROJECT_CHANGED))
      await waitUntil(() => element.loaded, 'the list never re-read')
      await element.updateComplete

      expect(element.querySelector('[data-export-locked]')).toBeNull()
    } finally {
      await encrypted.destroy()
    }
  })
})

describe('exporting the inventory', () => {
  /** The list, with the download intercepted. */
  async function listWithDownload(): Promise<{
    element: DeviceListView
    saved: Array<{ bytes: Uint8Array; filename: string }>
  }> {
    const saved: Array<{ bytes: Uint8Array; filename: string }> = []
    const element = await list()
    // The real one clicks a link, which in a test browser is a download prompt or a file
    // written into whatever directory the run happens to have. Neither is a thing a test
    // should cause, and both are invisible when they go wrong.
    ;(element as DeviceListView & { download?: unknown }).download = (
      bytes: Uint8Array,
      filename: string,
    ) => saved.push({ bytes, filename })
    return { element, saved }
  }

  it('produces a PDF named for today', async () => {
    await seed()
    const { element, saved } = await listWithDownload()

    ;(element.querySelector('[data-export]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the export never finished', { timeout: 10000 })

    expect(saved[0]?.filename).toMatch(/^matter-manager-\d{4}-\d{2}-\d{2}\.pdf$/)
    expect(new TextDecoder('latin1').decode(saved[0]?.bytes).startsWith('%PDF-')).toBe(true)
  })

  it('exports what is on screen, filter and all', async () => {
    // The export takes the groups the list is rendering, so a search or the disabled filter
    // applies to it exactly as the user sees it. Anything else would be an export that
    // disagrees with the page it was started from.
    await seed()
    const { element, saved } = await listWithDownload()

    element.query = 'Mirror'
    await element.updateComplete
    ;(element.querySelector('[data-export]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the export never finished', { timeout: 10000 })

    expect(saved[0]?.bytes.byteLength).toBeGreaterThan(500)
  })

  it('says what it is doing while it works', async () => {
    await seed()
    const { element } = await listWithDownload()

    // Deterministic rather than timed: the click sets the flag synchronously, so exactly one
    // update cycle later the callout is on the page. Polling for it races an export that may
    // already have finished — which is a test that passes or fails on how fast the machine is.
    ;(element.querySelector('[data-export]') as HTMLElement).click()
    await element.updateComplete

    expect(element.querySelector('[data-export-progress]')).not.toBeNull()
    expect(element.querySelector('[data-cancel-export]')).not.toBeNull()
  })

  it('can be called off', async () => {
    await seed()
    const { element, saved } = await listWithDownload()

    ;(element.querySelector('[data-export]') as HTMLElement).click()
    await waitUntil(() => element.exporting, 'the export never started')
    ;(element.querySelector('[data-cancel-export]') as HTMLElement).click()

    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(saved).toHaveLength(0)
    expect(element.exporting).toBe(false)
  })

  it('does not report a cancellation as a failure', async () => {
    // The user asked for it. Complaining about it would be the application arguing.
    await seed()
    const { element } = await listWithDownload()

    ;(element.querySelector('[data-export]') as HTMLElement).click()
    await waitUntil(() => element.exporting, 'the export never started')
    ;(element.querySelector('[data-cancel-export]') as HTMLElement).click()

    await new Promise((resolve) => setTimeout(resolve, 500))
    await element.updateComplete
    expect(element.querySelector('[data-export-failed]')).toBeNull()
  })

  it('abandons an export the moment the reader moves to another project', async () => {
    // The PDF under construction holds the pairing codes of the project it was started from;
    // finished after a switch, it would be downloaded under the new project's view. The
    // dispatch lands synchronously after the click, before the builder's first microtask, so
    // the export is reliably still pending when the project changes.
    await seed()
    const { element, saved } = await listWithDownload()

    ;(element.querySelector('[data-export]') as HTMLElement).click()
    window.dispatchEvent(new CustomEvent(PROJECT_CHANGED))

    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(saved).toHaveLength(0)
    expect(element.exporting).toBe(false)
  })

  it('is not offered before the first read has succeeded', async () => {
    // Nothing has been read, so there is nothing to export — a PDF of an empty inventory
    // handed over at this moment reads as an empty building. The handler refuses as well as
    // the button, because a programmatic click does not honour `disabled`.
    const pending = { devices: { list: () => new Promise(() => {}) } } as never
    const element = (await fixture(
      html`<device-list-view .repositories=${pending}></device-list-view>`,
    )) as DeviceListView
    await element.updateComplete
    const saved: unknown[] = []
    ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
      saved.push(bytes)

    for (const control of ['[data-export]', '[data-labels]']) {
      expect(element.querySelector(control)?.hasAttribute('disabled'), control).toBe(true)
    }
    ;(element.querySelector('[data-export]') as HTMLElement).click()

    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(saved).toHaveLength(0)
  })

  it('exports an empty project rather than refusing to', async () => {
    const { element, saved } = await listWithDownload()

    ;(element.querySelector('[data-export]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the export never finished', { timeout: 10000 })

    expect(new TextDecoder('latin1').decode(saved[0]?.bytes).startsWith('%PDF-')).toBe(true)
  })
})

describe('exporting a selection', () => {
  /**
   * Ticks a device by its document id.
   *
   * Through the property and a `change` event, the same way the disabled-filter helper above
   * does it — `click()` on a `<wa-checkbox>` host does not toggle it, so a test using that
   * would assert against a box nobody ticked.
   */
  function tick(element: DeviceListView, id: string): void {
    const box = element.querySelector(`[data-device-id="${id}"] [data-select]`) as
      | (HTMLElement & { checked?: boolean })
      | null
    if (box === null) throw new Error(`no checkbox for ${id}`)
    box.checked = !(box.checked ?? false)
    box.dispatchEvent(new Event('change', { bubbles: true }))
  }

  it('offers no selection export until something is selected', async () => {
    await seed()
    const element = await list()

    expect(element.querySelector('[data-export-selected]')).toBeNull()
  })

  it('offers one, naming how many, once something is', async () => {
    await seed()
    const element = await list()

    tick(element, 'device:ceiling')
    await element.updateComplete

    const button = element.querySelector('[data-export-selected]')
    expect(button).not.toBeNull()
    // Says how many, because on a page where the ticks have scrolled out of view a button
    // called "Export selection" has an invisible effect.
    expect(button?.textContent).toContain('1')
  })

  it('keeps a selection across a search', async () => {
    // The selection has to outlive a search typed while choosing: the devices are re-read and
    // re-grouped on every change, so anything stored on the device objects would be lost.
    await seed()
    const element = await list()

    tick(element, 'device:ceiling')
    element.query = 'Mirror'
    await element.updateComplete
    element.query = ''
    await element.updateComplete

    const box = element.querySelector('[data-device-id="device:ceiling"] [data-select]')
    expect((box as { checked?: boolean } | null)?.checked).toBe(true)
  })

  it('unticks what was ticked', async () => {
    await seed()
    const element = await list()

    tick(element, 'device:ceiling')
    await element.updateComplete
    tick(element, 'device:ceiling')
    await element.updateComplete

    expect(element.querySelector('[data-export-selected]')).toBeNull()
  })

  it('offers a per-room export', async () => {
    await seed()
    const element = await list()

    expect(element.querySelector('[data-export-room="Ground Floor/Kitchen"]')).not.toBeNull()
  })

  it('offers no room export for devices with no room', async () => {
    // There is no room there to export.
    await database.repositories.devices.save(device('device:orphan', 'Orphan', ''))
    const element = await list()

    const buttons = [...element.querySelectorAll('[data-export-room]')].map((node) =>
      node.getAttribute('data-export-room'),
    )
    expect(buttons).not.toContain('')
  })

  it('produces a PDF for one room', async () => {
    await seed()
    const saved: Uint8Array[] = []
    const element = await list()
    ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
      saved.push(bytes)

    ;(element.querySelector('[data-export-room="First Floor/Bathroom"]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the room export never finished', { timeout: 10000 })

    expect(new TextDecoder('latin1').decode(saved[0]).startsWith('%PDF-')).toBe(true)
  })

  it('produces a PDF for the ticked devices', async () => {
    await seed()
    const saved: Uint8Array[] = []
    const element = await list()
    ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
      saved.push(bytes)

    tick(element, 'device:ceiling')
    await element.updateComplete
    ;(element.querySelector('[data-export-selected]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the selection export never finished', {
      timeout: 10000,
    })

    expect(new TextDecoder('latin1').decode(saved[0]).startsWith('%PDF-')).toBe(true)
  })

  it('has no checkbox for a device the filter is hiding', async () => {
    // Which is what makes "disabled devices are excluded unless explicitly included" hold for
    // every selection rather than only the default one: there is nothing to tick.
    await seed()
    const element = await list()

    expect(element.querySelector('[data-device-id="device:old"] [data-select]')).toBeNull()
  })
})

describe('printing labels', () => {
  /** The list, with the download intercepted. */
  async function sheetList(): Promise<{ element: DeviceListView; saved: Uint8Array[] }> {
    const saved: Uint8Array[] = []
    await Promise.all([
      customElements.whenDefined('wa-dialog'),
      customElements.whenDefined('wa-select'),
    ])
    const element = await list()
    ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
      saved.push(bytes)
    return { element, saved }
  }

  it('asks which sheet and where to start before printing anything', async () => {
    // Not a one-click export. A label sheet is physical stock: printing one without asking
    // where to start wastes whatever is left of a part-used sheet.
    await seed()
    const { element, saved } = await sheetList()

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    await element.updateComplete

    expect(element.labelsOpen).toBe(true)
    expect(element.querySelector('[data-label-stock]')).not.toBeNull()
    expect(element.querySelector('[data-label-row]')).not.toBeNull()
    expect(saved).toHaveLength(0)
  })

  it('says to print at 100%', async () => {
    // The label positions are absolute on the physical sheet, so a printer scaling the page to
    // fit puts every label over its die-cut. The user is the only one who can prevent that,
    // which means they have to be told.
    await seed()
    const { element } = await sheetList()

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    await element.updateComplete

    expect(element.querySelector('[data-label-dialog]')?.textContent).toContain('100%')
  })

  it('produces a sheet', async () => {
    await seed()
    const { element, saved } = await sheetList()

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-print-labels]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the label sheet never finished', { timeout: 10000 })

    expect(new TextDecoder('latin1').decode(saved[0]).startsWith('%PDF-')).toBe(true)
  })

  it('names the file so a folder of them sorts', async () => {
    await seed()
    const saved: Array<{ filename: string }> = []
    await Promise.all([
      customElements.whenDefined('wa-dialog'),
      customElements.whenDefined('wa-select'),
    ])
    const element = await list()
    ;(element as DeviceListView & { download?: unknown }).download = (
      _bytes: Uint8Array,
      filename: string,
    ) => saved.push({ filename })

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-print-labels]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the label sheet never finished', { timeout: 10000 })

    expect(saved[0]?.filename).toMatch(/^matter-manager-labels-\d{4}-\d{2}-\d{2}\.pdf$/)
  })

  it('prints only the selection when there is one', async () => {
    await seed()
    const { element, saved } = await sheetList()

    const box = element.querySelector('[data-device-id="device:ceiling"] [data-select]') as
      | (HTMLElement & { checked?: boolean })
      | null
    if (box === null) throw new Error('no checkbox')
    box.checked = true
    box.dispatchEvent(new Event('change', { bubbles: true }))
    await element.updateComplete

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-print-labels]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the label sheet never finished', { timeout: 10000 })

    expect(new TextDecoder('latin1').decode(saved[0]).startsWith('%PDF-')).toBe(true)
  })

  it('stays open when the stock chooser closes its list', async () => {
    // wa-select fires its own wa-after-hide when its listbox closes, and it bubbles. Read by the
    // dialog's handler, choosing a stock closed the whole dialog (found during #469).
    await seed()
    const { element } = await sheetList()

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    await element.updateComplete
    element
      .querySelector('[data-label-stock]')
      ?.dispatchEvent(new Event('wa-after-hide', { bubbles: true, composed: true }))
    await element.updateComplete

    expect(element.labelsOpen).toBe(true)
  })

  it('offers label-printer sizes beside the sheets (#469)', async () => {
    await seed()
    const { element } = await sheetList()

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    await element.updateComplete

    const values = [...element.querySelectorAll('[data-label-stock] wa-option')].map((option) =>
      option.getAttribute('value'),
    )
    expect(values).toEqual(LABEL_STOCKS.map((stock) => stock.code))
    expect(element.querySelector('[data-label-stock]')?.textContent).toContain('62 × 29 mm')
  })

  it('asks for no start position on a label printer, and says to match the size', async () => {
    // A roll has no used labels to skip. What can go wrong instead is the driver's media size,
    // which only the user can set in the print dialog.
    await seed()
    const { element } = await sheetList()

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    element.labelStock = BROTHER_DK11209
    await element.updateComplete

    expect(element.querySelector('[data-label-row]')).toBeNull()
    expect(element.querySelector('[data-label-column]')).toBeNull()
    expect(element.querySelector('[data-label-dialog]')?.textContent).toContain('100%')
    expect(element.querySelector('[data-label-dialog]')?.textContent).toContain('62 × 29 mm')
  })

  it('produces one label-sized page per device on a label printer', async () => {
    await seed()
    const { element, saved } = await sheetList()

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    element.labelStock = BROTHER_DK11209
    await element.updateComplete
    ;(element.querySelector('[data-print-labels]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the labels never finished', { timeout: 10000 })

    const pdf = await PDFDocument.load(saved[0] as Uint8Array)
    expect(pdf.getPageCount()).toBeGreaterThan(1)
    for (const pdfPage of pdf.getPages()) {
      expect(pdfPage.getWidth() / MM).toBeCloseTo(62, 2)
      expect(pdfPage.getHeight() / MM).toBeCloseTo(29, 2)
    }
  })

  it('closes the dialog once it starts', async () => {
    // Leaving it open over a progress bar would let a second sheet be started on top of the
    // first, and both would write a file.
    await seed()
    const { element } = await sheetList()

    ;(element.querySelector('[data-labels]') as HTMLElement).click()
    await element.updateComplete
    ;(element.querySelector('[data-print-labels]') as HTMLElement).click()
    await element.updateComplete

    expect(element.labelsOpen).toBe(false)
  })
})

describe('the project line', () => {
  it('names the open project under the heading', async () => {
    const element = (await fixture(
      html`<device-list-view
        .repositories=${database.repositories}
        .projectName=${'Hillside'}
      ></device-list-view>`,
    )) as DeviceListView
    await waitUntil(() => element.loaded, 'the device list never finished its first read')
    await element.updateComplete

    expect(element.querySelector('[data-project-name]')?.textContent?.trim()).toBe(
      'Project Hillside',
    )
  })

  it('says nothing for a project with no name yet', async () => {
    // "Project " with nothing after it reads as a fault.
    const element = await list()
    expect(element.querySelector('[data-project-name]')).toBeNull()
  })
})

/**
 * ADR 0021: the Rooms page links to `#/devices?room=…`, and the list shows that room, the rooms
 * inside it and every spelling of it.
 */
describe('filtered to one room', () => {
  /**
   * Puts `hash` in the address without a `hashchange`, as arriving by a link does: the view
   * reads it when it is created.
   */
  const at = (hash: string) => history.replaceState(null, '', hash)

  afterEach(() => {
    at(window.location.pathname + window.location.search)
  })

  async function seedSpellings(): Promise<void> {
    const { devices } = database.repositories
    await devices.save(device('device:kitchen', 'Oven plug', 'Ground Floor/Kitchen'))
    await devices.save(device('device:other', 'Kettle', 'ground floor/kitchen'))
    await devices.save(device('device:pantry', 'Fridge plug', 'Ground Floor/Kitchen/Pantry'))
    await devices.save(device('device:hall', 'Hall light', 'Ground Floor/Hall'))
    await devices.save(device('device:attic', 'Roof sensor', 'Attic'))
  }

  it('shows only that room, the rooms inside it and its other spellings', async () => {
    await seedSpellings()
    at('#/devices?room=Ground%20Floor%2FKitchen')
    const element = await list()

    expect(shown(element)).toHaveLength(3)
    expect(new Set(shown(element))).toEqual(
      new Set(['device:kitchen', 'device:other', 'device:pantry']),
    )
  })

  it('names the room on a tag', async () => {
    await seedSpellings()
    at('#/devices?room=Ground%20Floor%2FKitchen')
    const element = await list()

    expect(element.querySelector('[data-room-filter]')?.textContent?.trim()).toBe(
      'Room: Ground Floor › Kitchen',
    )
  })

  it('shows no tag without a filter', async () => {
    await seedSpellings()
    const element = await list()

    expect(element.querySelector('[data-room-filter]')).toBeNull()
    expect(shown(element)).toHaveLength(5)
  })

  it('narrows further with a search', async () => {
    await seedSpellings()
    at('#/devices?room=Ground%20Floor%2FKitchen')
    const element = await list()

    await search(element, 'fridge')
    expect(shown(element)).toEqual(['device:pantry'])

    // A device outside the room stays out, even when the search matches it.
    await search(element, 'roof')
    expect(shown(element)).toEqual([])
  })

  it('goes back to every room when the tag is removed', async () => {
    await seedSpellings()
    at('#/devices?room=Attic')
    const element = await list()
    expect(shown(element)).toEqual(['device:attic'])

    ;(element.querySelector('[data-room-filter]') as HTMLElement).click()

    expect(window.location.hash).toBe('#/devices')
    await waitUntil(() => shown(element).length === 5, 'the filter was never lifted')
    expect(element.querySelector('[data-room-filter]')).toBeNull()
  })

  it('follows the address when it changes under an open list', async () => {
    // The shell keeps this element when only the query changes; the view must listen.
    await seedSpellings()
    const element = await list()

    window.location.hash = '#/devices?room=Ground%20Floor%2FHall'
    await waitUntil(() => shown(element).length === 1, 'the filter was never applied')
    expect(shown(element)).toEqual(['device:hall'])
  })

  it('says so when nothing is in that room any more', async () => {
    // A link from before a rename: the room has gone, and the remedy is the tag beside it.
    await seedSpellings()
    at('#/devices?room=Cellar')
    const element = await list()

    expect(shown(element)).toEqual([])
    expect(element.querySelector('[data-no-devices-in-room]')?.textContent?.trim()).toBe(
      'No devices in “Cellar”.',
    )
    expect(element.querySelector('[data-room-filter]')).not.toBeNull()
  })

  it('lists every spelling in the group heading', async () => {
    await seedSpellings()
    const element = await list()

    const heading = element
      .querySelector('[data-room="Ground Floor/Kitchen"], [data-room="ground floor/kitchen"]')
      ?.querySelector('h2')
    const owns = [...(heading?.querySelectorAll('[data-room-own]') ?? [])].map(
      (node) => node.textContent,
    )
    expect(owns.sort()).toEqual(['Kitchen', 'kitchen'].sort())
    expect(heading?.textContent).toContain(', ')
  })
})

/** Replication brought documents down, or Refresh was pressed: the list re-reads in place. */
describe('when the project’s documents change', () => {
  const announce = () => window.dispatchEvent(new CustomEvent(PROJECT_DATA_CHANGED))

  it('shows a device that arrived', async () => {
    await seed()
    const element = await list()
    await database.repositories.devices.save(device('device:new', 'Porch light', 'Porch'))

    announce()

    await waitUntil(() => shown(element).includes('device:new'), 'the new device never showed')
  })

  it('keeps the search, rather than starting over', async () => {
    // Same project, same reader: what they typed still applies to what arrived.
    await seed()
    const element = await list()
    await search(element, 'light')
    await database.repositories.devices.save(device('device:new', 'Porch light', 'Porch'))
    await database.repositories.devices.save(device('device:fan', 'Porch fan', 'Porch'))

    announce()

    await waitUntil(() => shown(element).includes('device:new'), 'the new device never showed')
    expect(shown(element)).not.toContain('device:fan')
    expect((element.querySelector('[data-search]') as HTMLElement & { value?: string }).value).toBe(
      'light',
    )
  })
})

describe('drafts in the list (#358)', () => {
  const draft = (id: string, extra: object = {}): Unsaved<StoredDevice> =>
    ({
      _id: id,
      type: 'device',
      status: 'draft',
      addedAt: '2026-11-24T09:00:00.000Z',
      disabled: false,
      remarks: [],
      ...extra,
    }) as Unsaved<StoredDevice>

  it('lists a draft beside the devices, marked in words, with a Finish action', async () => {
    await database.repositories.devices.save(device('device:a', 'Ceiling light', 'Kitchen'))
    await database.repositories.devices.save(draft('device:b', { name: 'Fan', room: 'Kitchen' }))
    const element = await list()

    expect(shown(element)).toEqual(['device:a', 'device:b'])
    const row = element.querySelector('[data-device-id="device:b"]') as HTMLElement
    expect(row.querySelector('[data-draft-marker]')?.textContent?.trim()).toBe('Draft')
    const finish = row.querySelector('[data-finish]') as HTMLElement
    expect(finish.getAttribute('href')).toBe('#/devices/b/finish')
    expect(finish.textContent).toContain('Fan')
    const complete = element.querySelector('[data-device-id="device:a"]') as HTMLElement
    expect(complete.querySelector('[data-draft-marker], [data-finish]')).toBeNull()
  })

  it('shows a draft without a name under a stand-in, in a group of its own', async () => {
    await database.repositories.devices.save(draft('device:b', { serial: 'SN-1' }))
    const element = await list()

    expect(element.querySelector('[data-device-id="device:b"]')?.textContent).toContain(
      'Untitled draft',
    )
  })

  it('finds the drafts by searching for the word on their marker', async () => {
    await database.repositories.devices.save(device('device:a', 'Ceiling light', 'Kitchen'))
    await database.repositories.devices.save(draft('device:b', { name: 'Fan' }))
    const element = await list()

    await search(element, 'draft')
    expect(shown(element)).toEqual(['device:b'])
  })

  it('prints a draft in the PDF, marked as one in text', async () => {
    await database.repositories.devices.save(device('device:a', 'Ceiling light', 'Kitchen'))
    await database.repositories.devices.save(draft('device:b', { name: 'Fan', room: 'Kitchen' }))
    const saved: Uint8Array[] = []
    const element = await list()
    ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
      saved.push(bytes)

    ;(element.querySelector('[data-export]') as HTMLElement).click()
    await waitUntil(() => saved.length === 1, 'the export never finished', { timeout: 10000 })

    const lines = await extractText(saved[0] as Uint8Array)
    expect(lines).toContain('Draft: Fan')
    expect(lines).toContain('No setup code yet')
    expect(lines).toContain('Ceiling light')
  })
})

describe('each device as a card (#393)', () => {
  /** The card for one device: the list item's `wa-card`. */
  const card = (element: DeviceListView, id: string) =>
    element.querySelector(`[data-device-id="${id}"] wa-card`) as HTMLElement

  /** What the card says about the catalogue, as one line of text. */
  const catalogue = (element: DeviceListView, id: string) =>
    card(element, id).querySelector('[data-catalog]')?.textContent?.replace(/\s+/g, ' ').trim()

  it('renders each device as a card in a grid, still grouped by room', async () => {
    await seed()
    const element = await list()

    const kitchen = element.querySelector('[data-room="Ground Floor/Kitchen"]') as HTMLElement
    const grid = kitchen.querySelector('ul') as HTMLElement
    expect(grid.classList.contains('wa-grid')).toBe(true)
    expect(grid.querySelectorAll(':scope > li > wa-card')).toHaveLength(2)
  })

  it('names the device in a heading whose link opens it, apart from the checkbox', async () => {
    await seed()
    const element = await list()

    const heading = card(element, 'device:ceiling').querySelector('h3') as HTMLElement
    const link = heading.querySelector('a') as HTMLAnchorElement
    expect(link.textContent?.trim()).toBe('Ceiling light')
    expect(link.getAttribute('href')).toBe('#/devices/ceiling')
    // One target per action: the card is not a giant link, so ticking does not navigate.
    expect(link.querySelector('[data-select]')).toBeNull()
    expect(card(element, 'device:ceiling').closest('a')).toBeNull()
  })

  it('shows the manufacturer and the product from the catalogue', async () => {
    await database.repositories.devices.save(
      device('device:bulb', 'Bulb', 'Hall', {
        vendorName: 'IKEA of Sweden',
        vendorPreferredName: 'IKEA',
        productName: 'TRADFRI bulb',
        catalogSource: 'found',
        catalogCheckedAt: '2026-12-01T09:00:00.000Z',
      }),
    )
    const element = await list()

    // The preferred name, which is what people call the company.
    expect(catalogue(element, 'device:bulb')).toBe('IKEA · TRADFRI bulb')
  })

  it('says when the catalogue has not been asked yet', async () => {
    // A code that names its product (here a payload, with its vendor id decoded) that nobody
    // has looked up yet.
    await database.repositories.devices.save(
      device('device:new', 'New', 'Hall', { payload: 'MT:Y.K9042C00KA0648G00', vendorId: 0x1234 }),
    )
    const element = await list()

    expect(catalogue(element, 'device:new')).toBe('Not looked up yet')
  })

  it('says the manufacturer is unknown for a code that cannot be looked up', async () => {
    // An 11-digit manual code carries no vendor or product id, so no lookup will ever happen;
    // "Not looked up yet" would promise one.
    await database.repositories.devices.save(device('device:manual', 'Manual', 'Hall'))
    const element = await list()

    expect(catalogue(element, 'device:manual')).toBe('Manufacturer unknown')

    await activateLocale('de')
    await element.updateComplete
    try {
      expect(catalogue(element, 'device:manual')).toBe('Hersteller unbekannt')
    } finally {
      await activateLocale('en')
    }
  })

  it('says the ledger does not know the product, and a refused lookup only that it failed (#427)', async () => {
    await database.repositories.devices.save(
      device('device:missing', 'Missing', 'Hall', {
        catalogSource: 'missing',
        catalogCheckedAt: '2026-12-01T09:00:00.000Z',
      }),
    )
    await database.repositories.devices.save(
      device('device:unusable', 'Unusable', 'Hall', {
        catalogSource: 'unusable',
        catalogCheckedAt: '2026-12-01T09:00:00.000Z',
      }),
    )
    const element = await list()

    expect(catalogue(element, 'device:missing')).toBe('Not in the CSA ledger')
    expect(catalogue(element, 'device:unusable')).toBe('Couldn’t look this code up')

    await activateLocale('de')
    await element.updateComplete
    try {
      expect(catalogue(element, 'device:unusable')).toBe(
        'Dieser Code konnte nicht nachgeschlagen werden',
      )
    } finally {
      await activateLocale('en')
    }
  })

  it('names a test vendor in the interface language', async () => {
    await database.repositories.devices.save(
      device('device:test', 'Prototype', 'Lab', {
        vendorName: TEST_VENDOR_NAME,
        catalogSource: 'test-vendor',
        catalogCheckedAt: '2026-12-01T09:00:00.000Z',
      }),
    )
    const element = await list()
    expect(catalogue(element, 'device:test')).toBe('Test vendor')

    await activateLocale('de')
    await element.updateComplete
    try {
      expect(catalogue(element, 'device:test')).toBe('Testhersteller')
    } finally {
      await activateLocale('en')
    }
  })

  it('shows the spot', async () => {
    await database.repositories.devices.save(
      device('device:spot', 'Spot', 'Hall', { spot: 'ceiling, north end' }),
    )
    const element = await list()

    expect(card(element, 'device:spot').querySelector('[data-spot]')?.textContent?.trim()).toBe(
      'ceiling, north end',
    )
  })

  it('shows how the device pairs, as tags', async () => {
    await database.repositories.devices.save(
      device('device:qr', 'From a QR', 'Hall', {
        payload: 'MT:Y.K9042C00KA0648G00',
        discovery: { softAp: false, ble: true, onNetwork: true },
        commissioningFlow: 'custom',
      }),
    )
    const element = await list()

    const pairing = card(element, 'device:qr').querySelector('[data-pairing]') as HTMLElement
    expect(
      [...pairing.querySelectorAll('[data-discovery], [data-flow]')].map(
        (tag) => tag.getAttribute('data-discovery') ?? tag.getAttribute('data-flow'),
      ),
    ).toEqual(['ble', 'on-network', 'custom'])
  })

  it('gives a device filed from a manual code no pairing tags at all', async () => {
    // An 11-digit code carries neither the flow nor the transports, and an "unknown" tag on
    // every such card would be clutter that says nothing.
    await database.repositories.devices.save(device('device:manual', 'Manual', 'Hall'))
    const element = await list()

    expect(card(element, 'device:manual').querySelector('[data-pairing]')).toBeNull()
  })

  it('never puts a pairing code anywhere in the list', async () => {
    // A screenshot of the list must not capture every code in the house (decided 2026-12-16).
    const payload = 'MT:Y.K9042C00KA0648G00'
    await database.repositories.devices.save(
      device('device:qr', 'From a QR', 'Hall', {
        payload,
        manualCode: '34970112332',
        discovery: { softAp: false, ble: true, onNetwork: false },
      }),
    )
    const element = await list()

    const markup = element.innerHTML
    expect(markup).not.toContain(payload)
    expect(markup).not.toContain('34970112332')
    // Nor grouped the way the device page and the labels print it.
    expect(markup.replace(/[\s-]/g, '')).not.toContain('34970112332')
  })

  it('renders catalogue text as text, never as markup', async () => {
    await database.repositories.devices.save(
      device('device:hostile', 'Hostile', 'Hall', {
        vendorName: '<img src=x data-injected>',
        productName: '<b data-injected>bold</b>',
        catalogSource: 'found',
        catalogCheckedAt: '2026-12-01T09:00:00.000Z',
      }),
    )
    const element = await list()

    expect(element.querySelector('[data-injected]')).toBeNull()
    expect(catalogue(element, 'device:hostile')).toBe(
      '<img src=x data-injected> · <b data-injected>bold</b>',
    )
  })

  it('keeps a draft card marked, with its Finish action', async () => {
    await database.repositories.devices.save({
      _id: 'device:draft',
      type: 'device',
      status: 'draft',
      name: 'Fan',
      room: 'Hall',
      addedAt: '2026-11-24T09:00:00.000Z',
      disabled: false,
      remarks: [],
    } as Unsaved<StoredDevice>)
    const element = await list()

    const draftCard = card(element, 'device:draft')
    expect(draftCard.querySelector('[data-draft-marker]')).not.toBeNull()
    expect(draftCard.querySelector('[data-finish]')).not.toBeNull()
  })

  it('keeps a disabled card marked as disabled', async () => {
    await seed()
    const element = await list()
    await showDisabled(element)

    const disabledCard = card(element, 'device:old')
    expect(disabledCard.querySelector('[data-disabled-tag]')?.textContent?.trim()).toBe('Disabled')
    expect(card(element, 'device:mirror').querySelector('[data-disabled-tag]')).toBeNull()
  })

  it('names each selection checkbox after its device, for a screen reader', async () => {
    // The name was once a `label` attribute, which `wa-checkbox` does not have: its label is
    // its content, so the box was announced as an unnamed checkbox.
    await seed()
    const element = await list()

    const named = page
      .elementLocator(card(element, 'device:ceiling'))
      .getByRole('checkbox', { name: 'Select Ceiling light' })
    await expect.element(named).toBeInTheDocument()
  })
})

/**
 * #394: narrowing by manufacturer, product and pairing method, from a popover beside the search.
 * OR within a property, AND across them; the choices live in the address.
 */
describe('the filter popover (#394)', () => {
  /** Puts `hash` in the address without a `hashchange`, as arriving by a link does. */
  const at = (hash: string) => history.replaceState(null, '', hash)

  beforeEach(() => {
    // Earlier tests leave their lists in the page, one with its label dialog open; a modal
    // dialog makes everything else inert, and a real click on the Filter button would wait
    // on it forever.
    fixtureCleanup()
  })

  afterEach(() => {
    at(window.location.pathname + window.location.search)
  })

  async function seedCatalogue(): Promise<void> {
    const { devices } = database.repositories
    const found = { catalogSource: 'found' as const, catalogCheckedAt: '2026-12-01T09:00:00.000Z' }
    await devices.save(
      device('device:bulb', 'Bulb', 'Kitchen', {
        ...found,
        vendorPreferredName: 'IKEA',
        productName: 'TRADFRI bulb',
        commissioningFlow: 'standard',
        discovery: { softAp: false, ble: true, onNetwork: false },
      }),
    )
    await devices.save(
      device('device:plug', 'Plug', 'Hall', {
        ...found,
        vendorPreferredName: 'IKEA',
        productName: 'TRADFRI plug',
        commissioningFlow: 'custom',
        discovery: { softAp: false, ble: false, onNetwork: true },
      }),
    )
    await devices.save(
      device('device:motion', 'Motion', 'Hall', {
        ...found,
        vendorName: 'Eve Systems',
        productName: 'Eve Motion',
        discovery: { softAp: false, ble: true, onNetwork: false },
      }),
    )
    await devices.save(device('device:manual', 'Manual', 'Hall'))
  }

  /** The checkbox for one value of one property, inside the popover. */
  const option = (element: DeviceListView, facet: string, value: string) =>
    element.querySelector(
      `wa-popover [data-facet="${facet}"] wa-checkbox[value="${CSS.escape(value)}"]`,
    ) as (HTMLElement & { checked: boolean }) | null

  /** Ticks or unticks a value the way a user does, then waits for the address to apply. */
  async function toggle(element: DeviceListView, facet: string, value: string): Promise<void> {
    const box = option(element, facet, value) as HTMLElement & { checked: boolean }
    const before = window.location.hash
    box.checked = !box.checked
    box.dispatchEvent(new Event('change', { bubbles: true }))
    await waitUntil(() => window.location.hash !== before, 'the choice never reached the address')
    await waitUntil(async () => {
      await element.updateComplete
      return true
    })
  }

  it('offers each property as a labelled group of the values present, with counts', async () => {
    await seedCatalogue()
    const element = await list()

    const makers = element.querySelector('wa-popover [data-facet="maker"]') as HTMLElement
    expect(makers.tagName).toBe('WA-CHECKBOX-GROUP')
    expect(makers.getAttribute('label')).toBe('Manufacturer')
    const labels = [...makers.querySelectorAll('wa-checkbox')].map((box) =>
      box.textContent?.replace(/\s+/g, ' ').trim(),
    )
    expect(labels).toEqual(['Eve Systems (1)', 'IKEA (2)', 'Manufacturer unknown (1)'])

    const pairing = [...element.querySelectorAll('[data-facet="pairing"] wa-checkbox')].map((box) =>
      box.getAttribute('value'),
    )
    // Only methods some device has: nobody here needs a step on the device first.
    expect(pairing).toEqual(['standard', 'custom', 'ble', 'on-network'])
    expect(element.querySelector('wa-popover [data-include-disabled]')).not.toBeNull()
  })

  it('files a refused lookup apart from the unlisted ones, under its own words (#427)', async () => {
    const { devices } = database.repositories
    await devices.save(device('device:missing', 'Missing', 'Hall', { catalogSource: 'missing' }))
    await devices.save(device('device:unusable', 'Unusable', 'Hall', { catalogSource: 'unusable' }))
    const element = await list()

    const labels = [...element.querySelectorAll('wa-popover [data-facet="maker"] wa-checkbox')].map(
      (box) => box.textContent?.replace(/\s+/g, ' ').trim(),
    )
    expect(labels).toEqual(['Not in the CSA ledger (1)', 'Couldn’t look this code up (1)'])
  })

  it('narrows the list, writes the choice into the address, and shows it as a tag', async () => {
    await seedCatalogue()
    const element = await list()

    await toggle(element, 'maker', 'IKEA')

    expect(window.location.hash).toBe('#/devices?maker=IKEA')
    expect(new Set(shown(element))).toEqual(new Set(['device:bulb', 'device:plug']))
    const tag = element.querySelector('[data-active-filter]') as HTMLElement
    expect(tag.textContent?.replace(/\s+/g, ' ').trim()).toBe('Manufacturer: IKEA')
    expect(element.querySelector('[data-shown-count]')?.textContent?.trim()).toBe(
      '2 of 4 devices shown',
    )
  })

  it('keeps a device matching any value of a property, and only those matching every property', async () => {
    await seedCatalogue()
    at('#/devices?maker=IKEA&maker=Eve%20Systems&pairing=ble')
    const element = await list()

    expect(new Set(shown(element))).toEqual(new Set(['device:bulb', 'device:motion']))
    expect(option(element, 'maker', 'IKEA')?.checked).toBe(true)
    expect(option(element, 'pairing', 'ble')?.checked).toBe(true)
  })

  it('narrows the products offered to the chosen manufacturers', async () => {
    await seedCatalogue()
    at('#/devices?maker=IKEA')
    const element = await list()

    const products = [...element.querySelectorAll('[data-facet="product"] wa-checkbox')].map(
      (box) => box.getAttribute('value'),
    )
    expect(products).toEqual(['TRADFRI bulb', 'TRADFRI plug'])
  })

  it('removes one choice from its tag, and every choice with Clear all', async () => {
    await seedCatalogue()
    at('#/devices?room=Hall&maker=IKEA&pairing=custom')
    const element = await list()
    expect(shown(element)).toEqual(['device:plug'])

    ;(element.querySelector('[data-active-filter="maker"]') as HTMLElement).click()
    expect(window.location.hash).toBe('#/devices?room=Hall&pairing=custom')

    ;(element.querySelector('[data-clear-filters]') as HTMLElement).click()
    expect(window.location.hash).toBe('#/devices')
    await waitUntil(() => shown(element).length === 4, 'the filters were never lifted')
  })

  it('counts the active choices on the Filter button', async () => {
    await seedCatalogue()
    at('#/devices?maker=IKEA&pairing=ble')
    const element = await list()

    const button = element.querySelector('[data-filter-button]') as HTMLElement
    expect(button.querySelector('wa-badge')?.textContent?.trim()).toBe('2')
    expect(button.textContent?.replace(/\s+/g, ' ')).toContain('active filters: 2')
  })

  it('announces how many devices are shown', async () => {
    await seedCatalogue()
    at('#/devices?maker=IKEA')
    const element = await list()

    const count = element.querySelector('[data-shown-count]') as HTMLElement
    expect(count.getAttribute('role')).toBe('status')
  })

  it('exports only the filtered devices, and says so on the buttons', async () => {
    await seedCatalogue()
    at('#/devices?maker=Eve%20Systems')
    const element = await list()
    const saved: Uint8Array[] = []
    ;(element as DeviceListView & { download?: unknown }).download = (bytes: Uint8Array) =>
      saved.push(bytes)

    const pdf = element.querySelector('[data-export]') as HTMLElement
    expect(pdf.textContent?.replace(/\s+/g, ' ').trim()).toBe('Export 1 shown as PDF')
    expect(
      element.querySelector('[data-export-xlsx]')?.textContent?.replace(/\s+/g, ' ').trim(),
    ).toBe('Export 1 shown as Excel')

    pdf.click()
    await waitUntil(() => saved.length === 1, 'the export never finished', { timeout: 10000 })
    const lines = (await extractText(saved[0] as Uint8Array)).join('\n')
    expect(lines).toContain('Motion')
    expect(lines).not.toContain('Bulb')
    expect(lines).not.toContain('Plug')
  })

  it('keeps the plain export labels when nothing narrows the list', async () => {
    await seedCatalogue()
    const element = await list()

    expect(element.querySelector('[data-export]')?.textContent?.trim()).toBe('Export PDF')
  })

  it('offers the devices whose code names no product as a value of their own', async () => {
    await seedCatalogue()
    at('#/devices?maker=%40unknown')
    const element = await list()

    expect(shown(element)).toEqual(['device:manual'])
    expect(
      element.querySelector('[data-active-filter]')?.textContent?.replace(/\s+/g, ' ').trim(),
    ).toBe('Manufacturer unknown')

    await activateLocale('de')
    await element.updateComplete
    try {
      expect(
        element.querySelector('[data-active-filter]')?.textContent?.replace(/\s+/g, ' ').trim(),
      ).toBe('Hersteller unbekannt')
    } finally {
      await activateLocale('en')
    }
  })

  it('lets a keyboard remove one choice, the room included', async () => {
    // wa-tag's remove button is out of the tab order, so a tag could only be removed by mouse;
    // with the room that meant Clear all, which lifted every other choice too (WCAG 2.1.1).
    await seedCatalogue()
    at('#/devices?room=Hall&maker=IKEA')
    const element = await list()

    const room = element.querySelector('[data-room-filter]') as HTMLElement
    expect(room.tagName).toBe('WA-BUTTON')
    room.focus()
    await userEvent.keyboard('{Enter}')
    expect(window.location.hash).toBe('#/devices?maker=IKEA')
    const maker = page
      .elementLocator(element)
      .getByRole('button', { name: 'Manufacturer: IKEA Remove' })
    await expect.element(maker).toBeInTheDocument()
  })

  it('moves focus to the Filter button after Clear all, rather than dropping it', async () => {
    await seedCatalogue()
    at('#/devices?maker=IKEA')
    const element = await list()

    ;(element.querySelector('[data-clear-filters]') as HTMLElement).click()
    const button = element.querySelector('[data-filter-button]') as HTMLElement
    await waitUntil(
      () => document.activeElement === button,
      'focus was not moved to the Filter button',
    )
  })

  it('says how many a room export and the labels take when the list is narrowed', async () => {
    await seedCatalogue()
    at('#/devices?maker=IKEA')
    const element = await list()

    const hall = element.querySelector('[data-export-room="Hall"]') as HTMLElement
    expect(hall.textContent?.replace(/\s+/g, ' ').trim()).toBe('Export 1 shown in this room')
    expect(element.querySelector('[data-labels]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Labels for 2 shown',
    )
  })

  it('offers no export of nothing when the filters match no device', async () => {
    await seedCatalogue()
    at('#/devices?maker=IKEA&pairing=soft-ap')
    const element = await list()

    expect(shown(element)).toEqual([])
    for (const selector of ['[data-export]', '[data-export-xlsx]', '[data-labels]']) {
      expect(element.querySelector(selector)?.hasAttribute('disabled')).toBe(true)
    }
    expect(element.querySelector('[data-no-filter-match]')).not.toBeNull()
  })

  it('names the selection the labels take, not everything shown (CodeRabbit on #413)', async () => {
    await seedCatalogue()
    at('#/devices?maker=IKEA')
    const element = await list()

    // Labels take the ticked devices when any are ticked, so "Labels for 2 shown" with one
    // ticked would promise a sheet it does not print.
    const box = element.querySelector(
      '[data-device-id="device:bulb"] [data-select]',
    ) as HTMLElement & { checked?: boolean }
    box.checked = true
    box.dispatchEvent(new Event('change', { bubbles: true }))
    await element.updateComplete

    expect(element.querySelector('[data-labels]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Labels for 1 selected',
    )
  })

  it('names the filters, not only the search, when both leave nothing', async () => {
    await seedCatalogue()
    at('#/devices?maker=Eve%20Systems')
    const element = await list()

    await search(element, 'bulb')
    expect(element.querySelector('p.app-empty')?.textContent?.trim()).toBe(
      'Nothing matches “bulb” with the chosen filters.',
    )
  })

  it('closes on Escape and gives focus back to the Filter button', async () => {
    await seedCatalogue()
    const element = await list()
    const button = element.querySelector('[data-filter-button]') as HTMLElement
    const popover = element.querySelector('wa-popover') as HTMLElement & { open: boolean }

    await userEvent.click(button)
    await waitUntil(() => popover.open, 'the popover never opened')
    await userEvent.keyboard('{Escape}')
    await waitUntil(() => !popover.open, 'Escape did not close the popover')
    await waitUntil(
      () => document.activeElement === button || button.matches(':focus-within'),
      'focus did not return to the Filter button',
    )
  })
})
