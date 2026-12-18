/**
 * What of a device may be woven into a layout's SVG (#143, spec *The woven copy*).
 *
 * The woven SVG is made to travel: it is downloaded, mailed, opened in other tools. So the
 * device fields it may carry are listed here, by name, and nothing reaches it any other way.
 * A new device field therefore never reaches the woven copy by accident.
 *
 * @module
 */

import { documentTypeOf, isSafeUuid, uuidOf } from '../documents/ids.js'
import type { DraftDeviceDocument, StoredDevice } from '../documents/types.js'

/**
 * A device as the woven copy sees it: non-secret identity only.
 *
 * `payload` and `manualCode` (the setup codes, encrypted at rest by ADR 0022) cannot be added
 * without changing this type. `serial` and remarks are left out too: they are plaintext in the
 * database, but they are not needed to find a device on a plan, and the file leaves the app.
 *
 * Picked from the draft shape, where `name` and `room` are optional, so that one type covers a
 * complete device and a draft (#358) and an absent field stays absent.
 */
export type WovenDevice = Pick<
  DraftDeviceDocument,
  'name' | 'room' | 'deviceTypeId' | 'productName'
> & {
  /** The part of the id after `device:`; the placement key and the link target. */
  readonly uuid: string
  /** Drafts are woven, marked as drafts (the product owner's decision of 2026-11-24). */
  readonly draft: boolean
}

/**
 * Projects a device onto {@link WovenDevice}, or `undefined` when it cannot be woven.
 *
 * Every field is copied by name: never a spread of the device, which would carry the codes.
 * A field the device lacks is left absent rather than set to `undefined`
 * (`exactOptionalPropertyTypes`).
 *
 * `undefined` for an id that is not a device's, or whose uuid holds characters a placement key
 * and a link cannot: such a device can be neither placed nor linked to.
 */
export function wovenDeviceOf(device: StoredDevice): WovenDevice | undefined {
  const uuid = documentTypeOf(device._id) === 'device' ? uuidOf(device._id) : undefined
  if (uuid === undefined || !isSafeUuid(uuid)) return undefined
  return {
    uuid,
    ...(device.name === undefined ? {} : { name: device.name }),
    ...(device.room === undefined ? {} : { room: device.room }),
    ...(device.deviceTypeId === undefined ? {} : { deviceTypeId: device.deviceTypeId }),
    ...(device.productName === undefined ? {} : { productName: device.productName }),
    draft: device.status === 'draft',
  }
}
