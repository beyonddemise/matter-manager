/**
 * What the import dialog and the layout view say about a plan (#143, spec *Import*): why it was
 * refused, and what the sanitiser removed.
 *
 * Every refusal has a sentence of its own that says what to do, because "this file cannot be
 * used" leaves a person with a CAD export nowhere to go. `@lit/localize` has no plural forms, so
 * each count is two messages, as in `i18n/counts.ts`.
 *
 * Types only from the sanitiser: this module is imported statically by the Rooms page and the
 * layout view, and a value import would pull DOMPurify into their chunks.
 *
 * @module
 */

import { msg, str } from '@lit/localize'
import { getLocale } from '../i18n/localization.js'
import type { ImportProblem } from './import.js'
import type { RemovedCounts } from './sanitise.js'

/** A size in megabytes with one decimal, in the interface's locale. */
const megabytes = (bytes: number): string =>
  new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(bytes / 1_048_576)

/** Why a plan cannot be imported or shown, and what to do about it. */
export function planProblemText(problem: ImportProblem): string {
  switch (problem.kind) {
    case 'too-large':
      return msg(
        str`The file is ${megabytes(problem.bytes)} MB. A plan can be at most 2 MB. Simplify it or export it without embedded images.`,
        { id: 'plan.problem.too-large' },
      )
    case 'not-utf8':
      return msg('The file is not UTF-8 text. Save the SVG as UTF-8 and try again.')
    case 'malformed':
      return msg('The file is not well-formed SVG. Open it in a drawing program and save it again.')
    case 'not-svg':
      return msg('The file is not an SVG drawing.')
    case 'doctype':
      return msg(
        'The file declares a DOCTYPE, which a plan does not need. Export it again without one.',
      )
    case 'too-many-elements':
      return msg('The drawing has more than 100,000 elements. Simplify it and try again.')
    case 'too-many-comments':
      return msg(
        'The drawing has more than 2,000 comments. Export it again without comments and try again.',
      )
    case 'too-many-cdata':
      return msg(
        'The drawing has more than 1,000 CDATA sections. Export it again without them and try again.',
      )
    case 'too-many-attributes':
      return msg(
        'An element of the drawing has more than 1,000 attributes. Simplify it and try again.',
      )
    case 'too-many-namespaces':
      return msg(
        'The drawing declares more than 200 XML namespaces. Export it again as plain SVG and try again.',
      )
    case 'too-deep':
      return msg('The drawing nests groups more than 64 levels deep. Flatten it and try again.')
    case 'no-geometry':
      return msg(
        'The drawing has no usable size. Give it a viewBox, or a width and height in pixels.',
      )
    case 'use-cycle':
      return msg('The drawing has a shape that repeats itself endlessly, so it cannot be shown.')
    case 'too-many-instances':
      return msg(
        'The drawing repeats its shapes into more than 100,000 copies. Simplify it and try again.',
      )
    case 'nothing-drawable':
      return msg('Nothing is left to draw once unsafe content is removed.')
    case 'too-large-after-cleaning':
      return msg(
        str`The plan is ${megabytes(problem.bytes)} MB, larger than 2 MB once cleaned for safe display. Simplify it, or save it with styles as attributes, and try again.`,
        { id: 'plan.problem.too-large-after-cleaning' },
      )
    case 'unstable':
      return msg(
        'The plan changes each time it is cleaned, so it cannot be stored. Save it again in a drawing program and try again.',
      )
    case 'viewer-unavailable':
      return msg(
        'The plan viewer could not be loaded. Connect to the internet and choose the file again.',
      )
    case 'unreadable':
      return msg('The file could not be read. Choose it again.')
  }
}

/** One count of one kind of removed content, in words, or `undefined` for none. */
function countText(kind: keyof RemovedCounts, count: number): string | undefined {
  if (count === 0) return undefined
  const one = count === 1
  switch (kind) {
    case 'scripts':
      return one ? msg('1 script') : msg(str`${count} scripts`)
    case 'embeddedContent':
      return one ? msg('1 embedded document') : msg(str`${count} embedded documents`)
    case 'animations':
      return one ? msg('1 animation') : msg(str`${count} animations`)
    case 'links':
      return one ? msg('1 link') : msg(str`${count} links`)
    case 'eventHandlers':
      return one ? msg('1 event handler') : msg(str`${count} event handlers`)
    case 'unsafeUrls':
      return one ? msg('1 unsafe address') : msg(str`${count} unsafe addresses`)
    case 'externalReferences':
      return one ? msg('1 external reference') : msg(str`${count} external references`)
    case 'styleRules':
      return one ? msg('1 style rule') : msg(str`${count} style rules`)
    case 'reservedNames':
      return one ? msg('1 reserved name') : msg(str`${count} reserved names`)
    case 'otherElements':
      return one ? msg('1 other element') : msg(str`${count} other elements`)
    case 'otherAttributes':
      return one ? msg('1 other attribute') : msg(str`${count} other attributes`)
  }
}

/**
 * Why a deletion did nothing: the drawing was not on this device, and deleting it means fetching
 * it first so the deletion reaches the server's copy (`LayoutRepository.remove`). One sentence
 * for the layout view and the Rooms page.
 */
export function deleteNeedsConnectionText(): string {
  return msg(
    'The plan was not deleted: deleting it needs a connection. Try again when you are online.',
  )
}

/**
 * "Removed: 2 scripts, 14 event handlers, and 1 external reference.", so a person whose plan
 * looks different knows why. `undefined` when nothing was removed.
 */
export function removedText(removed: RemovedCounts): string | undefined {
  const parts = (Object.keys(removed) as (keyof RemovedCounts)[]).flatMap(
    (kind) => countText(kind, removed[kind]) ?? [],
  )
  if (parts.length === 0) return undefined
  const list = new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(parts)
  return msg(str`Removed: ${list}.`, { desc: 'A list of what was removed from an imported plan.' })
}
