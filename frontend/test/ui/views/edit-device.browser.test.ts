import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/combobox/combobox.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/input/input.js'
import '@awesome.me/webawesome-pro/dist/components/option/option.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { ProjectRepositories } from '../../../src/data/index.js'
import {
  CATALOG_FIELD_KEYS,
  type DeviceDocument,
  type StoredDevice,
  TEST_VENDOR_NAME,
  type Unsaved,
} from '../../../src/domain/index.js'
import { PROJECT_CHANGED, PROJECT_DATA_CHANGED } from '../../../src/ui/current-project.js'
import { activateLocale } from '../../../src/ui/i18n/localization.js'
import type { EditDeviceView } from '../../../src/ui/views/edit-device.js'
import '../../../src/ui/views/edit-device.js'
import { browserDatabase, type TestDatabase } from '../support/browser-database.js'
import { lockedDatabase } from '../support/locked-database.js'

/** The verified reference device; see `test/domain/matter/payload.test.ts`. */
const PAYLOAD = 'MT:Y.K9042C00KA0648G00'
const LONG_CODE = '749701123365521327687'
const UUID = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
const DEVICE_ID = `device:${UUID}`

let database: TestDatabase

beforeEach(() => {
  database = browserDatabase()
})

afterEach(async () => {
  await database.destroy()
})

const lamp = (extra: Partial<DeviceDocument> = {}): Unsaved<DeviceDocument> => ({
  _id: DEVICE_ID,
  type: 'device',
  name: 'Kitchen ceiling light',
  room: 'Ground Floor/Kitchen',
  payload: PAYLOAD,
  manualCode: LONG_CODE,
  vendorId: 0xfff1,
  productId: 0x8000,
  discriminator: 3840,
  spot: 'ceiling, north end',
  serial: 'SN-000123',
  installedAt: '2026-08-19',
  addedAt: '2026-08-19T08:00:00.000Z',
  disabled: false,
  remarks: [],
  ...extra,
})

/** The id of the device {@link seed} files in the hall, so the hall is a room (ADR 0021). */
const HALL_ID = 'device:0-hall'

/** Saves `device`, and a second device so a second room exists to move it to. */
async function seed(device: Unsaved<DeviceDocument> = lamp()): Promise<void> {
  await database.repositories.devices.save(
    lamp({ _id: HALL_ID, name: 'Hall sensor', room: 'Ground Floor/Hall' }),
  )
  await database.repositories.devices.save(device)
}

/** The real repositories, with every device write refused - a full disk, a locked database. */
function refusingWrites(): ProjectRepositories {
  const real = database.repositories
  return {
    ...real,
    devices: {
      ...real.devices,
      save: async () => {
        throw new Error('storage refused the write')
      },
    },
  }
}

async function form(
  uuid = UUID,
  repositories: ProjectRepositories = database.repositories,
): Promise<EditDeviceView> {
  await Promise.all([
    customElements.whenDefined('wa-input'),
    customElements.whenDefined('wa-combobox'),
    customElements.whenDefined('wa-option'),
  ])
  const element = (await fixture(
    html`<edit-device-view uuid=${uuid} .repositories=${repositories}></edit-device-view>`,
  )) as EditDeviceView
  await waitUntil(() => element.loaded, 'the edit form never finished its read')
  await element.updateComplete
  return element
}

/** What a control currently shows. The point of most of these tests is that this is prefilled. */
function shown(element: HTMLElement, field: string): string {
  const control = element.querySelector(`[data-field="${field}"]`) as { value?: unknown } | null
  return typeof control?.value === 'string' ? control.value : ''
}

function fill(element: HTMLElement, field: string, value: string): void {
  const control = element.querySelector(`[data-field="${field}"]`) as { value?: string } | null
  if (control === null) throw new Error(`no control for field "${field}"`)
  control.value = value
}

/**
 * Types a room path, which for a combobox is `inputValue` and not `value`.
 *
 * Setting `value` to a path with no matching option does not select it — the component
 * rejects it and leaves `value` as `null` — so a test using `fill` here would exercise a state
 * no user can produce. See lesson L22.
 */
function typeRoom(element: HTMLElement, path: string): void {
  const combobox = element.querySelector('[data-field="room"]') as { inputValue?: string } | null
  if (combobox === null) throw new Error('no room combobox')
  combobox.inputValue = path
}

async function submit(element: HTMLElement, settled: () => boolean | Promise<boolean>) {
  // As a person would: only once Save is enabled again. A refused save shows its warning before
  // its re-read has finished, and a submit while the form is still saving is ignored — so a
  // retry sent on the warning alone raced the re-read and was dropped on a slow machine.
  await waitUntil(
    () => element.querySelector('wa-button[type="submit"]')?.hasAttribute('disabled') === false,
    'the form was still saving',
    { timeout: 3000 },
  )
  element
    .querySelector('form')
    ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await waitUntil(settled, 'the form never settled after submit', { timeout: 3000 })
}

const stored = async (): Promise<StoredDevice> => {
  const device = await database.repositories.devices.get(DEVICE_ID)
  if (device === undefined) throw new Error('the device is gone')
  return device
}

describe('the catalogue names', () => {
  it('shows manufacturer and product read-only, and keeps them through a save', async () => {
    await seed(lamp({ vendorName: 'Aqara', vendorPreferredName: 'Aqara Home', productName: 'P2' }))
    const element = await form()

    expect(element.querySelector('[data-catalog-manufacturer]')?.textContent).toBe('Aqara Home')
    expect(element.querySelector('[data-catalog-product]')?.textContent).toBe('P2')
    expect(element.querySelector('[data-catalog] wa-input, [data-catalog] input')).toBeNull()
    // #238: each read-only label is the term its value defines, not a caption beside it.
    expect(element.querySelector('[data-catalog]')?.tagName).toBe('DL')
    const manufacturer = element.querySelector('[data-catalog-manufacturer]')
    expect(manufacturer?.tagName).toBe('DD')
    expect(manufacturer?.previousElementSibling?.tagName).toBe('DT')
    expect(manufacturer?.previousElementSibling?.textContent?.trim()).toBe('Manufacturer')
    expect(
      element.querySelector('[data-catalog-product]')?.previousElementSibling?.textContent,
    ).toContain('Product')

    await submit(element, async () => (await stored())._rev?.startsWith('2-') === true)
    expect((await stored()).vendorPreferredName).toBe('Aqara Home')
  })

  it('says "Test vendor" in German, and saves it back in English', async () => {
    await seed(lamp({ vendorName: TEST_VENDOR_NAME }))
    await activateLocale('de')
    try {
      const element = await form()
      expect(element.querySelector('[data-catalog-manufacturer]')?.textContent).toBe(
        'Testhersteller',
      )
      await submit(element, async () => (await stored())._rev?.startsWith('2-') === true)
    } finally {
      await activateLocale('en')
    }
    expect((await stored()).vendorName).toBe(TEST_VENDOR_NAME)
  })
})

describe('the catalogue block', () => {
  /** Every field a lookup writes, each with a value that cannot be mistaken for another. */
  const BLOCK = {
    vendorName: 'Aqara',
    vendorPreferredName: 'Aqara Home',
    productName: 'Aqara Door and Window Sensor P2',
    deviceTypeId: 21,
    partNumber: 'AS056',
    productUrl: 'https://www.aqara.com/en/products.html',
    supportUrl: 'https://www.aqara.com/support',
    userManualUrl: 'https://www.aqara.com/manual.pdf',
    commissioningFlowUrl: 'https://www.aqara.com/pairing',
    commissioningInstructions: '1. Power it.',
    factoryResetInstructions: 'Hold the button.',
    catalogCheckedAt: '2026-10-05T16:20:00.000Z',
    catalogSource: 'found',
  } as const satisfies Pick<DeviceDocument, (typeof CATALOG_FIELD_KEYS)[number]>

  it('is not rewritten by an edit: every field survives a rename, as it was', async () => {
    await seed(lamp(BLOCK))
    const element = await form()
    fill(element, 'name', 'Kitchen spotlight')

    await submit(element, async () => (await stored()).name === 'Kitchen spotlight')

    const device = await stored()
    // The positive control: the block under test is the whole block, not a sample of it.
    expect(Object.keys(BLOCK).sort()).toEqual([...CATALOG_FIELD_KEYS].sort())
    for (const key of CATALOG_FIELD_KEYS) expect(device[key], key).toEqual(BLOCK[key])
  })
})

describe('opening the edit form', () => {
  it('shows what is already recorded', async () => {
    await seed()
    const element = await form()

    expect(shown(element, 'name')).toBe('Kitchen ceiling light')
    expect(shown(element, 'spot')).toBe('ceiling, north end')
    expect(shown(element, 'serial')).toBe('SN-000123')
    expect(shown(element, 'installed-at')).toBe('2026-08-19')
    expect(shown(element, 'room')).toBe('Ground Floor/Kitchen')
  })

  it('offers no way to change the setup code', async () => {
    // The derived fields — payload, vendor, product, discriminator — agree with the pairing
    // code or the QR silently fails to commission. There is no control that can separate them.
    await seed()
    const element = await form()

    expect(element.querySelector('[data-field="credential"]')).toBeNull()
    expect(element.querySelector('[data-manual-code]')?.textContent?.trim()).toBe(LONG_CODE)
  })

  it('says so when there is no such device', async () => {
    await seed()
    const element = await form('11111111-2222-3333-4444-555555555555')

    expect(element.querySelector('form')).toBeNull()
    expect(element.textContent).toContain('Device not found')
  })
})

describe('one page, not steps', () => {
  it('still shows every field on one page', async () => {
    // Editing is usually one field; four screens to rename a device would be worse (#349).
    await seed()
    const element = await form()

    expect(element.querySelector('wa-stepper')).toBeNull()
    for (const field of ['name', 'room', 'spot', 'serial', 'installed-at']) {
      expect(element.querySelector(`[data-field="${field}"]`), field).not.toBeNull()
    }
  })
})

describe('saving an edit', () => {
  it('renames the device and leaves its code alone', async () => {
    await seed()
    const element = await form()
    fill(element, 'name', 'Kitchen spotlight')

    await submit(element, async () => (await stored()).name === 'Kitchen spotlight')

    const device = await stored()
    expect(device.payload).toBe(PAYLOAD)
    expect(device.manualCode).toBe(LONG_CODE)
    expect(device.discriminator).toBe(3840)
    expect(device.addedAt).toBe('2026-08-19T08:00:00.000Z')
  })

  it('moves the device into another existing room, spelled as that room is', async () => {
    // Typed in other capitals on purpose: `matchRoom` files it under the existing spelling
    // rather than starting a second one.
    await seed()
    const element = await form()
    typeRoom(element, 'ground floor / HALL')

    await submit(element, async () => (await stored()).room !== 'Ground Floor/Kitchen')

    expect((await stored()).room).toBe('Ground Floor/Hall')
  })

  it('moves the device somewhere new by typing the path', async () => {
    await seed()
    const element = await form()
    typeRoom(element, 'First Floor/Study')

    await submit(element, async () => (await stored()).room !== 'Ground Floor/Kitchen')

    expect((await stored()).room).toBe('First Floor/Study')
  })

  it('moves the device to a room typed over the current one and left, on a real keyboard (#355)', async () => {
    // The edit form opens with the device's room picked, so this is the everyday move: focus
    // the room, type the new one over it, Tab away, Save. A combobox that only accepts options
    // restores the picked room on blur, and the move silently did not happen.
    await seed()
    const element = await form()
    const combobox = element.querySelector('[data-field="room"]') as HTMLElement & {
      inputValue?: unknown
    }

    // Focusing the field selects its text, so typing replaces the room shown.
    combobox.focus()
    await userEvent.keyboard('First Floor/Study')
    await userEvent.keyboard('{Tab}')
    await element.updateComplete
    expect(combobox.inputValue).toBe('First Floor/Study')

    await submit(element, async () => (await stored()).room !== 'Ground Floor/Kitchen')

    expect((await stored()).room).toBe('First Floor/Study')
  })

  it('refuses a room typed, left, then cleared and left again, rather than saving the old text', async () => {
    // With custom values allowed, a typed room becomes the combobox's `value`, and clearing the
    // field does not take it away: the component only drops values that match an option. The
    // field is empty, so the save must say the room is missing, not file it under "Study".
    await seed()
    const element = await form()
    const combobox = element.querySelector('[data-field="room"]') as HTMLElement & {
      value?: unknown
    }
    combobox.focus()
    await userEvent.keyboard('First Floor/Study')
    await userEvent.keyboard('{Tab}')
    await waitUntil(() => combobox.value === 'First Floor/Study', 'the typed room never landed')

    combobox.focus()
    await userEvent.keyboard('{Backspace}')
    await userEvent.keyboard('{Tab}')
    await element.updateComplete

    await submit(element, () => element.querySelector('[data-error]') !== null)

    expect(element.error?.field).toBe('room')
    expect((await stored()).room).toBe('Ground Floor/Kitchen')
  })

  it('shows the device in its own spelling of a room spelled more than one way', async () => {
    // The combobox offers one spelling per room and refuses a value that matches no option, so
    // the device's own spelling has to be offered too or the field would come up blank.
    await database.repositories.devices.save(
      lamp({ _id: HALL_ID, name: 'Other lamp', room: 'ground floor/kitchen' }),
    )
    await database.repositories.devices.save(lamp({ room: 'GROUND FLOOR/KITCHEN' }))
    const element = await form()

    await waitUntil(
      () => shown(element, 'room') === 'GROUND FLOOR/KITCHEN',
      "the room field never showed the device's own spelling",
    )
  })

  it('removes a spot that was cleared rather than storing an empty one', async () => {
    await seed()
    const element = await form()
    fill(element, 'spot', '')

    await submit(element, async () => (await stored()).spot === undefined)

    expect(await stored()).not.toHaveProperty('spot')
  })

  it('keeps a disabled device disabled', async () => {
    await seed(lamp({ disabled: true, disabledAt: '2026-08-20T09:00:00.000Z' }))
    const element = await form()
    fill(element, 'name', 'Renamed while out of service')

    await submit(element, async () => (await stored()).name === 'Renamed while out of service')

    const device = await stored()
    expect(device.disabled).toBe(true)
    expect(device.disabledAt).toBe('2026-08-20T09:00:00.000Z')
  })

  it('reports an unusable field without writing anything', async () => {
    await seed()
    const element = await form()
    const before = await stored()
    fill(element, 'name', '   ')

    await submit(element, () => element.querySelector('[data-error]') !== null)

    expect((await stored())._rev).toBe(before._rev)
  })

  it('keeps what the user typed when a field is rejected', async () => {
    // The one thing a validation error must not do. Binding `.value` in the template would
    // make Lit rewrite every control on the error re-render, silently discarding the edit.
    await seed()
    const element = await form()
    fill(element, 'name', '   ')
    fill(element, 'serial', 'SN-EDITED')

    await submit(element, () => element.querySelector('[data-error]') !== null)
    await element.updateComplete

    expect(shown(element, 'serial')).toBe('SN-EDITED')
  })
})

describe('the mandatory fields', () => {
  it('marks the name, room and installation date, and nothing else', async () => {
    // The setup code is not editable here, so of the add form's four only three remain.
    await seed()
    const element = await form()
    const required = [...element.querySelectorAll('[data-field][required]')]
      .map((control) => control.getAttribute('data-field'))
      .sort()
    expect(required).toEqual(['installed-at', 'name', 'room'])
    expect(element.querySelector('[data-field="spot"]')?.hasAttribute('required')).toBe(false)
    expect(element.querySelector('[data-field="serial"]')?.hasAttribute('required')).toBe(false)
  })

  it('says once what the asterisk means', async () => {
    await seed()
    const element = await form()
    expect(element.querySelector('[data-required-note]')?.textContent?.trim()).toBe(
      'Fields marked * are required.',
    )
    expect(element.querySelector('form')?.hasAttribute('novalidate')).toBe(true)
  })
})

describe('navigating between devices', () => {
  it('loads the device the route now names', async () => {
    // The shell reuses one element and updates its `uuid`. Without a reload on that change
    // this form would be editing the device the user navigated away from — and unlike the
    // read-only device page, it would then *write* it.
    const other = '11111111-2222-3333-4444-555555555555'
    await seed()
    await database.repositories.devices.save(
      lamp({ _id: `device:${other}`, name: 'Hall sensor', room: 'Ground Floor/Hall' }),
    )

    const element = await form()
    element.uuid = other

    await waitUntil(
      () => shown(element, 'name') === 'Hall sensor',
      'the form kept showing the device it came from',
      { timeout: 3000 },
    )
    expect(shown(element, 'room')).toBe('Ground Floor/Hall')
  })
})

describe('a device in a project locked on this device', () => {
  it('shows "Available after next sync" instead of a blank pairing code', async () => {
    const encrypted = await lockedDatabase()
    try {
      await encrypted.unlocked.devices.save(lamp())
      const element = await form(UUID, encrypted.locked)

      expect(element.querySelector('[data-manual-code]')).toBeNull()
      expect(element.querySelector('[data-code-pending]')?.textContent).toContain(
        'Available after next sync',
      )
    } finally {
      await encrypted.destroy()
    }
  })

  it('says the edit is refused until the key arrives, and keeps what was typed', async () => {
    const encrypted = await lockedDatabase()
    try {
      await encrypted.unlocked.devices.save(lamp())
      const element = await form(UUID, encrypted.locked)
      fill(element, 'name', 'Kitchen spotlight')

      await submit(element, () => element.querySelector('[data-save-locked]') !== null)

      expect(element.querySelector('[data-save-failed]')).toBeNull()
      expect(shown(element, 'name')).toBe('Kitchen spotlight')
      expect((await encrypted.unlocked.devices.get(DEVICE_ID))?.name).toBe('Kitchen ceiling light')
    } finally {
      await encrypted.destroy()
    }
  })
})

describe('a device read while locked, saved after the key arrived', () => {
  // The F7 finding: the form holds the locked read, and once the key is in hand the cipher
  // would encrypt what that read has — no codes. The marker rides through `planDeviceEdit`, so
  // the repository refuses it; the form says so, and re-reads, so the next attempt works.
  it('refuses the stale read, keeps the stored codes, and succeeds on the retry', async () => {
    const encrypted = await lockedDatabase()
    try {
      await encrypted.unlocked.devices.save(lamp())
      const element = await form(UUID, encrypted.unlockable)
      encrypted.unlock()
      fill(element, 'name', 'Kitchen spotlight')

      await submit(element, () => element.querySelector('[data-save-locked]') !== null)

      const raw = (await encrypted.raw.get(DEVICE_ID)) as unknown as Record<string, unknown>
      expect(raw.payload).toMatch(/^enc:v1:/)
      expect(raw.manualCode).toMatch(/^enc:v1:/)
      expect(raw).not.toHaveProperty('locked')
      expect(shown(element, 'name')).toBe('Kitchen spotlight')

      // The failed write re-read the device under the key: the retry saves, codes intact.
      window.location.hash = '#/sentinel'
      await submit(element, () => window.location.hash === `#/devices/${UUID}`)
      const saved = await encrypted.unlocked.devices.get(DEVICE_ID)
      expect(saved?.name).toBe('Kitchen spotlight')
      expect(saved?.payload).toBe(PAYLOAD)
      expect(saved?.manualCode).toBe(LONG_CODE)
    } finally {
      await encrypted.destroy()
    }
  })
})

describe('a locked refusal on the edit form, once the key arrives', () => {
  it('clears when the project’s documents change, and the retry saves with the codes', async () => {
    const encrypted = await lockedDatabase()
    try {
      await encrypted.unlocked.devices.save(lamp())
      const element = await form(UUID, encrypted.unlockable)
      fill(element, 'name', 'Kitchen spotlight')
      await submit(element, () => element.querySelector('[data-save-locked]') !== null)

      encrypted.unlock()
      window.dispatchEvent(new CustomEvent(PROJECT_DATA_CHANGED))

      await waitUntil(
        () => element.querySelector('[data-save-locked]') === null,
        'the stale refusal stayed on screen after the key arrived',
      )
      // The re-read replaced the locked copy without refilling what was typed.
      expect(shown(element, 'name')).toBe('Kitchen spotlight')
      window.location.hash = '#/sentinel'
      await submit(element, () => window.location.hash === `#/devices/${UUID}`)
      const saved = await encrypted.unlocked.devices.get(DEVICE_ID)
      expect(saved?.name).toBe('Kitchen spotlight')
      expect(saved?.manualCode).toBe(LONG_CODE)
    } finally {
      await encrypted.destroy()
    }
  })
})

describe('a write storage refuses', () => {
  it('stays on the form and says so, rather than navigating as though it saved', async () => {
    await seed()
    const element = await form(UUID, refusingWrites())
    fill(element, 'name', 'Kitchen spotlight')

    await submit(element, () => element.querySelector('[data-save-failed]') !== null)

    expect((await stored()).name).toBe('Kitchen ceiling light')
    // The one thing that must survive a failed save is the work the user just did.
    expect(shown(element, 'name')).toBe('Kitchen spotlight')
  })

  it('says nothing about a field, because no field was wrong', async () => {
    // A storage failure dressed up as a validation error sends the user hunting through
    // controls that were all correct.
    await seed()
    const element = await form(UUID, refusingWrites())

    await submit(element, () => element.querySelector('[data-save-failed]') !== null)

    expect(element.querySelector('[data-error]')).toBeNull()
  })
})

describe('switching project while a save is planned', () => {
  afterEach(() => {
    window.location.hash = ''
  })

  it('writes nothing when the project changes during the room re-read', async () => {
    // The edit form re-reads the rooms before it plans, like the add form; a switch in that
    // wait must not write this project's device into the next one (#291 review).
    await seed()
    const real = database.repositories
    let release: (devices: StoredDevice[]) => void = () => {}
    const reread = new Promise<StoredDevice[]>((settle) => {
      release = settle
    })
    let lists = 0
    let saves = 0
    const repositories: ProjectRepositories = {
      ...real,
      devices: {
        ...real.devices,
        list: () => (++lists === 1 ? real.devices.list() : reread),
        save: async (device) => {
          saves += 1
          return real.devices.save(device)
        },
      },
    }
    const element = await form(UUID, repositories)
    fill(element, 'name', 'Renamed under the old project')

    element
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitUntil(() => lists >= 2, 'the save never re-read the rooms')
    window.dispatchEvent(new CustomEvent(PROJECT_CHANGED))
    release(await real.devices.list())
    await waitUntil(() => !element.saving, 'the save never settled')

    expect(saves).toBe(0)
    expect((await stored()).name).toBe('Kitchen ceiling light')
  })
})

/**
 * Replication brought documents down, or Refresh was pressed. The form deliberately does not
 * re-read: that would overwrite what somebody is typing.
 */
describe('when the project’s documents change', () => {
  it('keeps what was typed', async () => {
    await seed()
    const element = await form()
    fill(element, 'name', 'Half-typed name')
    const stored = await database.repositories.devices.get(DEVICE_ID)
    if (stored === undefined) throw new Error('not seeded')
    await database.repositories.devices.save({ ...stored, name: 'Renamed elsewhere' })

    window.dispatchEvent(new CustomEvent(PROJECT_DATA_CHANGED))
    // Long enough for a re-read and a refill to land, had either been started.
    await new Promise((resolve) => setTimeout(resolve, 200))
    await element.updateComplete

    expect(shown(element, 'name')).toBe('Half-typed name')
  })
})

describe('a draft (#358)', () => {
  it('is sent to the add form to be finished, not edited here', async () => {
    history.replaceState(null, '', `#/devices/${UUID}/edit`)
    await database.repositories.devices.save({
      _id: DEVICE_ID,
      type: 'device',
      status: 'draft',
      name: 'Hall sensor',
      addedAt: '2026-11-24T09:00:00.000Z',
      disabled: false,
      remarks: [],
    } as Unsaved<StoredDevice>)
    await customElements.whenDefined('wa-input')
    await fixture(
      html`<edit-device-view uuid=${UUID} .repositories=${database.repositories}></edit-device-view>`,
    )

    await waitUntil(() => location.hash === `#/devices/${UUID}/finish`, `at ${location.hash}`)
  })
})
