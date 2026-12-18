import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  type DeviceDocument,
  type DraftDeviceDocument,
  documentId,
  type WovenDevice,
  wovenDeviceOf,
} from '../../../src/domain/index.js'

/**
 * The `WovenDevice` projection (#143, spec "The woven copy").
 *
 * The woven SVG is made to travel, so the projection that feeds it names the fields it carries
 * and nothing else. A setup code must never reach it in any form, and neither may the serial
 * or the remarks, which are plaintext but not needed to find a device on a plan.
 */

const UUID = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'
const PAYLOAD = 'MT:Y.K9042C00KA0648G00'
const MANUAL_CODE = '34970112332'
const SERIAL = 'SN-0042-SECRETISH'

/** A device with every field the type has set, so a leak of any of them would show. */
const everyField: DeviceDocument = {
  _id: documentId('device', UUID),
  _rev: '3-abc',
  updatedAt: '2026-11-24T10:00:00.000Z',
  type: 'device',
  name: 'Kitchen ceiling light',
  room: 'Ground Floor/Kitchen',
  spot: 'ceiling, north end',
  manualCode: MANUAL_CODE,
  payload: PAYLOAD,
  vendorId: 0xfff1,
  productId: 0x8000,
  discriminator: 3840,
  payloadVersion: 0,
  commissioningFlow: 'standard',
  discovery: { softAp: false, ble: true, onNetwork: true },
  vendorName: 'Test Vendor',
  vendorPreferredName: 'TestCo',
  productName: 'Extended Color Light',
  deviceTypeId: 266,
  partNumber: 'P-1',
  productUrl: 'https://example.com/p',
  supportUrl: 'https://example.com/s',
  userManualUrl: 'https://example.com/m',
  commissioningFlowUrl: 'https://example.com/f',
  commissioningInstructions: 'Hold the button.',
  factoryResetInstructions: 'Hold it longer.',
  catalogCheckedAt: '2026-11-24T09:00:00.000Z',
  catalogSource: 'found',
  serial: SERIAL,
  installedAt: '2026-11-24',
  addedAt: '2026-11-24T08:00:00.000Z',
  disabled: true,
  disabledAt: '2026-11-24T09:30:00.000Z',
  remarks: [
    {
      id: 'r1',
      text: `code is ${MANUAL_CODE}`,
      authorSub: 'auth0|someone',
      authorName: 'Someone',
      createdAt: '2026-11-24T09:00:00.000Z',
    },
  ],
}

describe('projecting a device for the woven copy', () => {
  it('yields exactly the allowed fields of a device with every field set', () => {
    expect(wovenDeviceOf(everyField)).toEqual({
      uuid: UUID,
      name: 'Kitchen ceiling light',
      room: 'Ground Floor/Kitchen',
      deviceTypeId: 266,
      productName: 'Extended Color Light',
      draft: false,
    })
  })

  it('carries no setup code, in any form, and no serial', () => {
    const text = JSON.stringify(wovenDeviceOf(everyField))

    expect(text).not.toContain('MT:')
    expect(text).not.toContain(MANUAL_CODE)
    expect(text).not.toContain('3497-011-2332')
    expect(text).not.toContain(SERIAL)
  })

  it('marks a draft, and leaves out what the draft does not have yet', () => {
    const {
      name: _name,
      room: _room,
      deviceTypeId: _type,
      productName: _product,
      ...rest
    } = everyField
    const draft: DraftDeviceDocument = { ...rest, status: 'draft' }

    const woven = wovenDeviceOf(draft)

    expect(woven).toEqual({ uuid: UUID, draft: true })
    // Absent, not `undefined`: with exactOptionalPropertyTypes the two are different shapes.
    expect(woven).not.toHaveProperty('name')
    expect(woven).not.toHaveProperty('room')
  })

  it.each([
    ['not a device id', 'layout:abc'],
    ['a uuid a link cannot carry', 'device:a/b'],
  ])('projects nothing for %s', (_label, id) => {
    // A placement key and the device link are both limited to letters, digits, `-` and `_`;
    // a device outside that cannot be placed or linked, so it is not woven.
    expect(wovenDeviceOf({ ...everyField, _id: id })).toBeUndefined()
  })

  it('has a type that cannot hold a code', () => {
    // A field added to the device type never reaches the woven copy by accident; adding one
    // here means changing this list.
    expectTypeOf<keyof WovenDevice>().toEqualTypeOf<
      'uuid' | 'name' | 'room' | 'deviceTypeId' | 'productName' | 'draft'
    >()
  })
})
