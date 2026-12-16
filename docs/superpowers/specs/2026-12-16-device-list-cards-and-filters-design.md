# Device list: cards with catalogue details, and a filter popover

Status: planned 2026-12-16; built in #405 and #413. Issues: listed at the end.

## Goal

The device list shows a name, and at most a spot and a draft or disabled marker. Most of what the app knows about a device stays hidden behind a tap: the manufacturer and product from the CSA ledger lookup, and how it pairs. Show that on each entry, as a card, and let people narrow the list by those properties.

## What exists (facts this builds on)

- `views/device-list.ts`: devices are grouped by room (`<section>` with an `<h2>` breadcrumb and a count badge). Each row (`renderDevice`, about lines 440–466) is a selection checkbox, a link showing `shownName`, the draft tag, the `spot`, and a "Disabled" tag.
- Filtering is pure domain logic in `domain/documents/browse.ts` (`browseDevices`):
  - a free-text query (all terms must match) over name, room, spot, serial, product, vendor and part number;
  - the `room` option, reflected in the URL as `#/devices?room=`;
  - `includeDisabled`.
- `manualCode` and `payload` are deliberately not searchable.
- **Exports follow the visible list:** `selectForExport(this.groups(), …)`. Anything filtered out isn't exported.
- Device fields (`domain/documents/types.ts`):
  - **catalogue** (present only after the online ledger lookup): `vendorName`, `vendorPreferredName` (shown by `manufacturerName()`), `productName`, `partNumber`, `catalogSource` (`found | missing | test-vendor | unusable`);
  - **pairing method:** `commissioningFlow` (`standard`, `userActionRequired`, `custom`) and `discovery {softAp, ble, onNetwork}`. Both are absent when the device was filed from an 11-digit manual code. An absent flow means the method is unknown, not standard, so it gets no tag.
- Drafts may lack a name or room. A locked project omits the codes.
- There's no `wa-popover` in the app yet, but it ships with Web Awesome Pro. `wa-card`, `wa-tag`, `wa-dropdown` and `wa-dialog` are already used.

## Decisions

| Question | Decision |
|---|---|
| What "pairing" shows on a card | **Method only** (flow and discovery tags). The pairing code stays on the device page, so a screenshot of the list never captures every code in the house (decided 2026-12-16). |
| Filter semantics | OR within a property, AND across properties, AND with the search text, the room and "show disabled" |
| Exports | Keep following the visible list, so filters narrow exports as well. The export labels must make that visible ("Export 12 shown"). |
| Filter state | In the address, like `?room=`, so Back, reload and shared links keep it |

## The card

- One `wa-card` per device, still grouped by room. The layout is a `wa-grid` (one column at phone width, more as space allows). The rows become cards; the room sections stay.
- Content, in reading order:
  - the **name** (a heading-level link to the device; the card is not one giant link, so the checkbox and buttons stay separate targets);
  - **manufacturer · product** (`manufacturerName()`, `productName`);
  - the **spot**;
  - the **pairing-method** tags.
- The existing markers stay: draft (with its "finish" action when editable), Disabled, and the selection checkbox.
- **Missing catalogue data is stated, not hidden:**
  - not looked up yet shows "Not looked up yet";
  - `missing` / `unusable` shows "Not in the CSA ledger". That label is only true for `missing`: `unusable` means the API rejected the stored code (400 or 422), so its wording is #427;
  - `test-vendor` shows the existing "Test vendor" term.
- A manual-code device has no pairing method, so no tags appear (and no "unknown" placeholder clutter).
- Density matters: installers have many devices. A card is at most about three short lines plus tags, with no images. Phone width is the main case (WCAG 2.2 AA: reflow at 320 CSS px, 24×24 targets, visible focus).
- Catalogue text is untrusted (it comes from the ledger) and is rendered as text only, as everywhere else.

## The filter

- A **Filter** button (`wa-button` with an icon and a count badge when filters are active) next to the search box opens a **`wa-popover`**. Inside are checkbox groups (`wa-checkbox-group`), one per property:
  - **Manufacturer:** the values present in this project, each with a count, plus "Not looked up yet".
  - **Product:** values present, with counts. Narrowed by the chosen manufacturers so the list stays short.
  - **Pairing method:** Standard / User action required / Custom; Bluetooth / Wi-Fi / On the network.
  - **Show disabled devices:** moved in from the toolbar so all narrowing lives in one place.
- Values come from the project's devices, not a fixed list, and only values with at least one device are offered.
- **Active filters show as removable `wa-tag`s** under the search box, like today's room tag, with a "Clear all" control. The list says how many devices are shown out of how many.
- **Domain first:** `browseDevices` gains a `facets` option, and a `facetCounts(devices, options)` function computes the offered values and their counts. Both are pure and unit-tested in `test/domain/documents/browse.test.ts`.
- **Address:** `#/devices?room=…&maker=…&product=…&pairing=…` (multiple values repeated). Parsing and serialising extend `views/room-filter.ts`. Unknown values are ignored, not errors. "Show disabled devices" is not in the address as built, so a reload can change the list and the export; #428 adds it.
- **Phone:** the popover is anchored to the button and must fit at 320 px; if it can't, it opens full-width. Keyboard: Escape closes it and focus returns to the button.

## Out of scope

- Filtering by device **type**. Only the numeric `deviceTypeId` is stored, so a name table for Matter device types would be needed first (a separate issue if wanted).
- Sorting other than the current room/name order.
- Virtualisation. No documented project size calls for it yet. Measure a 500-device project once the cards land.

## Verification

- `npm run verify` passes with zero warnings, root `biome check` passes, and e2e passes.
- Unit tests for the new `browseDevices` facets and `facetCounts`, including OR within a property, AND across properties, and combination with the search text.
- Browser tests: the card shows each catalogue state; the filter popover works by keyboard; the address round-trips; an export covers only the filtered devices.
- The contrast test covers any new muted text.

## Issues

- [x] #393 Cards showing manufacturer, product and pairing method
- [x] #394 Filter popover by manufacturer, product and pairing method (domain part can start in parallel with #393)
- [ ] #427 A truthful label for `unusable` lookups
- [ ] #428 "Show disabled devices" in the address
