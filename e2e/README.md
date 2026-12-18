# End-to-end tests

Playwright. **Created in M2**, once there is a UI to drive.

## What belongs here

Journeys that cross layers and cannot be verified any other way:

- Scan a code, file a device, find it in the list
- Generate a PDF and assert its contents
- **Offline behaviour** via `context.setOffline(true)`: create devices with no connectivity,
  reconnect, confirm they sync
- **Conflict behaviour**: two browser contexts edit the same device offline, both reconnect,
  and both remarks survive while the newer name wins (`tests/conflict.spec.ts`, ADR 0010)

## The server

There is no backend and no CouchDB in this suite. `tests/fixtures.ts` answers the API, and
`tests/fake-couch.ts` answers `/db/**` with an in-memory CouchDB that keeps a revision tree per
document. One fake installed on two contexts is one server both reach, which is how the
conflict journey meets two browsers. The fake keeps both branches of a conflict and merges
nothing, so what converges was merged by the shipped bundle. It is a stand-in for CouchDB's
replication protocol, not CouchDB: the access model is checked against a real CouchDB in the
backend repository's CI.

## What does not

Payload decoding, validation rules and merge logic. Those are pure functions in `core`,
where hundreds of cases run in milliseconds. Testing them through a browser would be slow,
flaky, and would cover a fraction of the input space.

## Camera

Not driven directly. The scan path is exercised through manual payload entry; the decoding
itself is covered exhaustively by `core` unit tests. Automating a real camera would test
Playwright's fake-video-device support rather than this application.
