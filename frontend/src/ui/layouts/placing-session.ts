/**
 * One placing session of the layout view (#143, spec *Placing*): what has been moved since
 * Place devices was pressed, which marker is selected, and which pointer is dragging.
 *
 * Kept apart from the view so the rules read in one place: nothing is written until Save, a
 * selection remembers where its marker was so Escape can put it back, and one pointer at a time
 * moves a marker (a second finger on a phone neither starts a drag nor moves anything).
 *
 * No DOM and no Lit: the view asks, renders and announces.
 *
 * @module
 */

import {
  type LayoutHead,
  nudged,
  type PlacingChange,
  type PlanPosition,
  planCentre,
  type ViewBox,
} from '../../domain/index.js'

/** Where a marker was when it was selected: a change of this session, or none (the head's). */
interface Origin {
  readonly uuid: string
  readonly change: PlacingChange | undefined
}

/** The working set of one placing session. See the module documentation. */
export class PlacingSession {
  readonly #viewBox: ViewBox
  readonly #changes = new Map<string, PlacingChange>()
  #origin: Origin | undefined
  #pointer: number | undefined

  constructor(viewBox: ViewBox) {
    this.#viewBox = viewBox
  }

  /** What Save writes: every device moved or removed, and how. */
  get changes(): ReadonlyMap<string, PlacingChange> {
    return this.#changes
  }

  /** The selected device's uuid, if one is. */
  get selected(): string | undefined {
    return this.#origin?.uuid
  }

  /** Whether anything would be lost by leaving: a change that Save has not written. */
  get changed(): boolean {
    return this.#changes.size > 0
  }

  /**
   * The head's placements with this session's changes on top: what the view draws. A removal
   * reads as a tombstone, so the device is listed as not on the plan. `at` is the head's or empty,
   * since nothing is stamped until Save.
   */
  placements(head: LayoutHead): LayoutHead['placements'] {
    const working: Record<string, LayoutHead['placements'][string]> = { ...head.placements }
    for (const [uuid, change] of this.#changes) {
      // `defineProperty`, not assignment, so a `__proto__` key stays an entry.
      Object.defineProperty(working, uuid, {
        value: change === 'removed' ? { removed: true, at: '' } : { ...change, at: '' },
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return working
  }

  /** Where a device is now, or `undefined` when it is not on the plan. */
  positionOf(head: LayoutHead, uuid: string): PlanPosition | undefined {
    const placements = this.placements(head)
    const entry = Object.hasOwn(placements, uuid) ? placements[uuid] : undefined
    return entry === undefined || entry.removed === true ? undefined : { x: entry.x, y: entry.y }
  }

  /**
   * Selects a device, remembering where it was for Escape. A device not on the plan appears at
   * its centre (spec, *Placing*: "An unplaced device appears at the plan's centre").
   */
  select(head: LayoutHead, uuid: string): PlanPosition {
    if (this.#origin?.uuid !== uuid) this.#origin = { uuid, change: this.#changes.get(uuid) }
    const at = this.positionOf(head, uuid) ?? planCentre(this.#viewBox)
    this.#changes.set(uuid, at)
    this.#forgetNoOp(head, uuid)
    return at
  }

  /** Moves a device to a position: a click, a tap, a drag. */
  moveTo(head: LayoutHead, uuid: string, at: PlanPosition): void {
    this.#changes.set(uuid, at)
    this.#forgetNoOp(head, uuid)
  }

  /** Moves the selected device one arrow-key step, or ten with Shift; answers where it is. */
  nudge(
    head: LayoutHead,
    dx: -1 | 0 | 1,
    dy: -1 | 0 | 1,
    large: boolean,
  ): PlanPosition | undefined {
    const uuid = this.selected
    const from = uuid === undefined ? undefined : this.positionOf(head, uuid)
    if (uuid === undefined || from === undefined) return undefined
    const at = nudged(this.#viewBox, from, dx, dy, large)
    this.moveTo(head, uuid, at)
    return at
  }

  /** Enter: keeps the selected device where it is, and lets it go. */
  confirm(): void {
    this.#origin = undefined
  }

  /** Escape: puts the selected device back where it was when it was selected, and lets it go. */
  revert(head: LayoutHead): void {
    const origin = this.#origin
    if (origin === undefined) return
    if (origin.change === undefined) this.#changes.delete(origin.uuid)
    else this.#changes.set(origin.uuid, origin.change)
    this.#origin = undefined
    this.#forgetNoOp(head, origin.uuid)
  }

  /** Delete: takes the selected device off the plan, and lets it go. */
  remove(head: LayoutHead): string | undefined {
    const uuid = this.selected
    if (uuid === undefined) return undefined
    this.#changes.set(uuid, 'removed')
    this.#origin = undefined
    this.#forgetNoOp(head, uuid)
    return uuid
  }

  /**
   * Starts a drag for `pointerId`, unless another pointer is already dragging: one pointer at a
   * time, so two fingers cannot fight over a marker.
   */
  beginDrag(pointerId: number): boolean {
    if (this.#pointer !== undefined) return false
    this.#pointer = pointerId
    return true
  }

  /** Whether `pointerId` is the pointer dragging. */
  drags(pointerId: number): boolean {
    return this.#pointer === pointerId
  }

  /** Ends the drag of `pointerId`; another pointer's end changes nothing. */
  endDrag(pointerId: number): void {
    if (this.#pointer === pointerId) this.#pointer = undefined
  }

  /**
   * Forgets a change that leaves the device where the head has it, so moving a marker away and
   * back is not "unsaved", and Save does not restamp a position nobody changed.
   */
  #forgetNoOp(head: LayoutHead, uuid: string): void {
    const change = this.#changes.get(uuid)
    const stored = Object.hasOwn(head.placements, uuid) ? head.placements[uuid] : undefined
    const same =
      change === undefined ||
      (change === 'removed'
        ? stored === undefined || stored.removed === true
        : stored !== undefined &&
          stored.removed !== true &&
          stored.x === change.x &&
          stored.y === change.y)
    if (same) this.#changes.delete(uuid)
  }
}
