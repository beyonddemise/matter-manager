/**
 * The device list's filters, as an address: `#/devices?room=Ground%20Floor%2FKitchen`, and since
 * #394 `&maker=IKEA&maker=Eve&product=…&pairing=ble`, each value repeated per choice, and since
 * #428 `&disabled=1` when disabled devices are shown too.
 *
 * In the address rather than in the view's state, so Back undoes a filter, a reload keeps it and
 * a shared link shows the same list. The Rooms page writes the room; the device list reads and
 * writes the rest. Kept apart from both, so neither view imports the other.
 *
 * @module
 */

import { type DeviceFacets, PAIRING_FACETS, type PairingFacet } from '../../domain/index.js'

/** Every facet property present, possibly empty: what the view reads back. */
export interface ListFacets {
  readonly makers: readonly string[]
  readonly products: readonly string[]
  readonly pairing: readonly PairingFacet[]
}

/** What the address says about the list: a room, the facet choices, and "show disabled". */
export interface ListFilters {
  readonly room?: string
  readonly facets: ListFacets
  /**
   * Whether disabled devices are shown too (#428). In the address because it changes what the
   * list shows and what an export holds, which a reload or a shared link must not lose.
   */
  readonly disabled: boolean
}

/** The value `disabled` takes in the address when they are shown; any other is ignored. */
const SHOWN = '1'

/** The query after `?` in a hash route, or an empty one. */
function queryOf(hash: string): URLSearchParams {
  const at = hash.indexOf('?')
  return new URLSearchParams(at === -1 ? '' : hash.slice(at + 1))
}

/** The trimmed, non-blank, first-seen values of one parameter. */
function valuesOf(query: URLSearchParams, name: string): string[] {
  const values = query.getAll(name).map((value) => value.trim())
  return [...new Set(values.filter((value) => value !== ''))]
}

const KNOWN_PAIRING: ReadonlySet<string> = new Set(PAIRING_FACETS)

/**
 * Everything the address filters the device list by.
 *
 * Unknown pairing values, blanks and repeats are dropped rather than reported: an address is
 * typed, pasted and kept in bookmarks, and an old or mangled one should still open the list.
 * Manufacturer and product names are kept as given; one nothing matches shows as a removable
 * tag, so the reason for an empty list is on screen.
 *
 * @param hash `location.hash`
 */
export function filtersFromHash(hash: string): ListFilters {
  const query = queryOf(hash)
  const room = roomFromHash(hash)
  const facets: ListFacets = {
    makers: valuesOf(query, 'maker'),
    products: valuesOf(query, 'product'),
    pairing: valuesOf(query, 'pairing').filter((value): value is PairingFacet =>
      KNOWN_PAIRING.has(value),
    ),
  }
  const disabled = query.get('disabled') === SHOWN
  return room === undefined ? { facets, disabled } : { room, facets, disabled }
}

/**
 * The address of the device list with these filters; `#/devices` when there are none.
 *
 * @param filters the room, if any, the facet choices and "show disabled"; an absent property is
 *   no choice
 */
export function devicesHref(filters: {
  readonly room?: string
  readonly facets: DeviceFacets
  readonly disabled?: boolean
}): string {
  const query = new URLSearchParams()
  if (filters.room !== undefined) query.append('room', filters.room)
  for (const maker of filters.facets.makers ?? []) query.append('maker', maker)
  for (const product of filters.facets.products ?? []) query.append('product', product)
  for (const method of filters.facets.pairing ?? []) query.append('pairing', method)
  if (filters.disabled === true) query.append('disabled', SHOWN)
  const text = query.toString()
  return text === '' ? '#/devices' : `#/devices?${text}`
}

/**
 * The room the address filters the list to: `#/devices?room=Ground%20Floor%2FKitchen`.
 *
 * `undefined` when there is no `room` parameter or it is blank. The router ignores the query
 * (`router/match.ts`), so the route stays `/devices` and only this view reads it.
 *
 * @param hash `location.hash`
 */
export function roomFromHash(hash: string): string | undefined {
  const at = hash.indexOf('?')
  if (at === -1) return undefined
  const room = new URLSearchParams(hash.slice(at + 1)).get('room')?.trim()
  return room === undefined || room === '' ? undefined : room
}

/** The address of the device list filtered to one room. What the Rooms page links to. */
export function devicesInRoomHref(path: string): string {
  return `#/devices?${new URLSearchParams({ room: path }).toString()}`
}
