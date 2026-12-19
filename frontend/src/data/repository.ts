/**
 * A typed repository over one document type in a PouchDB database.
 *
 * **This package constructs no database.** A repository is handed one. That is not taste: the
 * allowlisted runtime build, `pouchdb-browser`, references `self` at module scope and cannot
 * be imported in Node at all, so a package that imported it could only be tested in a browser.
 * Inverting the dependency means `src/ui` supplies the browser build, the tests supply
 * `pouchdb-core` plus the memory adapter, and this code cares about neither.
 *
 * The only PouchDB thing named here is the *type* `PouchDB.Database`, which is erased.
 *
 * @module
 */

// The prefix test only: a pure string check, which reaches no WebCrypto (see `FieldCipher`).
import { isEncryptedField } from '../domain/crypto/envelope.js'
import {
  type DocumentType,
  documentTypeOf,
  idRange,
  type Revision,
  schemaVersionOf,
  type Unsaved,
} from '../domain/index.js'
import type { Conflicted } from './conflicts.js'
import { recordSchema } from './schema-gate.js'

/**
 * Encrypts and decrypts one field value, bound to its document and field (#302).
 *
 * This is the whole of what `data/` knows about cryptography: an injected pair of functions —
 * plus the `enc:` prefix test, so ciphertext met with no key state fails closed (#333).
 * The instance is built in `ui/db/` from `domain/crypto`, so this package imports WebCrypto as
 * little as it imports PouchDB — which is not at all, and for the same testability reason.
 */
export type FieldCipher = {
  encrypt(docId: string, field: string, value: string): Promise<string>
  decrypt(docId: string, field: string, value: string): Promise<string>
}

/**
 * Whether a project's data-encryption key is in hand.
 *
 * *Unlocked* carries the cipher bound to the project DEK. *Locked* means the database holds
 * ciphertext this device cannot open yet (its wrap has not arrived) — a transient state when
 * online, with a strict contract: reads omit the secrets, writes are refused. See the spec,
 * "Locked projects: the data-layer contract".
 */
export type KeyState = { kind: 'unlocked'; cipher: FieldCipher } | { kind: 'locked' }

/**
 * A key state, or a function that resolves one.
 *
 * The function form exists because repositories are constructed synchronously (`ui/db` memoises
 * them per opened database) while unlocking a project is asynchronous. The provider is consulted
 * on every operation, which is also the recovery seam: when escrow delivers the missing wrap
 * (#302 follow-up, F7), the provider starts answering `unlocked` and the same repository objects
 * every view already holds simply begin decrypting.
 */
export type KeyStateProvider = () => KeyState | undefined | Promise<KeyState | undefined>

/** The two fields the seam encrypts — the commissioning secrets, and nothing else (spec). */
const SECRET_FIELDS = ['payload', 'manualCode'] as const

/**
 * A document read from a locked project: the secret fields absent — absent, not emptied, so no
 * view renders a blank code as if it were one — and the document marked.
 *
 * The repository's method signatures keep answering `T`: the union would force every consumer
 * to narrow before F6 introduces the gates that actually handle the state. Consumers that may
 * meet a locked project test with {@link isLockedDocument}.
 */
export type LockedDocument<T> = Omit<T, (typeof SECRET_FIELDS)[number]> & {
  readonly locked: true
}

/** Whether a read answered a {@link LockedDocument} — the narrow half of its typing note. */
export function isLockedDocument(document: object): document is { readonly locked: true } {
  return (document as { locked?: unknown }).locked === true
}

/**
 * A write was refused because the project is locked.
 *
 * Deliberately its own class rather than a message: there is no DEK to encrypt with, and a
 * caller that wrote anyway — having read documents whose decrypted form dropped the ciphertext —
 * would destroy the stored secret. F6 surfaces this as a problem string; everything below it
 * only needs `instanceof`.
 */
export class ProjectLockedError extends Error {
  constructor(operation: string) {
    super(
      `This project is locked on this device (its key has not arrived yet), so ${operation} is refused.`,
    )
    this.name = 'ProjectLockedError'
  }
}

/**
 * A write was refused because the document was read while the project was locked.
 *
 * The write half of the locked contract that outlives the lock (#303, found by F7): a locked
 * read carries no `payload` or `manualCode`, and once the key arrives the cipher would happily
 * encrypt what is there — nothing — storing the device without its commissioning secrets. So a
 * {@link LockedDocument} is refused **whatever the current key state**; the remedy is a fresh
 * read. A subclass rather than a sibling, so every gate that handles {@link ProjectLockedError}
 * handles this too: from the reader's side it is the same refusal, and the same next sync (whose
 * inbound change re-reads the view) resolves it.
 */
export class StaleLockedDocumentError extends ProjectLockedError {
  constructor(operation: string) {
    super(operation)
    this.name = 'StaleLockedDocumentError'
    this.message = `This document was read while its project was locked, so ${operation} it is refused; read it again first.`
  }
}

/**
 * A write was refused because the project holds documents of a newer schema than this build
 * understands (#373).
 *
 * Not a {@link ProjectLockedError}: the remedy is different. A locked project waits for its key
 * and unlocks by itself; this one needs the reader to update the application, and saying
 * "after the next sync" would send them waiting for something that never comes.
 */
export class ProjectNeedsUpdateError extends Error {
  override readonly name = 'ProjectNeedsUpdateError'

  constructor(operation: string) {
    super(
      `This project holds data from a newer version of Matter Manager, so ${operation} is refused until this one is updated.`,
    )
  }
}

/**
 * Whether the project holds a newer schema than this build understands. Asked per operation;
 * see `schema-gate.ts`.
 */
export type SchemaGate = () => Promise<boolean>

/** Normalises the two accepted forms of a key state argument. */
export async function keyStateOf(
  source: KeyState | KeyStateProvider | undefined,
): Promise<KeyState | undefined> {
  return typeof source === 'function' ? source() : source
}

/**
 * The document with each present secret field passed through `apply`. Untouched — the same
 * object — when neither field is there, so a document without a payload stays without one.
 */
async function withSecretFields<T extends Revision>(
  document: T,
  apply: (field: string, value: string) => Promise<string>,
): Promise<T> {
  const patch: Record<string, string> = {}
  for (const field of SECRET_FIELDS) {
    const value = (document as Record<string, unknown>)[field]
    if (typeof value === 'string') patch[field] = await apply(field, value)
  }
  return Object.keys(patch).length === 0 ? document : { ...document, ...patch }
}

/**
 * The locked read of a document: secrets gone, `_conflicts` stripped (as `resolve` would have),
 * marked. Cast back to `T` per the typing note on {@link LockedDocument}.
 */
function lockedView<T extends Revision>(document: Conflicted<T>): T {
  const {
    _conflicts,
    payload: _payload,
    manualCode: _manualCode,
    ...rest
  } = document as Conflicted<T> & {
    _conflicts?: unknown
    payload?: unknown
    manualCode?: unknown
  }
  return { ...rest, locked: true } as unknown as T
}

/** Whether either secret field of one revision carries the `enc:` prefix. */
function carriesCiphertext(revision: object): boolean {
  return SECRET_FIELDS.some((field) => {
    const value = (revision as Record<string, unknown>)[field]
    return typeof value === 'string' && isEncryptedField(value)
  })
}

/**
 * Whether the winner or any losing revision of a document carries an `enc:` secret: what makes a
 * keyless document read as locked (#333). Shared by the read path and the conflict watch, so the
 * two cannot disagree about when a keyless project may be merged. A losing revision already gone
 * is no evidence either way.
 */
export async function anyRevisionCarriesCiphertext(
  database: PouchDB.Database,
  document: Conflicted<object & { readonly _id: string }>,
): Promise<boolean> {
  if (carriesCiphertext(document)) return true
  for (const rev of document._conflicts ?? []) {
    try {
      if (carriesCiphertext(await database.get(document._id, { rev }))) return true
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  return false
}

/**
 * Whether a document must be read as locked under the key state in hand. The pure half of the
 * rule — the revision that was read; `repository` adds the losing revisions (see there).
 *
 * Locked state: always. **Keyless state: when a secret field carries the `enc:` prefix** (#333).
 * Keyless normally means a plaintext database from before encryption, but it is also what a
 * database looks like while its `device:*` documents have replicated in and its `key:*` ones have
 * not — nothing orders a pull, and a multi-shard `_changes` feed keeps no global order. Passing
 * that ciphertext through would put it on the QR and the copy button, send it to the catalogue
 * lookup (which stamps `catalogSource: 'unusable'` for good), and let a save store it back as a
 * "plaintext" code. So it fails closed into the existing locked contract, which every consumer
 * already gates on; a genuine plaintext value never carries the prefix (a payload is `MT:…`, a
 * manual code is digits), so real plaintext databases read exactly as before. Unlocked: never —
 * the cipher decrypts the prefixed values and passes the rest through.
 */
function revisionReadsLocked(document: object, state: KeyState | undefined): boolean {
  if (state?.kind === 'locked') return true
  if (state !== undefined) return false
  return carriesCiphertext(document)
}

/** Whether a document about to be written carries a secret in plaintext. */
function carriesPlaintextSecret(document: object): boolean {
  return SECRET_FIELDS.some((field) => {
    const value = (document as Record<string, unknown>)[field]
    return typeof value === 'string' && !isEncryptedField(value)
  })
}

/** Reading and writing one document type. */
export interface Repository<T extends Revision> {
  /** The document, or `undefined` if there is none with that id. */
  get(id: string): Promise<T | undefined>
  /** Every document of this type, in id order. */
  list(): Promise<T[]>
  /** Writes the document and returns it as stored, with its new `_rev` and `updatedAt`. */
  save(document: Unsaved<T>): Promise<T>
  /**
   * Writes the document as read, keeping its `updatedAt`, and returns it with its new `_rev`.
   *
   * Only for a write that changes no user-entered field: the catalogue block, which carries
   * its own clock (`catalogCheckedAt`). Restamping would let such a write, made on a stale
   * replica, outrank a real edit in the merge's `(updatedAt, _rev)` order (ruling R26).
   */
  saveKeepingUpdatedAt(document: T): Promise<T>
  /** Deletes the document. Takes the document, not the id, because the `_rev` must be current. */
  remove(document: T): Promise<void>
}

/** PouchDB reports a missing document with `status: 404`; everything else is a real failure. */
function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
  )
}

/**
 * Builds a repository for one document type.
 *
 * @param database an open PouchDB database, supplied by the caller
 * @param type the document type this repository owns; it bounds `list` and guards `save`
 * @param now the clock, injected so tests are deterministic and this package holds no ambient
 *   time. Every write is stamped with it.
 * @param resolve what to do about a conflicted document, from `conflicts.ts`. **Required, not
 *   optional**: a repository built without one would return the winning revision and silently
 *   drop whatever was written concurrently, which is the exact failure ADR 0010 exists to
 *   prevent. Making it a constructor argument means no repository can exist that has not said
 *   what it does about conflicts.
 * @param keyState the project's key state (#302), or a provider for it. **Omitted means
 *   plaintext** — the pre-encryption behaviour, kept for `mm-local`-style databases and unit
 *   tests — except that a document any of whose revisions carries an `enc:`-prefixed secret
 *   still reads locked (#333; see `readsLocked`). Given but resolving to `undefined` (a project
 *   whose wraps have not arrived): reads as in the omitted case, and every write carrying a
 *   plaintext secret throws {@link ProjectLockedError} (#336). Unlocked: `payload` and
 *   `manualCode` are encrypted on the way in and decrypted on the way out. Locked: reads omit the
 *   two fields and mark the document ({@link LockedDocument}), writes throw
 *   {@link ProjectLockedError}.
 * @param newerSchema whether the project holds a newer schema than this build (#373), asked per
 *   operation. When it does, every write throws {@link ProjectNeedsUpdateError} and reads answer
 *   the winning revision unresolved. Omitted means never, for `mm-local`-style databases.
 */
export function repository<T extends Revision>(
  database: PouchDB.Database,
  type: DocumentType,
  now: () => string,
  resolve: (document: Conflicted<T>) => Promise<T>,
  keyState?: KeyState | KeyStateProvider,
  newerSchema: SchemaGate = async () => false,
): Repository<T> {
  /** The key state right now — asked per operation, which is what lets F7 unlock in place. */
  const currentKeyState = (): Promise<KeyState | undefined> => keyStateOf(keyState)

  /**
   * How a read answers a document: resolved, unless the project is of a newer schema (#373).
   * Then the winning revision is answered as it stands, because resolution writes (the merge and
   * the prune), and a merge written by a build that does not know every shape it is merging is
   * the loss #373 exists to prevent. The conflict waits for a build that does.
   */
  const settle = async (document: Conflicted<T>, newer: boolean): Promise<T> => {
    if (!newer) return resolve(document)
    const { _conflicts: _, ...winner } = document
    return winner as unknown as T
  }

  /**
   * {@link revisionReadsLocked}, over every revision the read could surface.
   *
   * Keyless, the winner is not enough: resolution merges by `updatedAt`, so a newer losing
   * revision holding ciphertext would win the merge and reach the caller as a code. So the losing
   * revisions are read — before resolving, never after, because resolution writes (the merge and
   * the prune) and a locked read must not write. Only keyless and only when there is a conflict,
   * so the common read pays nothing. A losing revision already gone is no evidence either way;
   * resolution meets the same 404 and raises it, as it always has.
   */
  const readsLocked = async (
    document: Conflicted<T>,
    state: KeyState | undefined,
  ): Promise<boolean> => {
    if (state !== undefined) return revisionReadsLocked(document, state)
    return anyRevisionCarriesCiphertext(database, document)
  }

  /**
   * The stored document decrypted, or returned as-is on a plaintext repository. Only reached
   * for a document {@link readsLocked} let through, so a non-unlocked state here is plaintext.
   */
  const decrypted = async (document: T, state: KeyState | undefined): Promise<T> =>
    state?.kind !== 'unlocked'
      ? document
      : withSecretFields(document, (field, value) =>
          state.cipher.decrypt(document._id, field, value),
        )

  /** Writes a document of this type exactly as given; both save paths end here. */
  async function put(document: T): Promise<T> {
    const actualType = documentTypeOf(document._id)
    if (actualType !== type) {
      // Saved through the wrong repository, a document is outside this type's key range and
      // outside the other's guard: it reads back by id and appears in no list at all.
      throw new TypeError(
        `A ${type} repository cannot save ${JSON.stringify(document._id)}; that id is ${
          actualType === undefined ? 'not one this application writes' : `a ${actualType}`
        }.`,
      )
    }
    // Before the key state, and regardless of it: a document read while locked has no secrets
    // to encrypt, and saving it under a key that arrived since would store the device without
    // them. The marker survives every planner (they all spread the document they are given),
    // which is what makes this check reachable from the views.
    if (isLockedDocument(document)) throw new StaleLockedDocumentError('saving')
    if (await newerSchema()) throw new ProjectNeedsUpdateError('saving')
    const state = await currentKeyState()
    // There is no DEK to encrypt with, and the caller's document — read with the ciphertext
    // dropped — would overwrite the stored secret with nothing.
    if (state?.kind === 'locked') throw new ProjectLockedError('saving')
    // A project repository whose key state resolves to nothing (#336) refuses every plaintext
    // secret, unconditionally. Every project is born with its keys — creation, import and the
    // catalogue's adoption all write `key:*` before the first device — so a project database
    // without them is one whose wraps have not arrived yet, never a plaintext project, and a
    // secret written now would stay plaintext at rest for good (nothing re-encrypts; spec
    // decision 2). Refused as locked, so the F6 gates say "after the next sync". No scan, no cache,
    // nothing that replication can race. A document carrying no secret has nothing to leak and is
    // written as before; a repository built with no key state at all (`mm-local`, unit tests) is
    // the plaintext mode and is not a project.
    if (state === undefined && keyState !== undefined && carriesPlaintextSecret(document)) {
      throw new ProjectLockedError('saving')
    }
    const stored =
      state === undefined
        ? document
        : await withSecretFields(document, (field, value) =>
            state.cipher.encrypt(document._id, field, value),
          )
    // The marker first, so this database never holds the document without it (#373). Other
    // replicas may still receive them in either order; see `recordSchema`.
    // Asked again here, at the commit point, after every await above (#373 review): a marker
    // that replication delivered while the key state resolved or the secrets were encrypted
    // stops this write too. The first check, before them, is what makes a project that is both
    // newer and locked say "update" rather than "wait for the key".
    if (await newerSchema()) throw new ProjectNeedsUpdateError('saving')
    await recordSchema(database, schemaVersionOf(document))
    const { rev } = await database.put(stored as unknown as PouchDB.Core.PutDocument<object>)
    // The caller gets the document back as it handed it over — plaintext — with its new `_rev`:
    // the return value is what views keep and re-save, and ciphertext must never reach them.
    return { ...document, _rev: rev }
  }

  return {
    async get(id: string): Promise<T | undefined> {
      let document: Conflicted<T>

      try {
        // `conflicts: true` on every read, not only where one is expected. A conflict is
        // created by replication rather than by this browser, so there is no read at which one
        // is *not* expected, and the resolver is what turns the annotation back into a
        // document — including stripping it, which must happen whether or not there was one.
        document = (await database.get(id, { conflicts: true })) as unknown as Conflicted<T>
      } catch (error) {
        // Only "not there". A closed database, a corrupt file or a failed request still
        // throws, because swallowing those would turn an outage into an empty catalogue.
        if (isMissing(error)) return undefined
        throw error
      }

      // Locked, the document is answered without resolving: resolution *writes* (the merge and
      // the prune), the locked contract refuses every write, and the conflict loses nothing by
      // waiting — the next unlocked read merges it exactly as this one would have. That holds for
      // ciphertext met keyless too (see `readsLocked`).
      const state = await currentKeyState()
      if (await readsLocked(document, state)) return lockedView(document)
      const newer = await newerSchema()

      // Outside the guard, and that placement is the whole point. Resolving reads each losing
      // revision by `_rev`, and one of those can be gone — compacted away, or removed by
      // another resolver — which raises the same 404 this document's own absence would. Inside
      // the guard that becomes "there is no such device", about a device that is right there.
      return decrypted(await settle(document, newer), state)
    },

    async list(): Promise<T[]> {
      const { rows } = await database.allDocs({
        ...idRange(type),
        include_docs: true,
        conflicts: true,
      })
      const state = await currentKeyState()
      const newer = await newerSchema()
      // A ranged `_all_docs` omits deleted documents entirely - verified, rather than assumed
      // from the shape of the API - so `doc` is in practice always present. The guard is a
      // type-level one: the row type declares `doc` optional (it genuinely is absent for a
      // `keys`-style query), and narrowing here is better than casting past it. A mutation
      // probe will report this branch as unreachable, and it is.
      const documents = rows.flatMap((row) =>
        row.doc ? [row.doc as unknown as Conflicted<T>] : [],
      )
      // Locked rows skip `resolve` for the reason `get` gives: resolution writes. Decided per row,
      // since keyless the evidence is in each document's own fields.
      return Promise.all(
        documents.map(async (document) =>
          (await readsLocked(document, state))
            ? lockedView(document)
            : decrypted(await settle(document, newer), state),
        ),
      )
    },

    async save(document: Unsaved<T>): Promise<T> {
      // Spread last so a caller cannot supply their own `updatedAt`, even by casting past
      // `Unsaved`. The stamp is half of the conflict merge's total order (ADR 0010).
      return put({ ...document, updatedAt: now() } as unknown as T)
    },

    saveKeepingUpdatedAt(document: T): Promise<T> {
      return put(document)
    },

    async remove(document: T): Promise<void> {
      // Refused like the saves: not because a tombstone could leak anything, but because a
      // deletion is a write the reader decided on while unable to see what they were deleting.
      if (await newerSchema()) throw new ProjectNeedsUpdateError('deleting')
      if ((await currentKeyState())?.kind === 'locked') throw new ProjectLockedError('deleting')
      // And a deletion decided on a locked read stays refused after the unlock, for the same
      // reason: the reader confirmed it without being able to see the code it destroys.
      if (isLockedDocument(document)) throw new StaleLockedDocumentError('deleting')
      // A tombstone carrying nothing but `_deleted`, which is what `remove` writes. Storing the
      // document's fields on the deleted revision instead would make a deletion orderable
      // against a concurrent edit — but no such comparison is ever made (see `conflicts.ts` on
      // why a deleted branch never reaches a merge), and it would leave `manualCode` and
      // `payload` — the setup secrets — readable on the deleted revision until compaction.
      // At the commit point as well, after the key-state await above (#373 review).
      if (await newerSchema()) throw new ProjectNeedsUpdateError('deleting')
      await database.remove(document._id, document._rev)
    },
  }
}
