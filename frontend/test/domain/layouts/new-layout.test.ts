import { describe, expect, it } from 'vitest'
import { planNewLayout, readLayoutHead } from '../../../src/domain/index.js'

/**
 * Planning the head an import creates (#143, spec *Import*): the room and title the dialog was
 * given, checked by the same rules `readLayoutHead` reads by, and the room spelled as a room that
 * already exists.
 */

const PLAN = {
  viewBox: [5, 5, 40, 20] as const,
  bytes: 412,
  digest: `sha256-${'B'.repeat(43)}=`,
}
const NOW = '2026-12-19T10:00:00.000Z'
const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'

const plan = (room: string, title: string, rooms: readonly string[] = []) =>
  planNewLayout({ uuid: UUID, room, title, now: NOW, ...PLAN }, rooms)

describe('planNewLayout', () => {
  it('plans a head the reader accepts, with no placements yet', () => {
    const planned = plan(' Ground Floor ', ' Ground floor plan ')
    if (!planned.ok) throw new Error(planned.problem)
    expect(planned.head).toEqual({
      _id: `layout:${UUID}`,
      type: 'layout',
      room: 'Ground Floor',
      title: 'Ground floor plan',
      viewBox: [5, 5, 40, 20],
      plan: { bytes: 412, digest: PLAN.digest },
      placements: {},
      roomAt: NOW,
      titleAt: NOW,
      createdAt: NOW,
    })
    expect(readLayoutHead({ ...planned.head, _rev: '1-a', updatedAt: NOW })).toBeDefined()
  })

  it('spells the room as the project already does', () => {
    const planned = plan('ground floor/Hall', 'Hall', ['Ground Floor/Kitchen'])
    expect(planned.ok && planned.head.room).toBe('Ground Floor/Hall')
  })

  it('refuses a room that is not a room path', () => {
    expect(plan('  ', 'Plan')).toEqual({ ok: false, problem: 'room-empty' })
    expect(plan('Ground Floor//Hall', 'Plan')).toEqual({ ok: false, problem: 'room-segment' })
  })

  it('refuses an empty title, and one over 120 characters', () => {
    expect(plan('Attic', '   ')).toEqual({ ok: false, problem: 'title' })
    expect(plan('Attic', 'x'.repeat(121))).toEqual({ ok: false, problem: 'title' })
    expect(plan('Attic', 'é'.repeat(120)).ok).toBe(true)
  })
})
