# Release 1.0 checklist

The checks for release 1.0 that a person has to make ([#148](https://github.com/beyonddemise/matter-manager-ui/issues/148)).
Two of the items in #148 are automated now. The rest are manual and are listed below.

The production application is `https://app.matter-manager.io` ([PRODUCT.md](../PRODUCT.md),
"Web addresses"). Run every check against it unless a step says otherwise.

## How to record a result

For each check, add one row to its table:

| Date | Who | Device, OS and browser (with versions) | Result | Notes |
|---|---|---|---|---|

"Result" is pass or fail. For a fail, say what you saw and open an issue. Never paste a setup
code, a token, a key or a password into a note ([SECURITY.md](../SECURITY.md), "never log key
material").

## Automated

These no longer need a person. Their results still belong in the release record.

- **The live CSP.** From `frontend/`, run `npm run check:live-csp`. It fetches the production
  app and compares its security headers with the `/*` rule in `frontend/public/_headers`. Pass:
  it prints `live headers: ok` and exits 0. Any difference is printed as a diff and exits 1. Run
  it by hand after each deployment. It is not in CI, because it checks the deployment, not the
  code. Script: [`frontend/scripts/check-live-csp.mjs`](../frontend/scripts/check-live-csp.mjs).
- **The two-browser conflict journey.** Two browsers edit the same device offline, both
  reconnect, both remarks survive, and the newer name wins ([ADR 0010](adr/0010-embedded-remarks-conflict-merge.md)).
  It runs in CI with the end-to-end suite:
  [`e2e/tests/conflict.spec.ts`](../e2e/tests/conflict.spec.ts). The server there is a fake
  CouchDB, so this proves the app's merge, not the production database.

## Devices

### iOS Safari: a home-screen app keeps its data for a week

Why: iOS Safari can delete script-written storage after seven days without use. Apps added to
the home screen are exempt (#112). Playwright's WebKit cannot stand in for this.

1. On an iPhone, open `https://app.matter-manager.io` in Safari.
2. Tap Share, then "Add to Home Screen".
3. Open the app from the home screen icon, not from Safari.
4. Sign in.
5. Add a device: "Add a device", then the four steps, then Save. Note its name.
6. Open Settings. Under "Storage on this device", note the sentence it shows.
7. Close the app. Do not open it, from the icon or from Safari, for at least seven full days.
8. After seven days, open the app from the home screen icon.

Pass: the device from step 5 is in the list, with its pairing code.

Record: the date of step 5 and of step 8, the iOS version, and the storage sentence from step 6.

### A passkey on real iOS

Why: CI tests passkeys only against emulated authenticators. Most users will hold their passkey
in iCloud Keychain.

1. On an iPhone, open `https://app.matter-manager.io` and sign in another way.
2. Open Account. Under "Passkeys", tap "Add a passkey".
3. Confirm with Face ID or Touch ID, saving to iCloud Keychain.
4. Check that the app says "Passkey added." and lists the passkey.
5. Sign out.
6. Tap "Sign in", then "Sign in with a passkey". Choose the passkey and confirm.

Pass: step 4 shows the new passkey, and step 6 signs you in to the same account. The header
shows the same email address as before.

Record: the iOS version, and which authenticator stored the passkey.

### Android Chrome: scanning with the camera

Why: on Android, Chrome reads QR codes with the built-in `BarcodeDetector`. Most users take this
path. The ZXing fallback, over 400 kB, should not load there (`frontend/src/ui/scan/detector.ts`).

1. On an Android phone, open `https://app.matter-manager.io` in Chrome and sign in.
2. Tap "Add a device". On the first step, tap "Scan".
3. Allow the camera when Chrome asks.
4. Hold a real Matter QR code (it starts with `MT:`) in view.

Pass: the setup code field fills with the code, and the steps go on as normal. If you can attach
Chrome's remote inspector (`chrome://inspect` on a desktop), its Network panel shows no large
decoder chunk loading when the scanner opens.

Record: the phone model, the Android and Chrome versions, and whether the inspector was used.

### Desktop: one engine that is not Chromium

Why: CI runs Chromium only.

Use Firefox or Safari on a desktop.

1. Open `https://app.matter-manager.io` and sign in.
2. Add a device by typing its setup code. Firefox and desktop Safari have no `BarcodeDetector`,
   so this is the path their users take.
3. Open the device, add a remark, and edit its name.
4. Export a PDF from the device list, and open it.
5. Reload once while online. Then disconnect the network and reload again.

Pass: every step works. The PDF shows the device. After step 5 the app opens offline and the
device is there.

Record: the browser and its version, the operating system, and any step that failed.

## The live instance

### Operator controls from SECURITY.md

Why: the backend's CI checks the access model against a container. It cannot check that the
deployment applied it.

Each control is in the table in [SECURITY.md](../SECURITY.md), "Deliberate trade-off". The
database's public host is `couch.matter-manager.io`, behind Caddy on the droplet
(matter-manager-backend, `infra/matter-manager.caddy`).

| Control | What to do | Pass |
|---|---|---|
| Transport | From a machine outside the droplet, try to connect to port 5984 on the database host. Do not trust `ufw status`: Docker's published ports bypass it. | The connection is refused or times out. `couch.matter-manager.io` answers over HTTPS only. |
| Admin party | `curl -s -o /dev/null -w '%{http_code}\n' https://couch.matter-manager.io/` with no credentials. | `401`. An admin party would answer. |
| `_all_dbs` | `curl -s -o /dev/null -w '%{http_code}\n' https://couch.matter-manager.io/_all_dbs` | `404`, from Caddy. |
| Fauxton | `curl -s -o /dev/null -w '%{http_code}\n' https://couch.matter-manager.io/_utils/` | `404`, from Caddy. |
| Disk | Procedure not documented: ask the operator. | The operator confirms the database volume is encrypted. |
| Backups | Procedure not documented: ask the operator. | The operator confirms backups are encrypted at rest and in transit. |
| Access review | Nothing to test on the instance. This is what revocation does: "no new data", not "data withdrawn". | The operator has read it. |
| `ESCROW_KEK` | `curl -s -o /dev/null -w '%{http_code}\n' https://app.matter-manager.io/api/escrowkey` Then ask the operator where the KEK backup is kept. Do not ask to see it. | `200`, so escrow is on (a `404` means no KEK). The backup exists out of band, not beside the database backups. |

Record: the date, and each control's result. For a control the operator confirmed, record who
confirmed it.

## The backup

### A backup restored into a clean environment

Why: "A backup that has never been restored is not a backup" (#57). Do it once, deliberately,
before anyone else's data is in there.

Procedure not documented: ask the operator. Neither this repository nor matter-manager-backend
describes how backups are taken or restored.

Pass, at least: the restored CouchDB holds the same project databases as production, a project
opens in the app against it, and its setup codes decrypt. Codes decrypt only if the restored
`matter_manager` database holds `escrow:keys` and the API runs with the original `ESCROW_KEK`
(SECURITY.md, "The escrow key encryption key").

Record: the date, the backup's date, where it was restored, how long it took, and anything that
was missing.

## Sign-in, end to end on the live instance

Use `https://app.matter-manager.io`. Start each check signed out, from a private window.

### Google

1. Check the redirect first:
   `curl -sS -o /dev/null -D- https://app.matter-manager.io/api/auth/google | grep -i '^location'`
   ([GOOGLE-SIGN-IN.md](GOOGLE-SIGN-IN.md), "Checking it works").
2. Open the app. Tap "Sign in", then "Sign in with Google".
3. Choose a Google account and agree.

Pass: step 1 prints a `Location` on `https://accounts.google.com/` with
`redirect_uri=https://app.matter-manager.io/api/auth/google/callback` (URL-encoded) and
`code_challenge_method=S256`. After step 3 you are back in the app, signed in, and the header
shows the Google account's email address.

Record: the account used (a test account, not a customer's), and any error Google showed.

### GitHub

1. Open the app. Tap "Sign in", then "Sign in with GitHub".
2. Authorize the app on GitHub.
3. If a GitHub account without a verified primary email address is available, repeat with it.

Pass: step 2 returns you to the app, signed in, and the header shows the account's verified
primary email address. Step 3 is refused: the backend accepts only a verified primary address
(matter-manager-backend README, "GitHub sign-in").

Record: the account used, and whether step 3 was possible.

### Email one-time code

This also proves that production email is delivered.

1. Open the app. Tap "Sign in", then "Sign in with email".
2. Enter an address you can read, then "Send code".
3. Find the email. Note how long it took, and whether it landed in spam.
4. Enter the code under "Sign-in code", then "Sign in".

Pass: the email arrives, and step 4 signs you in. A code is valid for 10 minutes
(matter-manager-backend README, "Email sign-in").

Record: the mail provider of the address, the delivery time, and whether it went to spam.
