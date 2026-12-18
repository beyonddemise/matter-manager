import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/card/card.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activateLocale } from '../../../src/ui/i18n/localization.js'
import {
  type ProjectsApi,
  ProjectUpdateError,
  type TransferOffer,
} from '../../../src/ui/projects.js'
import '../../../src/ui/views/project-offers.js'
import type { ProjectOffers } from '../../../src/ui/views/project-offers.js'

const VILLA: TransferOffer = {
  projectId: 'p1',
  projectName: 'Villa',
  retainAccess: 'read',
  expiresAt: '2027-01-15T10:00:00Z',
}

let offers: TransferOffer[]
let answered: [string, string][]
let answerFails: unknown
/** When set, every answer and read waits for it. */
let gate: Promise<void> | undefined
let reads: number

const api: ProjectsApi = {
  list: async () => [],
  create: async () => {
    throw new Error('not used')
  },
  update: async () => {
    throw new Error('not used')
  },
  listTransfers: async () => {
    reads += 1
    const now = offers
    await gate
    return now
  },
  acceptTransfer: async (projectId) => {
    answered.push(['accept', projectId])
    await gate
    if (answerFails !== undefined) throw answerFails
  },
  declineTransfer: async (projectId) => {
    answered.push(['decline', projectId])
    if (answerFails !== undefined) throw answerFails
  },
}

beforeEach(() => {
  offers = [VILLA, { ...VILLA, projectId: 'p2', projectName: 'Loft', retainAccess: 'none' }]
  answered = []
  answerFails = undefined
  gate = undefined
  reads = 0
})

afterEach(async () => {
  await activateLocale('en')
})

async function mount(active = true): Promise<ProjectOffers> {
  const element = (await fixture(html`
    <project-offers .deps=${{ api, online: () => true }} ?active=${active}></project-offers>
  `)) as ProjectOffers
  if (active) await waitUntil(() => element.querySelector('[data-offers]') !== null)
  return element
}

const text = (element: Element | null): string =>
  element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

async function press(element: ProjectOffers, projectId: string, button: string): Promise<void> {
  ;(element.querySelector(`[data-offer="${projectId}"] ${button}`) as HTMLElement).click()
  await waitUntil(() => answered.length > 0)
  await waitUntil(() => element.answering === undefined)
  await element.updateComplete
}

describe('projects offered to the reader (#419)', () => {
  it('lists each offer with what the current owner keeps and when it lapses', async () => {
    const element = await mount()
    const villa = text(element.querySelector('[data-offer="p1"]'))
    expect(villa).toContain('Villa')
    expect(villa).toContain('Jan 15, 2027')
    expect(villa).toContain('They keep read access.')
    expect(text(element.querySelector('[data-offer="p2"]'))).toContain('They leave the project.')
  })

  it('reads nothing, and shows nothing, while signed out or offline', async () => {
    const element = await mount(false)
    expect(element.querySelector('[data-offers]')).toBeNull()
  })

  it('shows nothing when there are no offers', async () => {
    offers = []
    const element = (await fixture(html`
      <project-offers .deps=${{ api, online: () => true }} active></project-offers>
    `)) as ProjectOffers
    await element.updateComplete
    expect(element.querySelector('[data-offers]')).toBeNull()
  })

  it('accepts an offer, drops it and says so to the page', async () => {
    const element = await mount()
    const heard: string[] = []
    element.addEventListener('offer-accepted', (event) =>
      heard.push((event as CustomEvent<string>).detail),
    )
    await press(element, 'p1', '[data-accept-offer]')

    expect(answered).toEqual([['accept', 'p1']])
    expect(heard).toEqual(['Villa'])
    expect(element.querySelector('[data-offer="p1"]')).toBeNull()
    expect(element.querySelector('[data-offer="p2"]')).not.toBeNull()
  })

  it('declines an offer, and drops it', async () => {
    const element = await mount()
    await press(element, 'p2', '[data-decline-offer]')
    expect(answered).toEqual([['decline', 'p2']])
    expect(element.querySelector('[data-offer="p2"]')).toBeNull()
  })

  it('keeps an offer refused at the project limit, and says it stays open', async () => {
    answerFails = new ProjectUpdateError('project-limit-reached')
    const element = await mount()
    await press(element, 'p1', '[data-accept-offer]')

    expect(text(element.querySelector('[data-offer="p1"] [data-offer-problem]'))).toBe(
      'Your plan has no room for another project. The offer stays open: upgrade, or archive a project, then accept it.',
    )
  })

  it('says a plan without synchronized projects cannot take it', async () => {
    answerFails = new ProjectUpdateError('plan-no-sync')
    const element = await mount()
    await press(element, 'p1', '[data-accept-offer]')
    expect(text(element.querySelector('[data-offer-problem]'))).toContain(
      'Your plan does not include synchronized projects.',
    )
  })

  it('says an offer is no longer open, and drops one declined after it went', async () => {
    answerFails = new ProjectUpdateError('not-found')
    const element = await mount()
    await press(element, 'p1', '[data-accept-offer]')
    expect(text(element.querySelector('[data-offer-problem]'))).toContain(
      'This offer is no longer open.',
    )
    await press(element, 'p2', '[data-decline-offer]')
    expect(element.querySelector('[data-offer="p2"]')).toBeNull()
  })

  it('forgets the offers when it goes inactive, as at sign-out', async () => {
    const element = await mount()
    element.active = false
    await element.updateComplete
    expect(element.querySelector('[data-offers]')).toBeNull()
  })

  it('drops a read answered after it went inactive', async () => {
    let release = () => {}
    gate = new Promise((resolve) => {
      release = resolve
    })
    const element = (await fixture(html`
      <project-offers .deps=${{ api, online: () => true }} active></project-offers>
    `)) as ProjectOffers
    element.active = false
    await element.updateComplete
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await element.updateComplete
    expect(element.querySelector('[data-offers]')).toBeNull()
  })

  it('reads the offers again when the page has heard its list again', async () => {
    const element = await mount()
    expect(reads).toBe(1)
    offers = []
    element.heard = ['a new list']
    await waitUntil(() => element.querySelector('[data-offers]') === null)
    expect(reads).toBe(2)
  })

  it('answers one offer at a time', async () => {
    let release = () => {}
    gate = new Promise((resolve) => {
      release = resolve
    })
    const element = (await fixture(html`
      <project-offers .deps=${{ api, online: () => true }} active></project-offers>
    `)) as ProjectOffers
    release()
    await waitUntil(() => element.querySelector('[data-offers]') !== null)
    gate = new Promise((resolve) => {
      release = resolve
    })
    ;(element.querySelector('[data-offer="p1"] [data-accept-offer]') as HTMLElement).click()
    await element.updateComplete
    const other = element.querySelector('[data-offer="p2"] [data-accept-offer]') as HTMLElement & {
      disabled: boolean
    }
    expect(other.disabled).toBe(true)
    other.click()
    release()
    await waitUntil(() => element.answering === undefined)
    expect(answered).toEqual([['accept', 'p1']])
  })

  it('says to try again after a conflict, and something went wrong after a server failure', async () => {
    answerFails = new ProjectUpdateError('conflict')
    const element = await mount()
    await press(element, 'p1', '[data-accept-offer]')
    expect(text(element.querySelector('[data-offer-problem]'))).toBe(
      'Somebody else changed this at the same time. Please try again in a moment.',
    )
    answered = []
    answerFails = new ProjectUpdateError('failed')
    await press(element, 'p1', '[data-accept-offer]')
    expect(text(element.querySelector('[data-offer-problem]'))).toBe(
      'Something went wrong on the server',
    )
  })

  it('says each answer in a live region, and moves focus to the next offer', async () => {
    const element = await mount()
    await press(element, 'p1', '[data-decline-offer]')
    expect(text(element.querySelector('[role="status"]'))).toBe('You declined “Villa”.')
    expect(document.activeElement).toBe(
      element.querySelector('[data-offer="p2"] [data-accept-offer]'),
    )
  })

  it('moves focus to the page’s heading when the last offer is answered', async () => {
    offers = [VILLA]
    const page = await fixture(html`<section>
      <h1>Projects</h1>
      <project-offers .deps=${{ api, online: () => true }} active></project-offers>
    </section>`)
    const element = page.querySelector('project-offers') as ProjectOffers
    await waitUntil(() => element.querySelector('[data-offers]') !== null)
    await press(element, 'p1', '[data-accept-offer]')
    expect(text(element.querySelector('[role="status"]'))).toBe('“Villa” is now yours.')
    expect(document.activeElement).toBe(page.querySelector('h1'))
  })

  it('says it in German, formally', async () => {
    await activateLocale('de')
    const element = await mount()
    expect(text(element.querySelector('[data-offers] h2'))).toBe('Ihnen angeboten')
  })
})
