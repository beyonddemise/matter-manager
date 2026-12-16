import { afterEach, describe, expect, it } from 'vitest'
import { activateLocale } from '../../../src/ui/i18n/localization.js'
import {
  actionText,
  dateText,
  freeGraceText,
  graceText,
  introText,
  keptLocalText,
  lifecycleTagText,
  lifecycleText,
  locationText,
  openRefusalText,
  overLimitText,
  type Reason,
  reasonText,
  swapText,
} from '../../../src/ui/views/projects-text.js'
import { shownDay } from '../support/dates.js'

/**
 * The projects page's sentences, without the page: every reason has one, and each reads in the
 * interface's language.
 */

/** Every reason the model and the API can give. Listed by hand, as an independent reading. */
const REASONS: readonly Reason[] = [
  'signed-out',
  'offline',
  'stale',
  'plan',
  'limit',
  'role',
  'read-only',
  'offline-server',
  'account-pending',
  'unreachable',
  'not-signed-in',
  'not-entitled',
  'plan-no-sync',
  'project-limit-reached',
  'not-a-manager',
  'not-the-owner',
  'refused',
  'failed',
  'not-found',
  'escrow-unavailable',
  'not-downloaded',
  'locked',
]

afterEach(async () => {
  await activateLocale('en')
})

describe('reasons as sentences', () => {
  it.each(REASONS)('says something for %s', (reason) => {
    expect(reasonText(reason)).not.toBe('')
  })

  it('says nothing for an action that does not apply', () => {
    expect(reasonText('not-applicable')).toBe('')
  })

  it('gives the predicted and the reported refusal the same words', () => {
    expect(reasonText('limit')).toBe(reasonText('project-limit-reached'))
    expect(reasonText('plan')).toBe(reasonText('plan-no-sync'))
    expect(reasonText('role')).toBe(reasonText('not-a-manager'))
    expect(reasonText('signed-out')).toBe(reasonText('not-signed-in'))
  })

  it('names the controller’s wording for the common ones', () => {
    expect(reasonText('offline')).toBe('Needs a connection')
    expect(reasonText('signed-out')).toBe('Sign in to sync')
    expect(reasonText('limit')).toBe('Your plan has no room for another project')
    expect(reasonText('stale')).toBe('Waiting for the project list')
  })

  it('says a creation waits for the account, not for the list, while its plan is unknown', () => {
    expect(reasonText('account-pending')).toBe('Waiting for your account')
  })

  it('says a project that cannot be opened offline is not here, not merely delayed', () => {
    expect(openRefusalText('offline')).toBe('Not available offline')
    expect(openRefusalText('stale')).toBe(reasonText('stale'))
  })

  it('names every location', () => {
    expect([locationText('local'), locationText('server'), locationText('synced')]).toEqual([
      'On this device',
      'On the server',
      'Synchronized',
    ])
  })

  it('counts over the limit without a broken plural', () => {
    const said = overLimitText(1, 2)
    expect(said).toContain('Projects your plan allows: 1')
    expect(said).toContain('Projects you own: 2')
  })

  it('introduces the page: what a project is, then the allowance as a count', () => {
    const said = introText(1, false)
    expect(said).toContain('A project holds the rooms and Matter devices of one home or site.')
    expect(said).toContain('Projects your plan includes: 1, kept on this device.')
  })

  it('leaves the device out of an allowance that syncs', () => {
    expect(introText(5, true)).toContain('Projects your plan includes: 5.')
    expect(introText(5, true)).not.toContain('kept on this device')
  })

  it('says both numbers, the account\u2019s marked legacy, when it keeps more than its plan', () => {
    expect(introText(5, true, 3)).toContain(
      'Projects your plan includes: 3. Yours: 5 (legacy plan).',
    )
    expect(introText(2, false, 1)).toContain(
      'Projects your plan includes: 1. Yours: 2 (legacy plan), kept on this device.',
    )
    const unlimited = introText(-1, true, 25)
    expect(unlimited).toContain('Projects your plan includes: 25. Yours: no limit (legacy plan).')
    expect(unlimited).not.toContain('-1')
  })

  it('says a project kept on this device exists here, then why the server did not take it (#326)', () => {
    expect(keptLocalText(reasonText('escrow-unavailable'))).toBe(
      'Created on this device only. The server cannot accept encrypted projects yet. Please try again later.',
    )
  })

  it('says an unlimited allowance in words, not a number', () => {
    const said = introText(-1, true)
    expect(said).toContain('Your plan has no project limit.')
    expect(said).not.toContain('-1')
  })

  it('says only the owner chooses which projects stay writable (403 not-the-owner)', () => {
    expect(reasonText('not-the-owner')).toBe('Only the owner can choose this')
  })

  it('says all of it in German', async () => {
    await activateLocale('de')
    expect(reasonText('offline')).toBe('Benötigt eine Verbindung')
    expect(openRefusalText('offline')).toBe('Offline nicht verfügbar')
    expect(locationText('synced')).toBe('Synchronisiert')
    expect(overLimitText(1, 2)).toContain('Ihr Tarif')
    expect(introText(1, false)).toContain('Ein Projekt')
    expect(introText(-1, true)).toContain('Projektlimit')
    expect(introText(5, true, 3)).toContain('Bestandstarif')
    expect(keptLocalText(reasonText('escrow-unavailable'))).toBe(
      'Nur auf diesem Gerät angelegt. Der Server kann noch keine verschlüsselten Projekte annehmen. Bitte versuchen Sie es später erneut.',
    )
  })
})

describe('the read-only grace in words (#211, #284)', () => {
  // Noon UTC, so the date is the same in every time zone a test browser might run in.
  const GRACE = 1_793_016_000 // 2026-10-26
  const DELETE = 1_797_768_000 // 2026-12-20

  it('dates a deadline in the interface’s language', async () => {
    expect(dateText(GRACE)).toBe(`${shownDay(GRACE)}`)
    await activateLocale('de')
    expect(dateText(GRACE)).toBe(`${shownDay(GRACE, 'de')}`)
  })

  it('tells the owner why a project is read-only, until when, and how to restore it', () => {
    const said = lifecycleText({ state: 'read-only', until: GRACE }, true)
    expect(said).toContain('over your plan’s project limit')
    expect(said).toContain(`${shownDay(GRACE)}`)
    expect(said).toContain('Upgrade')
    expect(said).toContain('Keep this one active')
  })

  it('tells a collaborator whose limit it is, and that the owner restores it', () => {
    const said = lifecycleText({ state: 'read-only', until: GRACE }, false)
    expect(said).toContain('its owner’s plan')
    expect(said).toContain(`${shownDay(GRACE)}`)
    expect(said).toContain('Only the owner')
    expect(said).not.toContain('Keep this one active')
  })

  it('says what it can without a deadline, rather than a broken date', () => {
    const said = lifecycleText({ state: 'read-only' }, true)
    expect(said).toContain('over your plan’s project limit')
    expect(said).not.toMatch(/\d{4}/)
  })

  it('says a project the grace archived is deleted on a date, and that upgrading restores it', () => {
    const said = lifecycleText({ state: 'auto-archived', deleteAfter: DELETE }, true)
    expect(said).toContain('plan’s project limit')
    expect(said).toContain(`${shownDay(DELETE)}`)
    expect(said).toContain('Upgrading brings it back')
    expect(lifecycleText({ state: 'auto-archived', deleteAfter: DELETE }, false)).toContain(
      'Only the owner',
    )
  })

  it('names each state on its tag', () => {
    expect(lifecycleTagText('read-only')).toBe('Read-only')
    expect(lifecycleTagText('auto-archived')).toBe('Archived by plan')
  })

  it('says over the limit which projects are read-only, until when, and both ways out', () => {
    const said = graceText(1, 3, GRACE)
    expect(said).toContain('Projects your plan allows: 1')
    expect(said).toContain('Projects you own: 3')
    expect(said).toContain(`read-only until ${shownDay(GRACE)}`)
    expect(said).toContain('deleted 90 days later')
    expect(said).toContain('Upgrade')
    expect(graceText(1, 3, undefined)).not.toMatch(/until/)
  })

  it('offers only the upgrade where the page has no swap to offer', () => {
    const said = graceText(1, 3, GRACE, false)
    expect(said).toContain('Upgrade')
    expect(said).not.toContain('menu')
    expect(graceText(1, 3, GRACE, true)).toContain('menu')
  })

  it('says how to free a slot when keeping one active was refused for want of one', () => {
    const said = swapText()
    expect(said).toContain('Make read-only')
    expect(said).toContain('Remove from server')
  })

  it('names the two choices in the menu', () => {
    expect(actionText('keepActive')).toBe('Keep this one active')
    expect(actionText('makeReadOnly')).toBe('Make read-only')
  })

  it('says all of it in German, formally', async () => {
    await activateLocale('de')
    const owner = lifecycleText({ state: 'read-only', until: GRACE }, true)
    expect(owner).toContain(`${shownDay(GRACE, 'de')}`)
    expect(owner).toContain('Ihr')
    expect(lifecycleText({ state: 'auto-archived', deleteAfter: DELETE }, true)).toContain(
      `${shownDay(DELETE, 'de')}`,
    )
    expect(graceText(1, 3, GRACE)).toContain(`${shownDay(GRACE, 'de')}`)
    expect(swapText()).toContain('Sie')
    expect(actionText('keepActive')).toBe('Dieses Projekt aktiv halten')
    expect(reasonText('not-the-owner')).toBe('Nur der Eigentümer kann das wählen')
  })
})

describe('the downgrade to Free (#398)', () => {
  const GRACE = 1_793_016_000 // 2026-10-26, noon UTC

  it('counts this device’s projects against the limit, and the server’s apart', () => {
    const said = freeGraceText(1, 0, 3, GRACE)
    expect(said).toContain('Projects your plan includes on this device: 1.')
    expect(said).toContain('Projects on this device: 0.')
    expect(said).toContain('Projects on the server, read-only on your plan: 3.')
    expect(said).toContain(`archived on ${shownDay(GRACE)}, and deleted 90 days later`)
    expect(said).toContain('“Keep on this device”, “Download” or “Export project”')
    expect(said).not.toContain('no new project')
    expect(freeGraceText(1, 2, 3, undefined)).toContain('no new project can be created')
    // An unlimited plan names no limit, and is never over it.
    const unlimited = freeGraceText(-1, 2, 3, undefined)
    expect(unlimited).not.toContain('-1')
    expect(unlimited).toContain('Projects on this device: 2.')
    expect(unlimited).not.toContain('no new project can be created')
  })

  it('says over the limit on Free what this device holds', () => {
    expect(overLimitText(1, 2, false)).toBe(
      'Projects your plan includes on this device: 1. Projects on this device: 2. Everything stays usable, but no new project can be created.',
    )
  })

  it('says it in German, formally', async () => {
    await activateLocale('de')
    const said = freeGraceText(1, 0, 3, GRACE)
    expect(said).toContain(`${shownDay(GRACE, 'de')}`)
    expect(said).toContain('„Auf diesem Gerät behalten“')
    expect(said).toContain('Wechseln Sie')
    expect(reasonText('locked')).toContain('Sie')
  })
})
