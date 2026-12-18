import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/dialog/dialog.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/input/input.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activateLocale } from '../../../src/ui/i18n/localization.js'
import {
  type Member,
  type MemberChange,
  type ProjectsApi,
  ProjectUpdateError,
} from '../../../src/ui/projects.js'
import '../../../src/ui/views/project-share-dialog.js'
import type { ProjectShareDialog } from '../../../src/ui/views/project-share-dialog.js'

/** The owner and `others` more people, `write` each. */
function people(others: number): Member[] {
  return [
    { sub: 'u0', email: 'owner@example.org', displayName: 'Olga Owner', role: 'owner' },
    ...Array.from({ length: others }, (_, i) => ({
      sub: `u${i + 1}`,
      email: `p${i + 1}@example.org`,
      role: 'write' as const,
    })),
  ]
}

let members: Member[]
let invited: MemberChange[]
let inviteFails: unknown
let listFails: unknown
/** When set, every invitation waits for it before answering. */
let inviteGate: Promise<void> | undefined

const api: ProjectsApi = {
  list: async () => [],
  create: async () => {
    throw new Error('not used')
  },
  update: async () => {
    throw new Error('not used')
  },
  listMembers: async () => {
    if (listFails !== undefined) throw listFails
    return members
  },
  setMember: async (_projectId, change) => {
    invited.push(change)
    await inviteGate
    if (inviteFails !== undefined) throw inviteFails
    members = [...members, { sub: `u${members.length}`, email: change.email, role: change.role }]
  },
}

beforeEach(() => {
  members = people(1)
  invited = []
  inviteFails = undefined
  listFails = undefined
  inviteGate = undefined
})

afterEach(async () => {
  await activateLocale('en')
})

/** The dialog, open on project p1, with `limit` people besides the owner allowed. */
async function dialog(limit: number | undefined, canUpgrade = true): Promise<ProjectShareDialog> {
  const element = (await fixture(html`
    <project-share-dialog
      open
      .projectId=${'p1'}
      .projectName=${'Villa'}
      .deps=${{ api, online: () => true }}
      .limit=${limit}
      .canUpgrade=${canUpgrade}
    ></project-share-dialog>
  `)) as ProjectShareDialog
  await waitUntil(() => element.querySelector('[data-members]') !== null || problem(element) !== '')
  return element
}

const text = (element: Element | null): string =>
  element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
const problem = (element: Element): string => text(element.querySelector('[data-share-problem]'))

/** Types an address and picks a role, without sending. */
async function fill(element: ProjectShareDialog, email: string, role = 'write'): Promise<void> {
  const field = element.querySelector('[data-field="invite-email"]') as HTMLElement & {
    value: string
  }
  field.value = email
  field.dispatchEvent(new Event('input'))
  const select = element.querySelector('[data-field="invite-role"]') as HTMLElement & {
    value: string
  }
  select.value = role
  select.dispatchEvent(new Event('change'))
  await element.updateComplete
}

/** Types an address, picks a role and presses Invite, then waits for the answer. */
async function invite(element: ProjectShareDialog, email: string, role = 'write'): Promise<void> {
  await fill(element, email, role)
  ;(element.querySelector('[data-send-invite]') as HTMLElement).click()
  await waitUntil(() => !element.busy, 'the invitation never finished')
  await element.updateComplete
}

describe('sharing a project (#415)', () => {
  it('lists everybody with their access, and counts the people besides the owner', async () => {
    members = people(2)
    const element = await dialog(5)

    expect(text(element.querySelector('[data-member-count]'))).toBe('People: 2 of 5')
    const rows = [...element.querySelectorAll('[data-member]')].map(text)
    expect(rows).toEqual([
      'Olga Owner owner@example.org Owner',
      'p1@example.org Can edit',
      'p2@example.org Can edit',
    ])
  })

  it('invites somebody under the limit, then shows them', async () => {
    const element = await dialog(5)
    await invite(element, ' new@example.org ', 'read')

    expect(invited).toEqual([{ email: 'new@example.org', role: 'read' }])
    expect(text(element.querySelector('[data-share-invited]'))).toBe(
      'new@example.org can now open the project.',
    )
    expect(text(element.querySelector('[data-member-count]'))).toBe('People: 2 of 5')
    expect(element.querySelector('[data-member="new@example.org"]')).not.toBeNull()
  })

  it('locks inviting at the limit, and offers the upgrade', async () => {
    members = people(2)
    const element = await dialog(2)
    const asked: EventTarget[] = []
    element.addEventListener('share-upgrade', (event) => asked.push(event.target as EventTarget))

    expect(text(element.querySelector('[data-member-count]'))).toBe('People: 2 of 2')
    expect(element.querySelector('[data-field="invite-email"]')).toBeNull()
    expect(text(element.querySelector('[data-member-limit]'))).toContain(
      'This project has as many people as your plan allows.',
    )
    const upgrade = element.querySelector('[data-share-upgrade]') as HTMLElement
    upgrade.click()
    expect(asked).toEqual([upgrade])
  })

  it('offers no upgrade on the top plan', async () => {
    members = people(2)
    const element = await dialog(2, false)
    expect(element.querySelector('[data-member-limit]')).not.toBeNull()
    expect(element.querySelector('[data-share-upgrade]')).toBeNull()
  })

  it('says the limit when the server refuses (member-limit-reached)', async () => {
    inviteFails = new ProjectUpdateError('member-limit-reached')
    const element = await dialog(5)
    await invite(element, 'new@example.org')

    expect(problem(element)).toBe('This project has as many people as its owner’s plan allows')
    expect(element.querySelector('[data-share-invited]')).toBeNull()
  })

  it('says when nobody has an account with the address (404)', async () => {
    inviteFails = new ProjectUpdateError('not-found')
    const element = await dialog(5)
    await invite(element, 'nobody@example.org')
    expect(problem(element)).toContain('Nobody has a Matter Manager account with this address.')
  })

  it('shows no count when the plan is unlimited, or the limit is not the reader’s', async () => {
    expect((await dialog(-1)).querySelector('[data-member-count]')).toBeNull()
    expect((await dialog(undefined)).querySelector('[data-member-count]')).toBeNull()
  })

  it('cannot send without a plausible address', async () => {
    const element = await dialog(5)
    const send = element.querySelector('[data-send-invite]') as HTMLElement & { disabled: boolean }
    expect(send.disabled).toBe(true)
  })

  it('says why the members could not be read, and offers nothing to send', async () => {
    listFails = new ProjectUpdateError('not-found')
    const element = await dialog(5)
    expect(problem(element)).toBe('This project is no longer on the server')
    expect(element.querySelector('[data-field="invite-email"]')).toBeNull()
  })

  it('announces a sent invitation', async () => {
    const element = await dialog(5)
    await invite(element, 'new@example.org')
    expect(element.querySelector('[data-share-invited]')?.getAttribute('role')).toBe('status')
  })

  it('sends on Enter', async () => {
    const element = await dialog(5)
    await fill(element, 'new@example.org')
    element
      .querySelector('[data-field="invite-email"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await waitUntil(() => invited.length === 1)
  })

  it('shows the full state the server reports when it refuses for the limit', async () => {
    const element = await dialog(2)
    inviteFails = new ProjectUpdateError('member-limit-reached')
    // Somebody else filled the last place meanwhile: the server's list now says so.
    members = people(2)
    await invite(element, 'new@example.org')
    await waitUntil(() => element.querySelector('[data-member-limit]') !== null)
    expect(text(element.querySelector('[data-member-count]'))).toBe('People: 2 of 2')
  })

  it('says the project has gone when a 404 turns out to be the project', async () => {
    const element = await dialog(5)
    inviteFails = new ProjectUpdateError('not-found')
    listFails = new ProjectUpdateError('not-found')
    await invite(element, 'new@example.org')
    await waitUntil(() => problem(element) === 'This project is no longer on the server')
  })

  it('drops an answer that arrives after the dialog was opened again', async () => {
    let release = () => {}
    inviteGate = new Promise((resolve) => {
      release = resolve
    })
    const element = await dialog(5)
    await fill(element, 'late@example.org')
    ;(element.querySelector('[data-send-invite]') as HTMLElement).click()
    element.open = false
    await element.updateComplete
    element.open = true
    await element.updateComplete
    await waitUntil(() => element.querySelector('[data-members]') !== null)
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await element.updateComplete

    expect(element.querySelector('[data-share-invited]')).toBeNull()
    expect(element.busy).toBe(false)
    const field = element.querySelector('[data-field="invite-email"]') as HTMLElement & {
      value: string
    }
    expect(field.value).toBe('')
  })

  it('never changes an existing member’s access through Invite', async () => {
    const element = await dialog(5)
    await fill(element, 'P1@Example.org', 'manage')
    ;(element.querySelector('[data-send-invite]') as HTMLElement).click()
    await element.updateComplete

    expect(invited).toEqual([])
    expect(problem(element)).toBe('P1@Example.org already has access (Can edit).')
  })

  it('says it in German, formally', async () => {
    await activateLocale('de')
    members = people(2)
    const element = await dialog(2)
    expect(text(element.querySelector('[data-member-count]'))).toBe('Personen: 2 von 2')
    expect(text(element.querySelector('[data-member-limit]'))).toContain('Ihr Tarif')
  })
})
