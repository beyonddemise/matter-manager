// The theme and the application's stylesheet, as `main.ts` loads them. Without them there is no
// layout to measure: every claim in this file is geometry that only exists once the CSS applies.
import '@awesome.me/webawesome-pro/dist/styles/webawesome.css'
import '@awesome.me/webawesome-pro/dist/styles/themes/glossy.css'
import '@awesome.me/webawesome-pro/dist/styles/color/palettes/anodized.css'
import '@awesome.me/webawesome-pro/dist/components/badge/badge.js'
import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/card/card.js'
import '@awesome.me/webawesome-pro/dist/components/checkbox/checkbox.js'
import '@awesome.me/webawesome-pro/dist/components/checkbox-group/checkbox-group.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/input/input.js'
import '@awesome.me/webawesome-pro/dist/components/popover/popover.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { DeviceDocument, Unsaved } from '../../../src/domain/index.js'
import { useBundledIcons } from '../../../src/ui/icons/library.js'
import '../../../src/ui/styles/app.css'
import type { DeviceListView } from '../../../src/ui/views/device-list.js'
import '../../../src/ui/views/device-list.js'
import { browserDatabase, type TestDatabase } from '../support/browser-database.js'

/**
 * #393: the device cards at phone width, measured through the page's real stylesheets.
 *
 * WCAG 2.2 AA asks for reflow at 320 CSS pixels (1.4.10) and targets of at least 24 by 24
 * (2.5.8). Phone width is the main case: a device is looked up standing in front of it.
 */

let database: TestDatabase

beforeEach(async () => {
  useBundledIcons()
  database = browserDatabase()
  await page.viewport(320, 640)
})

afterEach(async () => {
  await page.viewport(1280, 800)
  await database.destroy()
})

const device = (
  id: string,
  name: string,
  extra: Partial<DeviceDocument> = {},
): Unsaved<DeviceDocument> => ({
  _id: id,
  type: 'device',
  name,
  room: 'Hall',
  manualCode: '34970112332',
  installedAt: '2026-08-26',
  addedAt: '2026-08-26T09:00:00.000Z',
  disabled: false,
  remarks: [],
  ...extra,
})

/** The list in a 320px-wide column, waited past its first read. */
async function list(): Promise<DeviceListView> {
  const element = (await fixture(
    html`<device-list-view .repositories=${database.repositories}></device-list-view>`,
  )) as DeviceListView
  await waitUntil(() => element.loaded, 'the device list never finished its first read')
  await element.updateComplete
  return element
}

describe('the device cards at 320 CSS pixels (#393)', () => {
  it('stack in one column without scrolling sideways', async () => {
    await database.repositories.devices.save(
      device('device:long', 'A device with a rather long name for a small screen', {
        vendorPreferredName: 'Manufacturer with a long company name',
        productName: 'Product with an equally long product name',
        catalogSource: 'found',
        catalogCheckedAt: '2026-12-01T09:00:00.000Z',
        spot: 'behind the cabinet above the fridge',
        discovery: { softAp: true, ble: true, onNetwork: true },
        commissioningFlow: 'userActionRequired',
      }),
    )
    await database.repositories.devices.save(device('device:short', 'Short'))
    const element = await list()

    const [first, second] = ['device:long', 'device:short'].map((id) =>
      (element.querySelector(`[data-device-id="${id}"]`) as HTMLElement).getBoundingClientRect(),
    )
    // One column: the second card sits under the first, not beside it.
    expect(second?.top).toBeGreaterThanOrEqual(first?.bottom ?? 0)
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320)
  })

  it('give the name link and the checkbox targets of at least 24 by 24 pixels', async () => {
    // A three-letter name is the hard case: the link is only as wide as its text.
    await database.repositories.devices.save(device('device:fan', 'Fan'))
    const element = await list()

    const card = element.querySelector('[data-device-id="device:fan"] wa-card') as HTMLElement
    const link = card.querySelector('h3 a') as HTMLElement
    const box = card.querySelector('[data-select]') as HTMLElement
    const control = box.shadowRoot?.querySelector('[part~="checkbox"]') as HTMLElement
    for (const target of [link, control]) {
      const { width, height } = target.getBoundingClientRect()
      expect(width).toBeGreaterThanOrEqual(24)
      expect(height).toBeGreaterThanOrEqual(24)
    }
  })
})

describe('the filter popover at 320 CSS pixels (#394)', () => {
  it('opens inside the viewport, however long the names it offers', async () => {
    await database.repositories.devices.save(
      device('device:a', 'A', {
        vendorPreferredName: 'A manufacturer with a name long enough to wrap twice on a phone',
        productName: 'And a product name that is no shorter than the manufacturer’s',
        catalogSource: 'found',
        catalogCheckedAt: '2026-12-01T09:00:00.000Z',
        discovery: { softAp: true, ble: true, onNetwork: true },
        commissioningFlow: 'userActionRequired',
      }),
    )
    const element = await list()
    const popover = element.querySelector('wa-popover') as HTMLElement & { open: boolean }

    await userEvent.click(element.querySelector('[data-filter-button]') as HTMLElement)
    await waitUntil(() => popover.open, 'the popover never opened')
    const body = popover.shadowRoot?.querySelector('[part~="body"]') as HTMLElement
    await waitUntil(() => body.getBoundingClientRect().width > 0, 'the popover never laid out')

    const { left, right } = body.getBoundingClientRect()
    expect(left).toBeGreaterThanOrEqual(0)
    expect(right).toBeLessThanOrEqual(320)
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320)
  })
  it('scrolls inside itself rather than running off the screen with many values', async () => {
    for (let index = 0; index < 30; index += 1) {
      await database.repositories.devices.save(
        device(`device:${index}`, `Device ${index}`, {
          vendorPreferredName: `Manufacturer ${index}`,
          productName: `Product ${index}`,
          catalogSource: 'found',
          catalogCheckedAt: '2026-12-01T09:00:00.000Z',
        }),
      )
    }
    const element = await list()
    const popover = element.querySelector('wa-popover') as HTMLElement & { open: boolean }

    await userEvent.click(element.querySelector('[data-filter-button]') as HTMLElement)
    await waitUntil(() => popover.open, 'the popover never opened')
    const body = popover.shadowRoot?.querySelector('[part~="body"]') as HTMLElement
    await waitUntil(() => body.getBoundingClientRect().height > 0, 'the popover never laid out')

    const { top, bottom } = body.getBoundingClientRect()
    expect(top).toBeGreaterThanOrEqual(0)
    expect(bottom).toBeLessThanOrEqual(640)
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight)
  })
})
