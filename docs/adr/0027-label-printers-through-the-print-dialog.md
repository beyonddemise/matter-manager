# 27. Label printers through the print dialog, one label per page

Date: 2026-12-19

## Status

Proposed (#469). The evidence is in
[docs/evaluations/2026-12-19-label-printers.md](../evaluations/2026-12-19-label-printers.md).

## Context

Today labels come out as an A4 or Letter sheet for die-cut Avery stock (#34). People who
re-label a device or its box one at a time use label printers instead: Brother QL and P-touch,
DYMO, Zebra, Niimbot and Phomemo.

Four constraints decide how the app reaches them:

- **iOS Safari is a primary target.** WebKit implements neither WebUSB nor Web Bluetooth nor
  Web Serial, and has said it will not. Every iOS browser is WebKit.
- **Offline-first.** Printing must work with no connection.
- **Setup codes leave the browser only in exports the user asks for, never through a third
  party** (PRODUCT.md, *Security*). The CSP is `connect-src 'self' data:` and names no other
  origin.
- **Minimal runtime dependencies** (ADR 0013).

Measured: the Matter payload (`MT:` plus 19 characters) is a 25×25 symbol, version 2-M, or
33 modules with its quiet zone. Printed at 180, 203 or 300 dpi and captured by a simulated phone
camera, it decodes reliably from about **0.35–0.48 mm per module**. That is a code of 12–16 mm,
so **18 mm tape is the smallest that works and 24 mm is comfortable**. 12 mm tape fails at
ordinary camera resolutions and cannot hold the manual code beside the QR.

## Options

**1. No change.** A label sheet is printed, and a single label is cut from it.
- Pro: nothing to build.
- Con: the request is real. A sheet wastes stock when one label is needed.

**2. Label-sized PDF pages through the OS print dialog.** Each label is its own page, exactly
the size of the medium, printed through the vendor's driver or AirPrint.
- Pro: works on every platform with a driver, iOS included (QL-820NWB over AirPrint).
- Pro: offline, no new dependency, no CSP change, no new data path. The PDF is the same export
  the user already asks for.
- Pro: reuses `layoutLabels` and the label renderer unchanged; the code is vector, so the
  driver rasterises it at the printer's own resolution.
- Con: the user must pick the matching paper size in the dialog. Drivers differ: Brother's
  custom-size tool is Windows-only, and one QL-800 CUPS report shows only the PPD's own sizes
  working.
- Con: no printer without a desktop driver (Niimbot, most Phomemo) is reachable this way.

**3. Direct printing over WebUSB, Web Bluetooth or Web Serial**, in Brother raster, ZPL, or
Niimbot's protocol.
- Pro: exact output, with no driver and no dialog.
- Con: Chromium only, so nothing on iOS or in Safari or Firefox.
- Con: Brother PT and QL Bluetooth is Classic (MFi), which Web Bluetooth cannot reach.
- Con: on Windows, WebUSB cannot open a printer the OS driver has claimed.
- Con: Niimbot and Phomemo protocols are reverse-engineered, so a firmware change can break
  them, and only real hardware can test them.

**4. Vendor SDKs and local agents** (DYMO Connect, Zebra Browser Print, Brother and Zebra
mobile SDKs).
- Con: the agents listen on `localhost`, which needs a CSP exception and a desktop install.
- Con: the SDKs need a native app.
- Con: what the vendor apps send to their clouds is not documented.

## Decision (proposed)

**Option 2.** Offer label-printer media beside the sheets in the existing "Print labels" dialog.
Each choice produces one PDF page per device, exactly the size of the label. The prototype
offers two:

- **Brother DK-11209**, 62 × 29 mm.
- **24 mm tape**, 62 mm long.

Each medium carries its own **inset**, taken from what the print head reaches rather than chosen.
For DK-11209 that is 3.1 mm: Brother prints 271 dots at 300 dpi, 22.9 mm, of its 29 mm height.
The sheets' 2 mm inset would have cut off the code's edges. For a roll the dialog drops "start
at row/column" and tells the user to choose the matching paper size.

**Nearly taken: Web Bluetooth for Niimbot**, the cheapest printers, which NiimBlue shows work
offline from a web page. Not now:

- it cannot reach iOS;
- its protocol is reverse-engineered;
- nobody here owns one to test against.

Revisit it as an optional, feature-detected extra if users ask for it and a test device exists.

## Consequences

- One code path serves every label printer with a driver. Supporting new media is a
  `LabelStock` constant, plus a test that keeps the ink inside the printable band.
- The quality of the result depends on the driver, and the app cannot see the driver. The dialog
  says what to choose. Each medium we list must have been printed once on real hardware before
  the option leaves "Proposed".
- Printers without a driver (Niimbot, Phomemo) stay unsupported. On a phone, the user can still
  share the PDF to the vendor's app; the PDF is then the user's to protect, as any export is.
- No dependency, CSP or data-path change. The security statement in PRODUCT.md holds as written.
- Tape smaller than 18 mm is not offered. The measurement says it would not scan reliably.
