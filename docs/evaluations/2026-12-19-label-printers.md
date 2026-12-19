# Label printer integration: evaluation (#469)

Date: 2026-12-19. Recommendation: [ADR 0027](../adr/0027-label-printers-through-the-print-dialog.md)
(Proposed). Facts marked **unverified** were looked for and not confirmed. Figures marked
**computed** are arithmetic from cited numbers.

## Summary

- **Recommended: label-sized PDF pages through the OS print dialog.** It is the only route that
  reaches a printer from iOS Safari. It also works offline and needs no new dependency and no CSP
  change. A prototype is on this branch.
- **Direct printing** over WebUSB, Web Bluetooth or Web Serial is Chromium-only. On iOS it is
  impossible. Several of its protocols are reverse-engineered. Deferred.
- **Smallest workable tape: 18 mm.** 24 mm, or DK-11209 (62 × 29 mm), is comfortable. 12 mm does
  not scan reliably and has no room for the manual code.

## 1. Printers

| Family | Connection | dpi | Media for a ~25 mm QR | Driver, and custom page size | Mobile |
|---|---|---|---|---|---|
| Brother QL-700 / 800 | USB | 300 | 62 mm roll (58.9 mm printable), DK-11209 62×29 (58.9 × 22.9 mm printable) | Windows and macOS drivers. The custom paper-size tool is Windows-only; one CUPS report shows only the PPD's own sizes working. Editor Lite mode must be off | none |
| Brother QL-820NWB / 1110NWB | USB, Wi-Fi, Ethernet, Bluetooth Classic (MFi) | 300 | as above; QL-1100 up to 103.6 mm | as above | **AirPrint** (820NWB), Brother Print Service Plugin on Android. Whether AirPrint keeps the label size: **unverified** |
| Brother PT P-touch (P710BT, E550W, P750W, Cube) | P710BT: USB and Bluetooth Classic. E550W / P750W: USB and Wi-Fi. Cube: Bluetooth only, app only | 180 | TZe 3.5–24 mm. 24 mm prints 128 pins = 18.06 mm; 18 mm prints 112 = 15.8 mm; 12 mm prints 70 = 9.9 mm | Windows and macOS drivers. Tape-length handling: **unverified** | vendor apps |
| DYMO LabelWriter 450 | USB | 300 | 11354 (57×32) | macOS CUPS driver lists named sizes; choose the size, print at 100% | none |
| DYMO LabelWriter 550 / 5XL | USB, Ethernet (Turbo, 5XL) | 300 | 550: up to 58 mm | as 450, but **only genuine chipped labels print** | none |
| Zebra ZD411 / ZD421, GK420d | USB; Ethernet, Wi-Fi, Bluetooth Classic optional; BLE is for setup only | 203 / 300 | 56 mm (ZD411), 104 mm (ZD421, GK420d) | ZDesigner driver; ZPL native. Custom-size behaviour: **unverified** | Shopify reports the ZD421 cannot print from iOS or Android tablets |
| Niimbot D11 / D110 / B1 / B21 | BLE; B21 also USB to Windows | 203 | D11 / D110: 12 mm. B1 / B21: 48 mm | Windows-only app, no general driver | vendor app only (cloud templates) |
| Phomemo M110 / M220 / D30 / P12 | BLE; M110 also USB | 203 | M110 / M220: up to 56 mm; D30 / P12: 12 mm | M110: official Windows and macOS drivers; others none. Custom size: **unverified** | vendor app only |

Sources: [QL-820NWB](https://www.brother.co.uk/labelling/ql-printers/ql-820nwb) ·
[QL-700](https://www.brother.com.au/en/products/all-labellers/labellers/ql-700) ·
[QL-1100](https://www.bhphotovideo.com/c/product/1618048-REG/brother_ql_1100_wide_format_professional_label.html) ·
[`brother_ql` label table](https://raw.githubusercontent.com/pklaus/brother_ql/master/brother_ql/labels.py)
(DK-11209: 696 × 271 printable dots at 300 dpi) ·
[Brother custom paper size](https://support.brother.com/g/s/es/dev/en/setting/custom/index.html) ·
[QL-800 CUPS custom size](https://bbs.archlinux.org/viewtopic.php?id=285673) ·
[Brother Print Service Plugin models](https://support.brother.co.jp/j/s/support/iprint_scan/es_android.html) ·
[PT-P710BT](https://www.brother.com.au/en/products/all-labellers/labellers/pt-p710bt) ·
[PT pin table](https://ptouch.readthedocs.io/en/latest/adding_devices.html) (from Brother's raster
reference: 24 mm = 128 pins, 18 mm = 112, 12 mm = 70, at 180 dpi) ·
[DYMO 550](https://www.farnell.com/datasheets/3435589.pdf) ·
[550 label lock-in](https://www.labelvalue.com/dymo-550-labelwriter-series-information) ·
[DYMO on macOS](https://support.pirateship.com/en/articles/3837738-mac-how-to-print-2x7-labels) ·
[ZD421](https://www.zebra.com/us/en/products/spec-sheets/printers/desktop/zd421-series.html) ·
[ZD421 and iOS](https://help.shopify.com/en/manual/fulfillment/fulfilling-orders/shipping-labels/label-printers/wireless-zebra-label-printer-ZD421) ·
[GK420d](https://www.barcodesinc.com/zebra/part-gk42-202511-000.htm) ·
[Niimbot D11](https://www.digitec.ch/en/s1/product/niimbot-d11-label-makers-17263963) ·
[Niimbot B21](https://www.conrad.com/en/p/niimbot-b21-label-printer-thermal-transfer-203-x-203-dpi-max-label-width-48-mm-bluetooth-cordless-2986952.html) ·
[Phomemo drivers](https://www.phomemo.com/pages/drivers)

## 2. Routes from a PWA

### (a) OS print dialog with a label-sized PDF

- Works wherever there is a driver or AirPrint: Windows, macOS, Linux (CUPS), iOS through
  AirPrint, and Android through vendor print-service plugins.
- The PDF page *is* the label. Vector QR, so the driver rasterises at the printer's resolution.
- **Risk: the driver.** The user must choose the matching paper size. Brother's custom-size tool
  is Windows-only, and some CUPS PPDs accept only their listed sizes. DK-11209 and 24 mm are
  stock sizes in Brother's drivers, which is why the prototype offers them first. Whether
  AirPrint on the QL-820NWB keeps a 62 × 29 mm page unscaled is **unverified** and needs
  hardware.

### (b) WebUSB, Web Bluetooth, Web Serial

| API | Chrome / Edge desktop | Chrome Android | Firefox | Safari macOS | iOS, any browser |
|---|---|---|---|---|---|
| WebUSB | yes | yes | no | no | no |
| Web Bluetooth (BLE only) | yes | yes | no | no | no |
| Web Serial | yes | yes (Bluetooth RFCOMM from 138, USB later) | no | no | no |

- WebKit lists all three among features it has decided not to implement
  ([WebKit](https://webkit.org/tracking-prevention/)). Every iOS browser is WebKit.
- Support: [caniuse WebUSB](https://caniuse.com/webusb),
  [Web Bluetooth](https://caniuse.com/web-bluetooth),
  [Web Serial](https://caniuse.com/web-serial),
  [Chrome 138](https://developer.chrome.com/release-notes/138).
- Bluetooth on Brother PT and QL, and on Zebra, is Classic (MFi on iOS). Web Bluetooth cannot
  reach it.
- On Windows, the OS printer driver claims the USB interface, so WebUSB `open()` fails with
  "Access denied" ([Zebra forum](https://developer.zebra.com/content/domexception-failed-execute-open-usbdevice-access-denied)).

| Protocol | Status | Source |
|---|---|---|
| Brother QL raster | documented | [QL-800 raster reference](https://download.brother.com/welcome/docp100278/cv_ql800_eng_raster_101.pdf), [command reference index](https://support.brother.com/g/s/es/dev/en/command/reference/index.html) (P710BT not listed) |
| Zebra ZPL II | documented; QR via `^BQ` | [ZPL guide](https://docs.zebra.com/us/en/printers/software/zpl-pg/zpl-ii,-zbi-2,-set-get-do,-mirror,-wml-programming-guide.html) |
| DYMO LW 450 | documented | [SE450 technical reference](https://download.dymo.com/dymo/user-guides/LabelWriter/LWSE450/LWSE450_TechnicalReference.pdf) |
| Niimbot | **reverse-engineered** (MIT) | [NiimBlue](https://github.com/MultiMote/niimblue), a Web Bluetooth app that works offline; [niimbluelib](https://github.com/MultiMote/niimbluelib) |
| Phomemo | **reverse-engineered** (GPL-3.0) | [phomemo-tools](https://github.com/vivier/phomemo-tools) |

### (c) Vendor SDKs, apps and hand-offs

| Route | Fit | What leaves the device |
|---|---|---|
| Brother Print SDK (iOS / Android) | native app only; Bluetooth needs MFi registration | not stated (**unverified**) |
| Brother iPrint, iPrint&Label | accept a shared PDF or image on a phone | **unverified**; the user chooses to share an export |
| DYMO Connect web service | local HTTPS agent on `127.0.0.1:41951`: needs a CSP exception and a desktop install; no iOS | **unverified** |
| Zebra Browser Print | local agent, the same objections | **unverified** |
| Niimbot / Phomemo apps | vendor app only; Niimbot keeps account templates in its cloud | label content, if saved as a template |

Sources: [Brother SDK printers](https://support.brother.com/g/s/es/htmldoc/mobilesdk/overview/supported-printer.html) ·
[Brother iPrint](https://apps.apple.com/us/app/-/id6504161147) ·
[dymo-connect-framework](https://github.com/dymosoftware/dymo-connect-framework) ·
[Zebra Browser Print guide](https://www.zebra.com/content/dam/zebra_dam/en/guide/portfolio/zebra-browser-print-user-guide-v1-3-en-us.pdf) ·
[Niimbot app](https://apps.apple.com/us/app/-/id1359104615)

**On a phone, sharing the PDF is a hand-off the user makes.** The share sheet already does it,
and so does saving to Files. Nothing in the app needs to change. Once the PDF is shared, the
receiving app's own policy applies. PRODUCT.md already says that of every plain export.

## 3. The QR code

**What it is.** `MT:Y.K9042C00KA0648G00`, 22 characters, alphanumeric mode, level M (ADR 0018).

- The project's encoder gives a **25×25 symbol, version 2**: 22 characters exceed version 1-M's
  capacity of 20.
- With the 4-module quiet zone, which `drawQr` keeps inside the square, that is **33 modules**.

**Guidance.**
- GS1 sets a minimum QR X-dimension of 0.396 mm for retail scanning
  ([GS1](https://ref.gs1.org/sme-guidance/solution-provider-2d-readiness/)).
- Each module must be a whole number of printer dots
  ([Zebra `^BY`](https://docs.zebra.com/us/en/printers/software/zpl-pg/zpl-commands/%5Eby.html)).
- Matter requires the manual code to be supported; the QR is recommended
  ([Nordic](https://nrfconnectdocs.nordicsemi.com/addons/ncs-matter/latest/matter/overview/commissioning.html)).

### Measurement

The measurement script is `qr-print.ts`, bundled with esbuild and run in Node. It feeds the
project's own encoder (`frontend/src/ui/qr/encode.ts`) through these steps:

1. **Size:** the code is sized to each medium's printable band.
2. **Print:** it is rasterised to printer dots at 180, 203 and 300 dpi. A dot is dark if its
   centre falls in a dark module, so modules come out as uneven whole dots.
3. **Dot gain:** each dot is inked as a disc 1.2 pitches across.
4. **Phone capture:** the result is captured with a 3–7° rotation, Gaussian blur σ 0.8 px and
   ±12 grey levels of noise, at 6, 8, 10 and 15 camera pixels per mm.
5. **Decode:** each capture is read with `@zxing/library`, the project's fallback decoder. Five
   captures are made per cell.

**Controls.**
- A 40 mm code decodes 5/5.
- A code with every third dot flipped does not decode.
- The first run showed "raw print decodes: NO" in every row. That was the harness: discs one
  pitch wide left white pinholes between dots. It was fixed before any result was read
  (lessons L3).

**How to read the camera columns.** "Camera px/mm" is how finely the phone sees the label:
- A 640-pixel-wide stream across a 100 mm field of view is 6.4 px/mm.
- A 1280-pixel stream is about 13 px/mm.
- The app's scanner asks for no resolution (`src/ui/scan/source.ts`), and Chrome then defaults to
  640×480. So **6–8 px/mm is the realistic case** for our own scanner. Phone ecosystem apps
  (Apple Home, Google Home) use full-resolution capture and do better.

| Medium | QR side (mm) | Module (mm) | dpi | Dots per module | Clean raster | cam 6 | cam 8 | cam 10 | cam 15 |
|---|---|---|---|---|---|---|---|---|---|
| 12 mm tape | 9.88 | 0.299 | 180 | 2.12 | yes | 0/5 | 0/5 | 1/5 | 1/5 |
| 12 mm tape | 9.88 | 0.299 | 203 | 2.39 | yes | 0/5 | 1/5 | 3/5 | 5/5 |
| 12 mm tape | 9.88 | 0.299 | 300 | 3.54 | yes | 0/5 | 0/5 | 5/5 | 5/5 |
| 18 mm tape | 15.80 | 0.479 | 180 | 3.39 | yes | 4/5 | 5/5 | 5/5 | 5/5 |
| 18 mm tape | 15.80 | 0.479 | 203 | 3.83 | yes | 5/5 | 5/5 | 5/5 | 5/5 |
| 18 mm tape | 15.80 | 0.479 | 300 | 5.66 | yes | 3/5 | 5/5 | 5/5 | 5/5 |
| 24 mm tape | 18.06 | 0.547 | 180–300 | 3.88–6.46 | yes | 5/5 | 5/5 | 5/5 | 5/5 |
| 29 mm QL roll | 25.91 | 0.785 | 180–300 | 5.56–9.27 | yes | 5/5 | 5/5 | 5/5 | 5/5 |
| DK-11209 62×29 (prototype) | 22.80 | 0.691 | 180–300 | 4.90–8.16 | yes | 5/5 | 5/5 | 5/5 | 5/5 |
| 62 mm QL roll, 25 mm code | 25.00 | 0.758 | 180–300 | 5.37–8.95 | yes | 5/5 | 5/5 | 5/5 | 5/5 |

**Smallest code where all five captures decode.** Each cell gives the QR side in mm, with the
module size in brackets.

| dpi | cam 6 | cam 8 | cam 10 | cam 15 |
|---|---|---|---|---|
| 180 | 14.0 (0.42) | 12.5 (0.38) | 9.5 (0.29) | 8.5 (0.26) |
| 203 | 16.0 (0.48) | 11.0 (0.33) | 11.5 (0.35) | 7.5 (0.23) |
| 300 | 13.5 (0.41) | 11.5 (0.35) | 9.0 (0.27) | 7.0 (0.21) |

**Reading.**
- At realistic camera resolution, a code needs **about 14–16 mm (≈0.45 mm modules)**. That
  agrees with GS1's 0.396 mm minimum.
- The minimum is not monotonic in camera resolution. 203 dpi at cam 10 is worse than at cam 8,
  because dot rounding beats against the sampling. This is why the margin matters more than the
  exact threshold.
- **12 mm tape is out.**
  - Its 9.9 mm band gives 0.30 mm modules, which decode only at close range with a
    high-resolution camera.
  - Its band also cannot hold the name, room and 11-digit code beside the QR: three lines of
    7–9 pt need about 11 mm (**computed**).
- **18 mm is the minimum workable tape.** 24 mm, DK-11209 and anything wider are comfortable.

**Limits of the model.** Simulated, not printed. It has no perspective, no glare, no tape
texture or lamination, and no thermal fade. Every medium the app offers must still be printed on
real hardware and scanned with an iPhone and an Android phone before ADR 0027 is accepted.

## 4. Fit with our constraints

| | (a) print dialog | (b) device APIs | (c) vendor SDK or agent |
|---|---|---|---|
| Offline | yes | yes | agents yes; apps vary |
| No cloud or relay | yes | yes | agents unclear; Niimbot cloud templates |
| iOS Safari | yes (AirPrint) | **no** | no (native app needed) |
| CSP | no change | no change (device APIs are not fetches) | `connect-src https://127.0.0.1:…` |
| New dependencies | none | none (hand-written protocol), or a library | vendor JS |
| WCAG 2.2 AA | the OS dialog is accessible; ours is a labelled select | device picker is the browser's; error states ours | vendor UI |
| English and German | three new strings, one renamed (done) | more: pairing, errors, printer states | vendor's |
| Maintenance | media constants plus driver notes | per-printer protocol; reverse-engineered ones break | vendor release cadence |

## 5. The prototype (route a)

Shipped on this branch, tests first.

**Domain** (`frontend/src/domain/pdf/labels.ts`).
- New stocks: `BROTHER_DK11209` (62 × 29 mm, inset 3.1 mm) and `TAPE_24MM` (62 × 24 mm, inset
  3 mm). Each is a 1×1 `LabelStock` whose page is the label, so `layoutLabels` puts one label on
  each page with no new branch.
- `LabelStock.inset` is now per stock, because a print head's reach is not a sheet's feed
  tolerance. Tests check that the ink stays inside Brother's printable band (271 dots at 300 dpi;
  128 pins at 180 dpi).
- New exports: `LABEL_SHEETS`, `LABEL_ROLLS` and `isSingleLabel`.

**Renderer** (`frontend/src/ui/pdf/labels.ts`). `labelColumns` takes the stock's inset. Sheet
output is unchanged; a test pins that.

**Dialog** (`frontend/src/ui/views/device-list.ts`).
- The chooser is now "Label stock" (German "Etikettenmaterial"). Rolls read "DK-11209 — 62 × 29
  mm, one per page".
- A roll hides the start row and column, and its callout says to choose the size in the print
  dialog. The button reads "Create the labels".
- **Fixed in passing, on main too:** choosing any stock closed the dialog. The select's own
  `wa-after-hide` bubbled to the dialog's handler. It now checks `event.target`, as the other
  dialogs do.

**Verified.**
- Generated PDFs measure 62.00 × 29.00 mm and 62.00 × 24.00 mm per page, one device per page.
- Screenshots (English and German) and the measurement script and output were kept outside the
  repository, for the pull request's artifacts. They are not committed.

## 6. Draft follow-up issues (not filed)

**A. Print a test label on real hardware before accepting ADR 0027.**
Print DK-11209 on a QL-800 (USB, macOS and Windows) and on a QL-820NWB (AirPrint from iOS
Safari), and 24 mm tape on a PT-P710BT or E550W. For each, record:
- the paper size chosen in the dialog;
- whether the driver scaled or cropped;
- whether an iPhone and an Android phone scan the code with the system camera and with our
  scanner.

Adjust the insets from what was printed. Done when each offered medium has a recorded print.

**B. Ask the scanner camera for a higher resolution.**
`source.ts` requests `{ facingMode: 'environment' }` only, and Chrome then delivers 640×480.
The #469 measurement shows small codes need 8–10 camera px/mm. Request `width: { ideal: 1920 }`
and measure scan time and success on 16 mm codes. Fall back gracefully where the constraint is
refused.

**C. More label-printer media, driven by demand.**
Candidates: DK-11204 (17 × 54 mm, needs a portrait layout); DYMO 11354 (57 × 32 mm); 18 mm tape
(the smallest that scans; QR plus code only, no room line). Each needs a printable-band source,
a test, and a hardware print, as in A.

**D. (Deferred) Direct Web Bluetooth printing for Niimbot B1 / B21.**
Only if users ask for it and a test device is available:
- Chromium-only, behind feature detection;
- protocol from niimbluelib, which is reverse-engineered;
- needs a decision on vendoring versus hand-writing, against ADR 0013.

Not for iOS.
