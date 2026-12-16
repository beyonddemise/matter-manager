/**
 * The sentence for a domain problem code, in the language the interface is showing.
 *
 * `src/domain` reports **codes** rather than sentences, because it is imported by
 * `backend` as well and a translation runtime belongs in neither a pure domain layer nor
 * a server. It still carries an English sentence on every error, which is the right thing for
 * a log or an API response and the wrong thing to put on a German screen (#75).
 *
 * This module is where a code becomes a sentence. It is the only place that knows both.
 *
 * **A switch, not a lookup table.** The table would have to be built at module scope, and
 * `msg()` resolves against whichever locale is active *when it is called* — so a table would
 * freeze every sentence into whatever language happened to be loaded at import time, and a
 * locale switch would leave these strings behind while the rest of the page changed. Calling
 * `msg()` inside the function is what makes them follow.
 *
 * @module
 */

import { msg } from '@lit/localize'
import { ProjectLockedError, ProjectNeedsUpdateError } from '../../data/index.js'
import type { DraftProblem } from '../../domain/index.js'
import type { ImageProblem } from '../scan/image.js'

/**
 * The fallback for a code this build does not know.
 *
 * Unreachable while the switch below is exhaustive, which the compiler enforces: adding a
 * member to `DraftProblem` without adding a case here makes `problem` something other than
 * `never` and this call stops type-checking.
 *
 * It returns rather than throws on purpose. This runs inside a render, and the situation it
 * would be reached in — a stale bundle meeting a newer code — is one where a vague sentence is
 * a far better outcome for the user than a blank screen.
 */
function unknownProblem(_problem: never): string {
  return msg('This could not be read. Check it against what is printed on the device.')
}

/** What a problem code means to the person looking at the form. */
export function problemMessage(problem: DraftProblem): string {
  switch (problem) {
    // The form's own fields.
    case 'nameEmpty':
      return msg('A device needs a name; that is what makes it findable later.')
    case 'roomPathEmpty':
      return msg('A device needs a room. Type a name to create one, or pick an existing room.')
    case 'roomPathEmptySegment':
      return msg(
        'A room path is one or more names separated by "/", so "Ground Floor/Kitchen" works but a doubled or trailing "/" does not.',
      )
    case 'installedAtNotACalendarDate':
      return msg('The installation date must be a real calendar date.')
    case 'remarkEmpty':
      return msg('A remark needs some text; there is nothing to record yet.')
    case 'draftEmpty':
      return msg(
        'A draft needs at least one value: a setup code, a room, a name, a spot or a serial number.',
      )

    // The setup code, in the two forms it comes in. These are kept apart rather than collapsed
    // into "the code is wrong" because they call for different things from the reader: count
    // the digits, check a character, or look for a different sticker altogether.
    case 'emptySetupCode':
      return msg('Enter the setup code printed on the device or its packaging.')
    case 'notASetupCode':
      return msg(
        'A setup code is either a Matter code beginning with "MT:" or a manual pairing code of 11 or 21 digits. This is neither.',
      )
    case 'missingPrefix':
      return msg('A Matter code begins with "MT:". This one does not.')
    case 'emptyPayload':
      return msg('Nothing follows "MT:", so there is no code here to read.')
    case 'notBase38':
      return msg(
        'This looks like a Matter code but contains characters one cannot contain. Compare it with the label.',
      )
    case 'payloadTooShort':
      return msg('This Matter code is too short to be complete; part of it is missing.')
    case 'reservedPaddingSet':
      return msg('This is not a Matter setup code that this version can read.')
    case 'manualCodeLength':
      return msg(
        'A manual pairing code has 11 or 21 digits. Spaces and dashes do not count, so only the digits matter.',
      )
    case 'manualCodeNotDigits':
      return msg('A manual pairing code contains only digits, apart from spaces and dashes.')
    case 'manualCodeCheckDigit':
      return msg(
        'This manual pairing code does not check out, so a digit was probably misread. Compare it with the label.',
      )
    case 'manualCodeUnknownFormat':
      return msg('This manual pairing code uses a format that this version does not know.')
    case 'manualCodeLengthContradictsFlag':
      return msg(
        'This manual pairing code says it carries a manufacturer and product, but is not long enough to. A digit is probably missing.',
      )
    case 'manualCodeGroupOutOfRange':
      return msg(
        'This manual pairing code is malformed; one of its groups holds an impossible value.',
      )

    // Reachable only from code that *builds* a payload rather than reads one, so a user does
    // not normally meet them. Translated anyway: the union forwards them, and an English
    // sentence appearing on a German screen once is exactly the defect #75 is about.
    case 'fieldOutOfRange':
      return msg('One of the values in this code is outside the range the format allows.')
    case 'unknownCommissioningFlow':
      return msg('This code names a commissioning method that the format does not define.')
    case 'inconsistentDiscovery':
      return msg('This code contradicts itself about how the device can be found.')
    case 'vendorProductNotPaired':
      return msg('A manufacturer and a product must be given together, or neither given at all.')

    default:
      return unknownProblem(problem)
  }
}

/**
 * What went wrong with a picture someone chose, said to the person who chose it.
 *
 * Takes the wider union rather than `ImageProblem` alone, because the two failures a reader
 * meets here come from different layers and there is no reason they should learn that. A
 * picture with nothing in it is `image.ts`'s answer; a picture of a barcode that is not a setup
 * code is `readCredential`'s, and {@link problemMessage} already has the sentence for it.
 *
 * A switch for the reason the one above is a switch: `msg()` resolves against the locale active
 * when it is called, so a table built at module scope would freeze every sentence into
 * whichever language loaded first.
 */
export function imageMessage(problem: ImageProblem | DraftProblem): string {
  switch (problem) {
    case 'unreadable':
      // Does not say which formats are accepted. The answer depends on the browser - Safari
      // reads HEIC and Chrome on Linux does not - so a list here would be wrong somewhere.
      return msg('That file could not be read as an image. Choose a photograph or a screenshot.')
    case 'no-code':
      return msg(
        'No QR code was found in that image. Try a closer or sharper picture of the label.',
      )
    case 'no-decoder':
      return msg('This browser cannot read codes from images. Type the code instead.')
    default:
      // Everything else was decoded perfectly well and is simply not a setup code, which is a
      // question `problemMessage` already answers.
      return problemMessage(problem)
  }
}

/**
 * Why `data/` refused a write, when it was not a storage failure: the project is locked on this
 * device (#303), or it holds data from a newer build (#373). Each has its own remedy, so each
 * has its own sentence, and neither may be reported as "could not save to storage".
 */
export type WriteRefusal = 'locked' | 'update'

/** The refusal an error from a repository write stands for, if it is one. */
export function writeRefusalOf(error: unknown): WriteRefusal | undefined {
  if (error instanceof ProjectNeedsUpdateError) return 'update'
  if (error instanceof ProjectLockedError) return 'locked'
  return undefined
}

/** What a view says for a refused change: {@link lockedProjectMessage} or {@link needsUpdateMessage}. */
export function refusedChangeMessage(refusal: WriteRefusal): string {
  return refusal === 'update' ? needsUpdateMessage() : lockedProjectMessage('change')
}

/**
 * What a write refused on a project of a newer schema means (#373): a newer version of the
 * application wrote data this one does not understand, so it changes nothing there.
 *
 * The remedy is the update the shell offers beside it. Honest about its cost (#408 review):
 * updating reloads the app, and a reload clears what a form holds. Nothing here keeps it across
 * the reload, because the one way to would be a setup code stored unencrypted (ADR 0022). The
 * browser still asks before leaving a form with input in it, and the code is on the device.
 */
export function needsUpdateMessage(): string {
  return msg(
    'This project was saved by a newer version of Matter Manager, so this version cannot change it. Nothing was saved. Updating reloads the app and clears what you typed here, so note anything you need first; a setup code is also on the device or its label.',
  )
}

/**
 * What a write refused on a locked project means (#303): the project's key has not reached this
 * browser yet, so `data/` refuses every write with `ProjectLockedError`.
 *
 * Not a storage failure, and deliberately not worded as one: "try again" would send the reader
 * pressing a button that cannot work until replication brings the key. The one honest remedy is
 * time — the next sync — so that is what it says.
 *
 * @param refused `change` for a save, rename or delete; `export` for an archive, PDF or sheet
 */
export function lockedProjectMessage(refused: 'change' | 'export'): string {
  return refused === 'export'
    ? msg(
        'This project’s key has not reached this browser yet, so it can be exported after the next sync. Nothing was downloaded.',
      )
    : msg(
        'This project’s key has not reached this browser yet, so it can be changed here after the next sync. Nothing was saved.',
      )
}

/**
 * The heading that stands in for the QR code and the pairing code of a locked device (#303).
 *
 * A function for the reason the switches above are: `msg()` must run at render time to follow a
 * locale change.
 */
export function codePendingTitle(): string {
  return msg('Available after next sync')
}

/** The sentence under {@link codePendingTitle}: why the codes are not shown, and when they are. */
export function codePendingDetail(): string {
  return msg(
    'The QR code and the pairing code are stored encrypted, and this project’s key has not reached this browser yet. They appear here once it has synchronized.',
  )
}
