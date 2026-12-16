/**
 * How a device pairs, as tags: the transports it can be found on and whether its pairing needs
 * more than the usual steps.
 *
 * Shared by the device page and the device list's cards (#393), so a device's pairing method
 * reads the same in both places. Neither shows the pairing *code*: these are facts decoded from
 * it, not the secret itself.
 *
 * @module
 */

import { msg } from '@lit/localize'
import { html, type TemplateResult } from 'lit'
import type { PairingFacet, StoredDevice } from '../../domain/index.js'

/**
 * The tags for a device's pairing method, in a fixed order: transports, then the flow.
 *
 * Empty for a device filed from an 11-digit manual code, which carries neither, and for a
 * standard flow with no transport recorded. These are facts, not statuses, so per DESIGN.md's
 * One Status Vocabulary Rule they are neutral, small and without an icon.
 *
 * @param device the device to describe; only `discovery` and `commissioningFlow` are read
 * @returns one tag per fact, possibly none
 */
export function pairingTags(
  device: Pick<StoredDevice, 'discovery' | 'commissioningFlow'>,
): TemplateResult[] {
  // Each tag written out in full: an attribute *name* cannot be a Lit binding, so a helper
  // taking `data-discovery` vs `data-flow` as a parameter would need `unsafeStatic`.
  const tags: (TemplateResult | '')[] = [
    device.discovery?.ble === true
      ? html`<wa-tag size="s" variant="neutral" data-discovery="ble">${pairingLabel('ble')}</wa-tag>`
      : '',
    device.discovery?.softAp === true
      ? html`<wa-tag size="s" variant="neutral" data-discovery="soft-ap">${pairingLabel('soft-ap')}</wa-tag>`
      : '',
    device.discovery?.onNetwork === true
      ? html`<wa-tag size="s" variant="neutral" data-discovery="on-network">${pairingLabel('on-network')}</wa-tag>`
      : '',
    device.commissioningFlow === 'custom'
      ? html`<wa-tag size="s" variant="neutral" data-flow="custom">${pairingLabel('custom')}</wa-tag>`
      : '',
    device.commissioningFlow === 'userActionRequired'
      ? html`<wa-tag size="s" variant="neutral" data-flow="user-action">${pairingLabel('user-action')}</wa-tag>`
      : '',
  ]
  return tags.filter((tag): tag is TemplateResult => tag !== '')
}

/**
 * The words for one pairing method, the same on a tag and in the device list's filter (#394).
 *
 * `standard` has no tag (it is the usual case, so a tag on most devices would say nothing), but
 * the filter offers it, so it has a name here.
 */
export function pairingLabel(method: PairingFacet): string {
  switch (method) {
    case 'standard':
      return msg('Standard pairing')
    case 'user-action':
      return msg('Needs a step on the device first')
    case 'custom':
      return msg('Needs the manufacturer’s app')
    case 'ble':
      return msg('BLE')
    case 'soft-ap':
      return msg('Wi-Fi')
    case 'on-network':
      return msg('On network')
  }
}
