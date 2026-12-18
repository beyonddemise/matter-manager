/**
 * Turning a flat list of devices into the thing a person actually reads: rooms, in order, with
 * what they contain.
 *
 * Grouping, searching and filtering are decisions over plain data, so they live here rather
 * than in the view. That is not tidiness — it is what makes "search matches the room path"
 * testable in a millisecond with no DOM, and it is the same split that `planNewDevice` uses.
 * The view's job is left as rendering what this returns.
 *
 * @module
 */

import { manufacturerName, TEST_VENDOR_NAME } from '../catalog/copy.js'
import { compareRoomPaths, isWithinRoom, roomPathKey } from '../rooms/path.js'
import { foldForComparison } from '../text/fold.js'
import type { StoredDevice } from './types.js'

/** One room and the devices in it, as the list renders them. */
export interface DeviceGroup {
  /** The room's `roomPathKey`, or `''` for devices with no room. Unique within one browse. */
  readonly key: string
  /**
   * The room's first spelling, or `''` for devices with no room. See {@link browseDevices}.
   *
   * What a heading's breadcrumb and an export selection are built from. Any spelling would do
   * for the selection, since rooms are matched by key.
   */
  readonly path: string
  /** Every spelling the devices here carry, in path order; empty for devices with no room. */
  readonly spellings: readonly string[]
  /** Never empty: a group with nothing in it is not produced. */
  readonly devices: readonly StoredDevice[]
}

/**
 * A pairing method a device can be narrowed by (#394): how commissioning begins, or a transport
 * it can be found on. In the order the filter offers them: the flows, then the transports.
 */
export const PAIRING_FACETS = [
  'standard',
  'user-action',
  'custom',
  'ble',
  'soft-ap',
  'on-network',
] as const

/** One of {@link PAIRING_FACETS}. */
export type PairingFacet = (typeof PAIRING_FACETS)[number]

/**
 * The manufacturer value of a device the catalogue has not been asked about (#394).
 *
 * The two `@` keys stand in for a manufacturer name where the catalogue gave none, so "the ones
 * nobody has looked up" can be chosen like any company. They mirror what the card says
 * ("Not looked up yet", "Not in the CSA ledger"). A company name starting with `@` is not a
 * thing the ledger has, and a clash would only merge two values in a filter, never lose a device.
 */
export const MAKER_NOT_LOOKED_UP = '@not-looked-up'

/** The manufacturer value of a device the CSA ledger does not list. See {@link MAKER_NOT_LOOKED_UP}. */
export const MAKER_NOT_LISTED = '@not-listed'

/**
 * The manufacturer value of a device whose code the catalogue refused to look up (#427:
 * `catalogSource: 'unusable'`, a 400 or 422). That says nothing about the ledger, so it is not
 * {@link MAKER_NOT_LISTED}. See {@link MAKER_NOT_LOOKED_UP}.
 */
export const MAKER_LOOKUP_FAILED = '@lookup-failed'

/**
 * The manufacturer value of a device whose code names no product: an 11-digit manual code, or
 * a draft with no code yet. No lookup will ever happen, so it is not "not looked up yet".
 * See {@link MAKER_NOT_LOOKED_UP}.
 */
export const MAKER_UNKNOWN = '@unknown'

/**
 * The properties the list can be narrowed by (#394).
 *
 * OR within a property, AND across them: `{ makers: ['IKEA', 'Eve'], pairing: ['ble'] }` keeps
 * IKEA and Eve devices that pair over Bluetooth. An absent or empty property does not narrow.
 */
export interface DeviceFacets {
  /** {@link makerOf} values. */
  readonly makers?: readonly string[]
  /** Product names, as stored. A device with no product name matches none. */
  readonly products?: readonly string[]
  readonly pairing?: readonly PairingFacet[]
}

/** How to browse. Every field is optional; the default is "everything, grouped, unsearched". */
export interface BrowseOptions {
  /** Free text. Whitespace-separated terms, all of which must match somewhere. */
  readonly query?: string
  /** Disabled devices are left out unless this is `true`. */
  readonly includeDisabled?: boolean
  /**
   * Only the devices in this room and the rooms inside it (`isWithinRoom`, so any spelling).
   *
   * The filter the Rooms page links to. Combines with `query`: both must match.
   */
  readonly room?: string
  /**
   * How two display strings order.
   *
   * The seam exists because ordering is the one part of this that is genuinely
   * locale-dependent, and `core` holds no ambient locale: `localeCompare` with no argument
   * reads one from the environment, which is exactly the ambient dependency this package
   * refuses. The default is deterministic and good enough for ASCII; the web layer passes an
   * `Intl.Collator` for the locale it is already rendering in, which is what puts `Ärmel`
   * beside `Armel` in German rather than after `Zulu`.
   */
  readonly compare?: (a: string, b: string) => number
  /**
   * The test vendor's name in the interface language, e.g. `Testhersteller`.
   *
   * The stored name is always English (`TEST_VENDOR_NAME`), but the interface shows it
   * translated, so a person searches for what they see. Passed in rather than looked up because
   * `core` holds no `msg()` and no ambient locale. A device whose manufacturer is the test vendor
   * also matches this term; the stored English name keeps matching too.
   */
  readonly testVendorTerm?: string
  /**
   * The word the interface marks a draft with, e.g. `Entwurf` (#358). A draft matches it, so
   * searching for what the marker says finds every draft. Passed in for the reason
   * {@link testVendorTerm} is.
   */
  readonly draftTerm?: string
  /** Narrowing by manufacturer, product and pairing method (#394). Combines with the rest. */
  readonly facets?: DeviceFacets
}

/**
 * The manufacturer a device is filtered under: its shown name, or what the catalogue said.
 *
 * The test vendor is its stored English name ({@link TEST_VENDOR_NAME}), whether the name was
 * written or only the source; the view translates it, as it does on the card.
 */
export function makerOf(device: StoredDevice): string {
  const name = manufacturerName(device)
  if (name !== undefined) return name
  switch (device.catalogSource) {
    case undefined:
      // No vendor id: the code names no product, so there is nothing to look up.
      return device.vendorId === undefined ? MAKER_UNKNOWN : MAKER_NOT_LOOKED_UP
    case 'test-vendor':
      return TEST_VENDOR_NAME
    case 'unusable':
      return MAKER_LOOKUP_FAILED
    default:
      // `found` with no names is listed but unnamed; it is filtered with the unlisted ones,
      // because to the person choosing, both are "the ledger gave no manufacturer".
      return MAKER_NOT_LISTED
  }
}

/**
 * The pairing methods a device offers: its flow, then its transports, in {@link PAIRING_FACETS}
 * order. Empty for a device filed from an 11-digit manual code, which carries neither; a
 * `reserved` flow (never issued) is no method at all.
 */
export function pairingOf(device: StoredDevice): PairingFacet[] {
  const methods: PairingFacet[] = []
  const flow = device.commissioningFlow
  if (flow === 'standard') methods.push('standard')
  else if (flow === 'userActionRequired') methods.push('user-action')
  else if (flow === 'custom') methods.push('custom')
  if (device.discovery?.ble === true) methods.push('ble')
  if (device.discovery?.softAp === true) methods.push('soft-ap')
  if (device.discovery?.onNetwork === true) methods.push('on-network')
  return methods
}

/** The facet properties, for {@link matchesFacets}' "every property but this one". */
type FacetName = keyof DeviceFacets

/**
 * Whether a device passes the facets, leaving out `except`.
 *
 * `except` is what makes {@link facetCounts} useful: the count beside "Eve" is how many devices
 * ticking it would add, which depends on every *other* property's choice but not on the other
 * manufacturers ticked, since those combine with OR.
 */
/**
 * The product value of a device: its product name, trimmed, or `undefined` for none.
 *
 * Why trimmed: the catalogue never writes a padded or blank name, but a synced document can
 * carry one, and the address trims what it reads back. Offering the raw name would make a
 * choice that, once read back, no longer matches the device it came from.
 */
function productOf(device: StoredDevice): string | undefined {
  const name = device.productName?.trim()
  return name === undefined || name === '' ? undefined : name
}

function matchesFacets(device: StoredDevice, facets: DeviceFacets, except?: FacetName): boolean {
  const chosen = (name: FacetName) => (name === except ? undefined : facets[name])
  const makers = chosen('makers')
  if (makers !== undefined && makers.length > 0 && !makers.includes(makerOf(device))) return false
  const products = chosen('products')
  if (
    products !== undefined &&
    products.length > 0 &&
    !products.includes(productOf(device) ?? '')
  ) {
    return false
  }
  const pairing = chosen('pairing') as readonly PairingFacet[] | undefined
  if (pairing !== undefined && pairing.length > 0) {
    const offered = pairingOf(device)
    if (!pairing.some((method) => offered.includes(method))) return false
  }
  return true
}

/** Ordering for the default {@link BrowseOptions.compare}: folded, then by code point. */
function foldedOrder(a: string, b: string): number {
  const left = foldForComparison(a)
  const right = foldForComparison(b)
  if (left < right) return -1
  return left > right ? 1 : 0
}

/**
 * Everything about a device a search may look at, folded and joined.
 *
 * Name, room, serial and product name, plus `spot`, `vendorName`, `vendorPreferredName` and
 * `partNumber`: "ceiling", "the Ikea one" and "AS056" are all how people describe a device they
 * are looking for, and no such match is ever surprising. The test vendor's shown name
 * (`testVendorTerm`, #248) joins them for a device whose manufacturer is the test vendor.
 *
 * `payload` and `manualCode` are **deliberately absent, and this is a security decision**.
 * They encode the setup passcode. A search box that matched them would confirm a guess — type
 * digits, see whether a device lights up — turning a list into an oracle for the one secret
 * this application holds.
 *
 * Joined on a newline rather than a space or a `/`, because a folded query can never contain
 * one: `foldForComparison` collapses every run of whitespace to a single space. That is what
 * stops a term from matching across two fields and reporting a device that contains neither.
 */
function haystack(device: StoredDevice, path: string, options: BrowseOptions): string {
  const shownTestVendor =
    manufacturerName(device) === TEST_VENDOR_NAME ? options.testVendorTerm : undefined
  return [
    device.name,
    path,
    device.spot,
    device.serial,
    device.productName,
    device.vendorName,
    device.vendorPreferredName,
    device.partNumber,
    shownTestVendor,
    device.status === 'draft' ? options.draftTerm : undefined,
  ]
    .filter((value): value is string => value !== undefined && value !== '')
    .map(foldForComparison)
    .join('\n')
}

/**
 * The devices the search, the room and the disabled filter leave; the facets are not applied.
 *
 * Shared by {@link browseDevices} and {@link facetCounts}, so a count beside a filter value is
 * always a count of what ticking it would show.
 */
function narrowed(devices: readonly StoredDevice[], options: BrowseOptions): StoredDevice[] {
  const { room } = options

  // Every term must match, so "kitchen light" finds the light in the kitchen rather than
  // everything in the kitchen plus every light in the house. Folded once, here, rather than
  // per device.
  const terms = foldForComparison(options.query ?? '')
    .split(' ')
    .filter((term) => term !== '')

  return devices.filter((device) => {
    if (device.disabled && options.includeDisabled !== true) return false
    // `?? ''` throughout: a document from before ADR 0021 has no `room` (no repair is made).
    const path = device.room ?? ''
    if (room !== undefined && (path === '' || !isWithinRoom(path, room))) return false
    if (terms.length === 0) return true
    const text = haystack(device, path, options)
    return terms.every((term) => text.includes(term))
  })
}

/**
 * Groups devices by room, optionally searched and filtered.
 *
 * Grouped by `roomPathKey`, so `Kitchen` and `kitchen` are one group listing both spellings.
 *
 * A device with no room (an empty or missing `room`, which only a document from before ADR 0021
 * can have) is not dropped — it is grouped under `''` and sorted last. Losing sight of a device
 * is the failure this application exists to prevent.
 *
 * Groups with no devices are not produced. A search for "kitchen" that listed every empty room
 * in the house would bury the two results it found.
 *
 * @param devices every device in the project
 * @param options see {@link BrowseOptions}
 * @returns rooms in path order (parents before their sub-rooms; see `compareRoomPaths`), each
 *   with its devices in name order
 */
export function browseDevices(
  devices: readonly StoredDevice[],
  options: BrowseOptions = {},
): readonly DeviceGroup[] {
  const compare = options.compare ?? foldedOrder
  // Code point breaks a tie, so the first spelling (the group's `path`) does not depend on the
  // order the devices came in when the comparator calls two spellings equal; see `roomsOf`.
  const byPath = (a: string, b: string): number =>
    compareRoomPaths(a, b, compare) || (a < b ? -1 : a > b ? 1 : 0)
  const facets = options.facets ?? {}
  const visible = narrowed(devices, options).filter((device) => matchesFacets(device, facets))

  const grouped = new Map<string, StoredDevice[]>()
  for (const device of visible) {
    const key = roomPathKey(device.room ?? '')
    const group = grouped.get(key)
    if (group === undefined) grouped.set(key, [device])
    else group.push(device)
  }

  const groups = [...grouped].map(([key, members]) => {
    const spellings =
      key === '' ? [] : [...new Set(members.map((device) => device.room ?? ''))].sort(byPath)
    return {
      key,
      path: spellings[0] ?? '',
      spellings,
      devices: [...members].sort((a, b) => compare(a.name ?? '', b.name ?? '')),
    }
  })

  // Rooms in path order, then the homeless. Sorting `''` in with the rest would put it first,
  // which is the one place a group nobody chose should not be.
  //
  // Path order is segment by segment (#242), so `Attic/Studio` follows `Attic` directly rather
  // than after `Attic Bedroom`. The groups stay flat: a parent with no devices of its own gets
  // no group, and the view's breadcrumb heading is what shows the lineage.
  const named = groups.filter((group) => group.path !== '')
  const unplaced = groups.filter((group) => group.path === '')
  named.sort((a, b) => byPath(a.path, b.path))
  return [...named, ...unplaced]
}

/** One value a filter offers, and how many devices it would show. */
export interface FacetCount<T extends string = string> {
  readonly value: T
  readonly count: number
}

/** What the filter offers for each property. See {@link facetCounts}. */
export interface FacetCounts {
  /**
   * Names in display order, then {@link MAKER_NOT_LOOKED_UP}, {@link MAKER_NOT_LISTED},
   * {@link MAKER_LOOKUP_FAILED} and {@link MAKER_UNKNOWN}.
   */
  readonly makers: readonly FacetCount[]
  /** In display order. */
  readonly products: readonly FacetCount[]
  /** In {@link PAIRING_FACETS} order. */
  readonly pairing: readonly FacetCount<PairingFacet>[]
}

/**
 * The values each filter property offers, with counts (#394).
 *
 * Values come from the devices, not a fixed list, and only values at least one device has are
 * offered — with one exception: a value already chosen stays, at zero, so it can be unticked
 * rather than becoming an invisible filter nobody can remove.
 *
 * Each property is counted over the devices the search, room, disabled filter and the *other*
 * properties leave. So the products narrow to the chosen manufacturers, while the manufacturers
 * themselves do not narrow each other (OR within a property).
 *
 * @param devices every device in the project
 * @param options the same options {@link browseDevices} is given
 */
export function facetCounts(
  devices: readonly StoredDevice[],
  options: BrowseOptions = {},
): FacetCounts {
  const compare = options.compare ?? foldedOrder
  const facets = options.facets ?? {}
  const base = narrowed(devices, options)

  const tally = <T extends string>(
    name: FacetName,
    valuesOf: (device: StoredDevice) => readonly T[],
  ): Map<T, number> => {
    const counts = new Map<T, number>()
    for (const device of base) {
      if (!matchesFacets(device, facets, name)) continue
      for (const value of valuesOf(device)) counts.set(value, (counts.get(value) ?? 0) + 1)
    }
    for (const value of (facets[name] ?? []) as readonly T[]) {
      if (!counts.has(value)) counts.set(value, 0)
    }
    return counts
  }

  const makers = tally('makers', (device) => [makerOf(device)])
  const sentinels = [MAKER_NOT_LOOKED_UP, MAKER_NOT_LISTED, MAKER_LOOKUP_FAILED, MAKER_UNKNOWN]
  const named = [...makers.keys()].filter((value) => !sentinels.includes(value)).sort(compare)
  const products = tally('products', (device) => {
    const product = productOf(device)
    return product === undefined ? [] : [product]
  })
  const pairing = tally('pairing', pairingOf)

  const entries = <T extends string>(counts: Map<T, number>, order: readonly T[]) =>
    order
      .filter((value) => counts.has(value))
      .map((value) => ({ value, count: counts.get(value) ?? 0 }))

  return {
    makers: entries(makers, [...named, ...sentinels]),
    products: entries(products, [...products.keys()].sort(compare)),
    pairing: entries(pairing, PAIRING_FACETS),
  }
}
