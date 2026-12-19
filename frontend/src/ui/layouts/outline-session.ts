/**
 * One "Outline rooms" session of the layout view (#464, spec *Room outlines*): which room is
 * chosen, and what has been outlined or taken off since the mode began.
 *
 * Kept apart from the view, as `PlacingSession` is, so the rules read in one place: nothing is
 * written until Save, choosing a shape for a room takes that shape off any other room and the
 * room's outline off its other spellings (one outline per room, one room per shape), and choosing
 * a room's own shape again takes its outline off.
 *
 * No DOM and no Lit.
 *
 * @module
 */

import {
  type LayoutHead,
  liveOutlines,
  type OutlineChange,
  outlinesAfter,
  type RoomOutline,
  roomPathKey,
  type ShapePath,
} from '../../domain/index.js'

/**
 * The stamp the working set is read with: later than any real one, so in `liveOutlines` this
 * session's choices win over every stored entry, as they will once saved with the real time.
 */
const PENDING = '9999-12-31T23:59:59.999Z'

const sameShape = (a: ShapePath, b: ShapePath): boolean =>
  a.length === b.length && a.every((index, at) => index === b[at])

/** What a choice did: outlined the room, or took its outline off. */
export type OutlineResult = 'outlined' | 'cleared'

/** The working set of one outline session. See the module documentation. */
export class OutlineSession {
  readonly #changes = new Map<string, OutlineChange>()
  /** The room the next shape outlines. */
  room: string

  constructor(room: string) {
    this.room = room
  }

  /** What Save writes: every room outlined or taken off, and how. */
  get changes(): ReadonlyMap<string, OutlineChange> {
    return this.#changes
  }

  /** Whether leaving would lose a change that Save has not written. */
  get changed(): boolean {
    return this.#changes.size > 0
  }

  /** The outlines as they would be after Save: what the view draws while outlining. */
  outlines(head: LayoutHead): readonly RoomOutline[] {
    return liveOutlines({ ...head, outlines: outlinesAfter(head, this.#changes, PENDING) })
  }

  /**
   * Outlines {@link room} with a shape, or takes its outline off when that shape is already its
   * outline. Any other room on the shape loses it, and so do the room's other spellings.
   */
  choose(head: LayoutHead, shape: ShapePath): OutlineResult {
    const now = this.outlines(head)
    const key = roomPathKey(this.room)
    const own = now.find((outline) => roomPathKey(outline.room) === key)
    if (own !== undefined && sameShape(own.shape, shape)) {
      this.#changes.set(own.room, 'removed')
      return 'cleared'
    }
    for (const outline of now) {
      const sameRoom = roomPathKey(outline.room) === key
      if ((sameRoom || sameShape(outline.shape, shape)) && outline.room !== this.room) {
        this.#changes.set(outline.room, 'removed')
      }
    }
    this.#changes.set(this.room, [...shape])
    return 'outlined'
  }
}
