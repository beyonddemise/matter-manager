/**
 * Planning the head an import creates (#143, spec *Import*).
 *
 * The dialog collects a room and a title; this decides whether they can be stored, by the same
 * rules `readLayoutHead` reads by, and spells the room as the project already does
 * (`matchRoom`, as a new device's room is spelled), so `ground floor` files the plan under
 * `Ground Floor` instead of starting a second spelling of one room.
 *
 * @module
 */

import { matchRoom } from '../documents/draft.js'
import { documentId } from '../documents/ids.js'
import type { Unsaved } from '../documents/types.js'
import { roomPathProblem } from '../rooms/path.js'
import { isTitle, type LayoutHead, type ViewBox } from './head.js'

/** What is known about a layout about to be created. */
export interface NewLayout {
  /** A fresh uuid, shared by the head and the drawing. */
  readonly uuid: string
  /** The room as typed. */
  readonly room: string
  /** The title as typed. */
  readonly title: string
  /** When the plan was added: `createdAt`, and the first `roomAt` and `titleAt`. */
  readonly now: string
  /** The sanitised plan's `viewBox`. */
  readonly viewBox: ViewBox
  /** The size of the stored `plan.svg`, in bytes. */
  readonly bytes: number
  /** `sha256-<base64>` of the stored `plan.svg`. */
  readonly digest: string
}

/** Why the room or title of a new layout cannot be stored. */
export type NewLayoutProblem =
  /** The room is empty. */
  | 'room-empty'
  /** The room has an empty segment (`//`, a leading or trailing separator). */
  | 'room-segment'
  /** The title is empty or over 120 characters. */
  | 'title'

/**
 * Plans the head of an imported layout: no placements yet, and the plan described by its size
 * and digest so a phone can say how big the download is before it starts.
 *
 * @param rooms the project's room paths, whose spellings a typed room reuses
 */
export function planNewLayout(
  layout: NewLayout,
  rooms: readonly string[],
):
  | { readonly ok: true; readonly head: Unsaved<LayoutHead> }
  | { readonly ok: false; readonly problem: NewLayoutProblem } {
  const typed = layout.room.trim()
  const roomProblem = roomPathProblem(typed)
  if (roomProblem !== null) {
    return { ok: false, problem: roomProblem === 'empty' ? 'room-empty' : 'room-segment' }
  }
  const title = layout.title.trim()
  if (!isTitle(title)) return { ok: false, problem: 'title' }
  return {
    ok: true,
    head: {
      _id: documentId('layout', layout.uuid),
      type: 'layout',
      room: matchRoom(typed, rooms),
      title,
      viewBox: layout.viewBox,
      plan: { bytes: layout.bytes, digest: layout.digest },
      placements: {},
      roomAt: layout.now,
      titleAt: layout.now,
      createdAt: layout.now,
    },
  }
}
