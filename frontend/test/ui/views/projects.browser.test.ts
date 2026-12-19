import { ARCHIVE_LIMITS } from '../../../src/domain/archive/project-archive.js'
import { ZipError } from '../../../src/domain/archive/zip.js'
import { PlansNotExportableError } from '../../../src/ui/archive/project-export.js'
import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/card/card.js'
import '@awesome.me/webawesome-pro/dist/components/checkbox/checkbox.js'
import '@awesome.me/webawesome-pro/dist/components/dialog/dialog.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown/dropdown.js'
import '@awesome.me/webawesome-pro/dist/components/dropdown-item/dropdown-item.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/input/input.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { type LocalProjectEntry, ProjectLockedError } from '../../../src/data/index.js'
import { CURRENT_PROJECT_KEY } from '../../../src/ui/current-project.js'
import {
  currentProjectDatabaseName,
  PROJECT_DATABASE_NAME,
  projectIsEditable,
  useProjectDatabase,
} from '../../../src/ui/db/project-database.js'
import { activateLocale } from '../../../src/ui/i18n/localization.js'
import {
  CreatedLocallyError,
  ProjectActionError,
  type ProjectActions,
} from '../../../src/ui/project-actions.js'
import { projectActionRunning } from '../../../src/ui/project-busy.js'
import {
  type NewProject,
  type OfferTransferRequest,
  type Project,
  ProjectCreationError,
  type ProjectPatch,
  type ProjectsApi,
  ProjectUpdateError,
  type TransferOffer,
} from '../../../src/ui/projects.js'
import type { ProjectsInput, Row } from '../../../src/ui/projects-model.js'
import type { SyncableProject } from '../../../src/ui/sync/manager.js'
import type { ProjectsView } from '../../../src/ui/views/projects.js'
import '../../../src/ui/views/projects.js'
import { shownDay } from '../support/dates.js'

/**
 * The projects page, through what it renders.
 *
 * Every dependency that reaches beyond the page is a fake that records what it was asked: the
 * API, replication, the local projects and navigation. Opening a project is the exception, and
 * deliberately: it goes through the real `useProjectDatabase` and the real `localStorage`,
 * because "Open made this the current project" is a claim about what the rest of the
 * application will read, and a fake would prove only that the fake was called.
 */

/** A local index entry. */
const entry = (over: Partial<LocalProjectEntry> = {}): LocalProjectEntry => ({
  dbName: 'project_local_a',
  name: 'Alpha',
  createdAt: '2026-10-01T09:00:00.000Z',
  ...over,
})

/** A server project. */
const project = (over: Partial<Project> = {}): Project => ({
  projectId: 'p1',
  dbName: 'project_p1',
  name: 'Beta',
  role: 'owner',
  owner: { ownerType: 'user', ownerId: 'user-1' },
  archived: false,
  ...over,
})

/** The projects the fake API offers the reader (#419); none unless a test says. */
let transferOffers: TransferOffer[]

/** What every fake recorded. */
interface Recorded {
  readonly created: NewProject[]
  readonly updated: [string, ProjectPatch][]
  readonly offered: [string, OfferTransferRequest][]
  readonly synced: (readonly SyncableProject[])[]
  readonly localCreated: { name: string; client?: string }[]
  readonly renamed: [string, string][]
  readonly clients: [string, string | undefined][]
  readonly indexed: Pick<Project, 'projectId' | 'dbName' | 'name'>[]
  /** Whether a project action was held while each server project was indexed. */
  readonly indexedWhileBusy: boolean[]
  readonly navigated: string[]
  /** Every project action the page asked for: which, on which database, and any typed name. */
  readonly acted: [string, string, string?][]
  /** Every synchronized creation the page handed to the actions (#326). */
  readonly syncedCreates: NewProject[]
  refreshed: number
  /** Pushes and patches, in the order they happened, as `push:<id>` and `patch:<id>`. */
  readonly sequence: string[]
  /** The control each "Upgrade to unlock" handed the shell, for focus to return to (#388). */
  readonly upgrades: HTMLElement[]
}

let recorded: Recorded

/** How the fake API answers `create`: with a project, or by throwing. */
let createAnswer: () => Project

/** How every fake project action ends: resolving by default, or as a test says. */
let actionAnswer: () => Promise<void>

/** How the fake synchronized creation ends: resolving by default, or as a test says. */
let createSyncedAnswer: () => Promise<void>

/** What the fake API's `update` throws, if anything; nothing by default. */
let updateFails: unknown

/** What the fake replication's `pushNow` throws, if anything; nothing by default. */
let pushFails: unknown

/** Project actions that record what they were asked and answer with {@link actionAnswer}. */
const actions: ProjectActions = {
  createSynced: async (_input, request: NewProject) => {
    recorded.syncedCreates.push(request)
    await createSyncedAnswer()
  },
  promote: async (_model, row: Row) => {
    recorded.acted.push(['promote', row.dbName])
    await actionAnswer()
  },
  download: async (_model, row: Row) => {
    recorded.acted.push(['download', row.dbName])
    await actionAnswer()
  },
  removeLocalCopy: async (_model, row: Row) => {
    recorded.acted.push(['removeLocal', row.dbName])
    await actionAnswer()
  },
  deleteLocalProject: async (_model, row: Row, typed: string) => {
    recorded.acted.push(['deleteLocal', row.dbName, typed])
    await actionAnswer()
  },
  removeFromServer: async (_model, row: Row) => {
    recorded.acted.push(['removeServer', row.dbName])
    await actionAnswer()
  },
  restore: async (_model, row: Row) => {
    recorded.acted.push(['restore', row.dbName])
    await actionAnswer()
  },
  keep: async (_model, row: Row) => {
    recorded.acted.push(['keep', row.dbName])
    await actionAnswer()
  },
  downloadForExport: async (_model, row: Row) => {
    recorded.acted.push(['downloadForExport', row.dbName])
    await actionAnswer()
  },
}

beforeEach(() => {
  recorded = {
    created: [],
    updated: [],
    offered: [],
    synced: [],
    localCreated: [],
    renamed: [],
    clients: [],
    indexed: [],
    indexedWhileBusy: [],
    navigated: [],
    acted: [],
    syncedCreates: [],
    refreshed: 0,
    sequence: [],
    upgrades: [],
  }
  pushFails = undefined
  transferOffers = []
  actionAnswer = async () => {}
  createSyncedAnswer = async () => {}
  updateFails = undefined
  createAnswer = () => project({ projectId: 'p-new', dbName: 'project_p-new', name: 'Neu' })
  localStorage.removeItem(CURRENT_PROJECT_KEY)
})

afterEach(async () => {
  await activateLocale('en')
  useProjectDatabase(PROJECT_DATABASE_NAME, true)
  localStorage.removeItem(CURRENT_PROJECT_KEY)
})

const api: ProjectsApi = {
  list: async () => [],
  create: async (request) => {
    recorded.created.push(request)
    return createAnswer()
  },
  listTransfers: async () => transferOffers,
  acceptTransfer: async (projectId) => {
    recorded.acted.push(['acceptTransfer', projectId])
  },
  listMembers: async () => [{ sub: 'u0', email: 'me@example.org', role: 'owner' }],
  offerTransfer: async (projectId, offer) => {
    recorded.offered.push([projectId, offer])
    if (updateFails !== undefined) throw updateFails
  },
  update: async (projectId, patch) => {
    recorded.updated.push([projectId, patch])
    recorded.sequence.push(`patch:${projectId}`)
    if (updateFails !== undefined) throw updateFails
    return project({
      projectId,
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(typeof patch.client === 'string' ? { client: patch.client } : {}),
    })
  },
}

/** The page, signed in and online on the free plan unless told otherwise. */
async function page(input: Partial<ProjectsInput> = {}): Promise<ProjectsView> {
  const full: ProjectsInput = {
    local: [],
    server: [],
    plan: 'free',
    session: 'signed-in',
    online: true,
    syncStates: () => undefined,
    ...input,
  }
  const element = (await fixture(html`
    <projects-view
      .input=${full}
      .api=${api}
      .sync=${{
        set: (projects: readonly SyncableProject[]) => recorded.synced.push(projects),
        pushNow: async (projectId: string) => {
          recorded.sequence.push(`push:${projectId}`)
          if (pushFails !== undefined) throw pushFails
        },
        pullNow: async () => {},
        suspend: () => {},
        resume: () => {},
      }}
      .localProjects=${{
        create: async (request: { name: string; client?: string }) => {
          recorded.localCreated.push(request)
          return entry({ dbName: 'project_local_new', name: request.name })
        },
        rename: async (dbName: string, name: string) => {
          recorded.renamed.push([dbName, name])
        },
        setClient: async (dbName: string, client: string | undefined) => {
          recorded.clients.push([dbName, client])
        },
        indexServerProject: async (indexed: Project) => {
          recorded.indexed.push(indexed)
          recorded.indexedWhileBusy.push(projectActionRunning())
        },
      }}
      .navigate=${(hash: string) => recorded.navigated.push(hash)}
      .actions=${actions}
      .exportProject=${async (row: Row, password?: string) => {
        recorded.acted.push(
          password === undefined ? ['export', row.dbName] : ['export', row.dbName, password],
        )
        await actionAnswer()
      }}
      .refresh=${async () => {
        recorded.refreshed += 1
      }}
      .upgrade=${(opener: HTMLElement) => recorded.upgrades.push(opener)}
    ></projects-view>
  `)) as ProjectsView
  await element.updateComplete
  return element
}

/** The element a selector names, failing loudly when there is none. */
function find<T extends Element = HTMLElement>(element: Element, selector: string): T {
  const found = element.querySelector(selector)
  if (found === null) throw new Error(`Nothing matches ${selector}`)
  return found as T
}

/** Sets a field's value, as typing would. */
function type(element: Element, selector: string, value: string): void {
  ;(find(element, selector) as HTMLElement & { value: string }).value = value
}

/** Clicks, then waits for whatever the click started to render. */
async function click(view: ProjectsView, selector: string, within: Element = view): Promise<void> {
  find(within, selector).click()
  await view.updateComplete
}

/** Waits until an asynchronous action has finished and the page has rendered its result. */
async function settled(view: ProjectsView): Promise<void> {
  await waitUntil(() => !view.busy, 'the action never finished')
  await view.updateComplete
}

/** A field's current value. */
const fieldOf = (container: Element, field: string): unknown =>
  (find(container, `[data-field="${field}"]`) as HTMLElement & { value: unknown }).value

const text = (element: Element | null): string => element?.textContent?.replace(/\s+/g, ' ') ?? ''

describe('the free plan', () => {
  it('creates the first project in its empty slot, on this device', async () => {
    const view = await page()

    type(view, '[data-slot-empty] [data-field="name"]', 'Musterstraße 12')
    await click(view, '[data-slot-empty] [data-create]')
    await settled(view)

    expect(recorded.localCreated).toEqual([{ name: 'Musterstraße 12' }])
    expect(recorded.created).toEqual([])
    expect(recorded.refreshed).toBe(1)
  })

  it('does not create a project without a name', async () => {
    const view = await page()

    await click(view, '[data-slot-empty] [data-create]')
    await settled(view)

    expect(recorded.localCreated).toEqual([])
    expect(text(view.querySelector('[data-error]'))).toContain('name')
  })

  it('lists its one project in the slot layout Home uses, and offers to upgrade (#388)', async () => {
    const view = await page({ local: [entry()] })

    expect(view.querySelector('.app-project-slots [data-row="project_local_a"]')).not.toBeNull()
    expect(text(find(view, '[data-row="project_local_a"] [data-open]')).trim()).toBe('Open')
    expect(view.querySelector('[data-slot-empty]')).toBeNull()
    expect(text(find(view, '[data-upgrade-hint]')).trim()).toBe(
      'Upgrade to keep your projects in sync across devices.',
    )
  })

  it('keeps an empty slot beside the project while a larger free limit has room (ADR 0020)', async () => {
    const view = await page({ local: [entry()], reportedLimit: 2 })

    expect(view.querySelectorAll('[data-slot-empty]')).toHaveLength(1)
  })

  it.each([
    [3, 2],
    [5, 4],
  ])(
    'with Home at %i, shows %i slots locked behind "Upgrade to unlock" (#388)',
    async (home, locked) => {
      const view = await page({ local: [entry()], planLimits: { free: 1, home, pro: -1 } })

      const slots = [...view.querySelectorAll('.app-project-slots > li')]
      expect(
        slots.map((slot) => (slot.hasAttribute('data-slot-locked') ? 'locked' : 'row')),
      ).toEqual(['row', ...Array(locked).fill('locked')])
      expect(text(find(view, '[data-slot-locked]')).trim()).toBe('Upgrade to unlock')
    },
  )

  it('shows no locked slot and no upgrade hint to a complimentary plan, which is not bought (#432)', async () => {
    const view = await page({
      local: [entry()],
      planLimits: { free: 1, home: 3, pro: -1 },
      complimentary: true,
    })

    expect(view.querySelector('[data-slot-locked]')).toBeNull()
    expect(view.querySelector('[data-upgrade-hint]')).toBeNull()
  })

  it('shows no locked slot when the matrix is unknown: nothing is guessed', async () => {
    const view = await page({ local: [entry()] })

    expect(view.querySelector('[data-slot-locked]')).toBeNull()
  })

  it('makes a locked slot a focusable action that opens the upgrade path by keyboard', async () => {
    const view = await page({ local: [entry()], planLimits: { home: 3 } })
    const unlock = find(view, '[data-slot-locked] [data-unlock]') as HTMLElement & {
      disabled: boolean
      updateComplete: Promise<unknown>
    }
    await unlock.updateComplete

    // Not disabled: a disabled control cannot take focus, and the offer would go unheard.
    expect(unlock.disabled).toBe(false)
    unlock.focus()
    expect(document.activeElement).toBe(unlock)
    await userEvent.keyboard('{Enter}')

    expect(recorded.upgrades).toEqual([unlock])
  })

  it('signed out, says to sign in and disables its empty slot', async () => {
    const view = await page({ session: 'signed-out', server: undefined })

    expect(text(find(view, '[data-hint="signed-out"]'))).toContain('Sign in to sync')
    const create = find(view, '[data-slot-empty] [data-create]') as HTMLElement & {
      disabled: boolean
    }
    expect(create.disabled).toBe(true)
  })

  it('renames a local project through the pen', async () => {
    const view = await page({ local: [entry()] })

    await click(view, '[data-rename]')
    type(view, '[data-rename-form] [data-field="name"]', 'Gamma')
    await click(view, '[data-rename-form] [data-save]')
    await settled(view)

    expect(recorded.renamed).toEqual([['project_local_a', 'Gamma']])
    expect(recorded.updated).toEqual([])
  })
})

describe('opening a project', () => {
  it('makes it the current project and goes to its devices', async () => {
    const view = await page({ local: [entry()] })

    await click(view, '[data-open]')

    expect(localStorage.getItem(CURRENT_PROJECT_KEY)).toBe('project_local_a')
    expect(currentProjectDatabaseName()).toBe('project_local_a')
    expect(projectIsEditable()).toBe(true)
    expect(recorded.navigated).toEqual(['#/devices'])
  })

  it('remembers a synchronized project by its id', async () => {
    const view = await page({
      plan: 'home',
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project()],
    })

    await click(view, '[data-row="project_p1"] [data-open]')

    expect(localStorage.getItem(CURRENT_PROJECT_KEY)).toBe('p1')
    expect(currentProjectDatabaseName()).toBe('project_p1')
  })

  it('opens a lapsed owner’s server project read-only', async () => {
    // Downgraded to free: the validator would refuse their writes, so edits made here could
    // never leave this device.
    const view = await page({
      plan: 'free',
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project()],
    })

    await click(view, '[data-open]')

    expect(currentProjectDatabaseName()).toBe('project_p1')
    expect(projectIsEditable()).toBe(false)
  })
})

describe('the Home plan', () => {
  const home = (input: Partial<ProjectsInput> = {}) =>
    page({ plan: 'home', reportedLimit: 3, ...input })

  it('shows exactly as many rows as the limit, filled ones first', async () => {
    const view = await home({ local: [entry()] })

    expect(view.querySelectorAll('[data-row]')).toHaveLength(1)
    expect(view.querySelectorAll('[data-slot-empty]')).toHaveLength(2)
  })

  it('shows where each project lives and how its sync is doing', async () => {
    const view = await home({
      local: [entry(), entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project()],
      syncStates: (id) => (id === 'p1' ? 'idle' : undefined),
    })

    expect(text(find(view, '[data-row="project_local_a"] [data-location]'))).toContain(
      'On this device',
    )
    expect(text(find(view, '[data-row="project_p1"] [data-location]'))).toContain('Synchronized')
    // The status bar's words: one vocabulary for sync, wherever it is shown.
    expect(text(find(view, '[data-row="project_p1"] [data-sync]')).trim()).toBe('Synced')
    expect(view.querySelector('[data-row="project_local_a"] [data-sync]')).toBeNull()
  })

  it('shows a waiting sync as pending, never as an error', async () => {
    const view = await home({
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project()],
      syncStates: () => 'offline',
    })

    const tag = find(view, '[data-row="project_p1"] [data-sync]')
    expect(text(tag).trim()).toBe('Sync pending')
    expect(tag.getAttribute('variant')).toBe('warning')
  })

  it('creates a synchronized project through the actions: born here, then promoted (#326)', async () => {
    const view = await home({
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project()],
    })

    const slot = find(view, '[data-slot-empty]')
    type(slot, '[data-field="name"]', 'Neu')
    await click(view, '[data-create]', slot)
    await settled(view)

    expect(recorded.syncedCreates).toEqual([{ name: 'Neu' }])
    // No direct `POST /projects`: the only way to the server is the promotion, which carries
    // the escrow wrap.
    expect(recorded.created).toEqual([])
    expect(recorded.localCreated).toEqual([])
    // The actions re-read the page themselves; the page does not ask twice.
    expect(recorded.refreshed).toBe(0)
    // The slot is reused for the next render; it must not still hold the name just created.
    expect(fieldOf(find(view, '[data-slot-empty]'), 'name')).toBe('')
  })

  it('says a project kept on this device was created, and why it is not on the server (#326)', async () => {
    createSyncedAnswer = async () => {
      throw new CreatedLocallyError(
        entry({ dbName: 'project_local_new', name: 'Neu' }),
        new ProjectCreationError('escrow-unavailable'),
      )
    }
    const view = await home()

    const slot = find(view, '[data-slot-empty]')
    type(slot, '[data-field="name"]', 'Neu')
    await click(view, '[data-create]', slot)
    await settled(view)

    const said = text(find(view, '[data-error]'))
    expect(said).toContain('Created on this device only.')
    expect(said).toContain('The server cannot accept encrypted projects yet.')
    // It exists, so the form does not offer to create it a second time.
    expect(fieldOf(find(view, '[data-slot-empty]'), 'name')).toBe('')
  })

  it('says a promotion cut short in its own words, without claiming the project is only here', async () => {
    createSyncedAnswer = async () => {
      throw new CreatedLocallyError(entry(), new ProjectActionError('unpushed'))
    }
    const view = await home()

    const slot = find(view, '[data-slot-empty]')
    type(slot, '[data-field="name"]', 'Neu')
    await click(view, '[data-create]', slot)
    await settled(view)

    const said = text(find(view, '[data-error]'))
    expect(said).toContain('Not everything could be uploaded')
    expect(said).not.toContain('Created on this device only.')
  })

  it('says a refused sync plainly; an archived copy is only on this device now', async () => {
    const view = await home({
      local: [
        entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' }),
        entry({ dbName: 'project_p2', name: 'Gamma', projectId: 'p2' }),
      ],
      server: [project(), project({ projectId: 'p2', dbName: 'project_p2', archived: true })],
      syncStates: () => 'denied',
    })

    const denied = find(view, '[data-row="project_p1"] [data-sync]')
    expect(text(denied).trim()).toBe('No permission to sync')
    expect(denied.getAttribute('variant')).toBe('danger')
    // The server took the archived project away: what is left is this device's copy, with no
    // sync to report on.
    expect(view.querySelector('[data-row="project_p2"] [data-sync]')).toBeNull()
    expect(text(find(view, '[data-row="project_p2"] [data-location]'))).toContain('On this device')
  })

  it('creates on this device when offline', async () => {
    const view = await home({ online: false, server: [], serverStale: true })

    const slot = find(view, '[data-slot-empty]')
    type(slot, '[data-field="name"]', 'Neu')
    await click(view, '[data-create]', slot)
    await settled(view)

    expect(recorded.localCreated).toEqual([{ name: 'Neu' }])
    expect(recorded.created).toEqual([])
  })

  it('says why nothing was created when it is refused before the local creation', async () => {
    createSyncedAnswer = async () => {
      throw new ProjectCreationError('offline')
    }
    const view = await home()

    const slot = find(view, '[data-slot-empty]')
    type(slot, '[data-field="name"]', 'Neu')
    await click(view, '[data-create]', slot)
    await settled(view)

    expect(text(find(view, '[data-error]'))).toContain('Needs a connection')
    expect(recorded.refreshed).toBe(0)
    // Nothing was created, so what was typed is kept for the next attempt.
    expect(fieldOf(find(view, '[data-slot-empty]'), 'name')).toBe('Neu')
  })

  it('renames a server project on the server, and updates its listing here', async () => {
    const view = await home({
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project()],
    })

    await click(view, '[data-row="project_p1"] [data-rename]')
    type(view, '[data-rename-form] [data-field="name"]', 'Gamma')
    await click(view, '[data-rename-form] [data-save]')
    await settled(view)

    expect(recorded.updated).toEqual([['p1', { name: 'Gamma' }]])
    expect(recorded.indexed).toEqual([expect.objectContaining({ projectId: 'p1', name: 'Gamma' })])
    expect(recorded.renamed).toEqual([])
    expect(recorded.refreshed).toBe(1)
  })

  it('does not save a rename the model refuses since the form opened', async () => {
    const view = await home({
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project()],
    })

    await click(view, '[data-row="project_p1"] [data-rename]')
    // The owner hands the project on while the form is open: the reader may now only write.
    view.input = {
      ...view.input,
      server: [project({ role: 'write', owner: { ownerType: 'user', ownerId: 'them' } })],
    }
    await view.updateComplete
    type(view, '[data-rename-form] [data-field="name"]', 'Gamma')
    await click(view, '[data-rename-form] [data-save]')
    await settled(view)

    expect(recorded.updated).toEqual([])
  })

  it('says over the limit why nothing can be created, and keeps everything listed', async () => {
    const view = await home({
      reportedLimit: 1,
      local: [entry(), entry({ dbName: 'project_local_b', name: 'Bravo' })],
    })

    // Two counts, never "allows 1 projects".
    expect(text(find(view, '[data-over-limit]'))).toContain('Projects your plan allows: 1')
    expect(view.querySelectorAll('[data-row]')).toHaveLength(2)
    expect(view.querySelectorAll('[data-slot-empty]')).toHaveLength(0)
  })
})

describe('the pro plan', () => {
  const pro = (input: Partial<ProjectsInput> = {}) => page({ plan: 'pro', ...input })
  const names = (view: ProjectsView): string[] =>
    [...view.querySelectorAll('[data-row] [data-name]')].map((cell) => text(cell).trim())

  it('lists projects in a table with name, client, location, sync and actions', async () => {
    const view = await pro({ local: [entry({ client: 'Acme' })] })

    const headers = [...view.querySelectorAll('table th')].map((th) => text(th).trim())
    expect(headers).toEqual(['Name', 'Client', 'Location', 'Sync', 'Actions'])
    expect(text(find(view, '[data-row="project_local_a"] [data-client]'))).toContain('Acme')
  })

  it('sorts by name and by client, both ways', async () => {
    const view = await pro({
      local: [
        entry({ dbName: 'project_local_a', name: 'Alpha', client: 'Zeta' }),
        entry({ dbName: 'project_local_b', name: 'Bravo', client: 'Acme' }),
      ],
    })
    expect(names(view)).toEqual(['Alpha', 'Bravo'])

    await click(view, '[data-sort="name"]')
    expect(names(view)).toEqual(['Bravo', 'Alpha'])

    await click(view, '[data-sort="client"]')
    expect(names(view)).toEqual(['Bravo', 'Alpha'])
    expect(find(view, 'th[aria-sort="ascending"]').textContent).toContain('Client')
  })

  it('adds a project with a client through a dialog', async () => {
    const view = await pro()

    await click(view, '[data-add-project]')
    const dialog = find(view, '[data-add-dialog]')
    expect(dialog.hasAttribute('open')).toBe(true)
    type(dialog, '[data-field="name"]', 'Neu')
    type(dialog, '[data-field="client"]', 'Acme')
    await click(view, '[data-create]', dialog)
    await settled(view)

    expect(recorded.syncedCreates).toEqual([{ name: 'Neu', client: 'Acme' }])
    expect(view.querySelector('[data-add-dialog][open]')).toBeNull()

    // Opened again, it must not offer to create the same project a second time.
    await click(view, '[data-add-project]')
    expect(fieldOf(dialog, 'name')).toBe('')
    expect(fieldOf(dialog, 'client')).toBe('')
  })

  it('closes the dialog on a project kept on this device, and says so on the page (#326)', async () => {
    createSyncedAnswer = async () => {
      throw new CreatedLocallyError(entry(), new ProjectCreationError('escrow-unavailable'))
    }
    const view = await pro()

    await click(view, '[data-add-project]')
    const dialog = find(view, '[data-add-dialog]')
    type(dialog, '[data-field="name"]', 'Neu')
    await click(view, '[data-create]', dialog)
    await settled(view)

    expect(view.querySelector('[data-add-dialog][open]')).toBeNull()
    expect(text(find(view, '[data-error]'))).toContain('Created on this device only.')
  })

  it('edits name and client of a local project with the pen', async () => {
    const view = await pro({ local: [entry({ client: 'Acme' })] })

    await click(view, '[data-rename]')
    type(view, '[data-rename-form] [data-field="client"]', 'Beta GmbH')
    await click(view, '[data-rename-form] [data-save]')
    await settled(view)

    expect(recorded.clients).toEqual([['project_local_a', 'Beta GmbH']])
    // The name did not change, so it is not written.
    expect(recorded.renamed).toEqual([])
  })

  it('clears a server project’s client with null', async () => {
    const view = await pro({
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project({ client: 'Acme' })],
    })

    await click(view, '[data-rename]')
    type(view, '[data-rename-form] [data-field="client"]', '')
    await click(view, '[data-rename-form] [data-save]')
    await settled(view)

    expect(recorded.updated).toEqual([['p1', { client: null }]])
  })
})

describe('every plan', () => {
  it('limits names and clients to the contract’s 200 characters', async () => {
    const fields = (view: Element) => [
      ...view.querySelectorAll('[data-field="name"], [data-field="client"]'),
    ]
    const free = await page()
    const home = await page({ plan: 'home', reportedLimit: 3 })
    const pro = await page({ plan: 'pro', reportedLimit: -1, local: [entry()] })
    await click(pro, '[data-rename]', find(pro, '[data-row="project_local_a"]'))

    const all = [...fields(free), ...fields(home), ...fields(pro)]
    expect(all.length).toBeGreaterThanOrEqual(6)
    for (const field of all) expect(field.getAttribute('maxlength')).toBe('200')
  })

  it('gives an unlimited Home limit one empty row, not none (ADR 0020)', async () => {
    const view = await page({ plan: 'home', reportedLimit: -1, local: [entry()] })

    expect(view.querySelectorAll('[data-slot-empty]')).toHaveLength(1)
  })

  it('lists projects shared with the reader separately', async () => {
    const view = await page({
      plan: 'home',
      reportedLimit: 5,
      server: [project({ projectId: 'p2', dbName: 'project_p2', name: 'Theirs', role: 'write' })],
    })

    expect(text(find(view, '[data-shared]'))).toContain('Shared with me')
    expect(view.querySelector('[data-shared] [data-row="project_p2"]')).not.toBeNull()
    expect(view.querySelectorAll('[data-slot-empty]')).toHaveLength(5)
  })

  it('leaves out the pen, and says nothing, where the role never allows renaming', async () => {
    const view = await page({
      plan: 'home',
      local: [entry({ dbName: 'project_p2', name: 'Theirs', projectId: 'p2' })],
      server: [project({ projectId: 'p2', dbName: 'project_p2', name: 'Theirs', role: 'write' })],
    })

    const row = find(view, '[data-row="project_p2"]')
    expect(row.querySelector('[data-rename]')).toBeNull()
    expect(row.querySelector('[data-note]')).toBeNull()
    expect(text(row)).not.toContain('Only the owner or a manager can change this')
  })

  it('states the table roles, which survive the phone layout', async () => {
    const view = await page({
      plan: 'pro',
      local: [entry()],
      server: [project({ projectId: 'p2', dbName: 'project_p2', name: 'Remote' })],
    })

    const table = find(view, 'table')
    expect(table.getAttribute('role')).toBe('table')
    expect([...table.querySelectorAll('thead, tbody')].map((g) => g.getAttribute('role'))).toEqual([
      'rowgroup',
      'rowgroup',
    ])
    for (const row of table.querySelectorAll('tr')) expect(row.getAttribute('role')).toBe('row')
    for (const head of table.querySelectorAll('th')) {
      expect(head.getAttribute('role')).toBe('columnheader')
    }
    const cells = [...find(view, 'tr[data-row="project_local_a"]').children]
    expect(cells.map((cell) => cell.getAttribute('role'))).toEqual(Array(5).fill('cell'))
    expect(cells.map((cell) => cell.className.match(/app-cell-\w+/)?.[0])).toEqual([
      'app-cell-name',
      'app-cell-client',
      'app-cell-location',
      'app-cell-sync',
      'app-cell-actions',
    ])
  })

  it('says nothing about signing in while the session is still being checked', async () => {
    const view = await page({ session: 'checking', server: undefined })

    expect(view.querySelector('[data-hint="signed-out"]')).toBeNull()
  })

  it('signed out, says to sign in and disables creation', async () => {
    const view = await page({ plan: 'home', session: 'signed-out', server: undefined })

    expect(text(find(view, '[data-hint="signed-out"]'))).toContain('Sign in to sync')
    const create = find(view, '[data-slot-empty] [data-create]') as HTMLElement & {
      disabled: boolean
    }
    expect(create.disabled).toBe(true)
  })

  it('offline, says what needs a connection and what cannot be opened', async () => {
    const view = await page({
      plan: 'home',
      online: false,
      serverStale: true,
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project(), project({ projectId: 'p3', dbName: 'project_p3', name: 'Remote' })],
    })

    const remote = find(view, '[data-row="project_p3"]')
    expect(remote.querySelector('[data-open]')).toBeNull()
    expect(text(remote)).toContain('Not available offline')
    // Renaming comes back with the connection: the pen stays, disabled, with its reason on it
    // rather than as a sentence on the row.
    const pen = find(view, '[data-row="project_p1"] [data-rename]')
    expect(pen.hasAttribute('disabled')).toBe(true)
    expect(pen.getAttribute('title')).toBe('Needs a connection')
    expect(view.querySelector('[data-row="project_p1"] [data-note]')).toBeNull()
  })

  it('speaks German', async () => {
    await activateLocale('de')
    const view = await page({ local: [entry()], planLimits: { home: 3 } })

    const said = text(find(view, '[data-upgrade-hint]'))
    expect(said).toContain('Geräte')
    expect(said).not.toContain('Upgrade to keep')
    expect(text(find(view, '[data-slot-locked]')).trim()).toBe('Zum Freischalten upgraden')
  })
})

describe('what a project is, and what the plan allows', () => {
  it('explains the project and the free allowance, kept on this device', async () => {
    const view = await page()

    const said = text(find(view, '[data-projects-intro]'))
    expect(said).toContain('A project holds the rooms and Matter devices of one home or site.')
    expect(said).toContain('Projects your plan includes: 1, kept on this device.')
  })

  it('states the allowance from the limit in force', async () => {
    const view = await page({ plan: 'home', reportedLimit: 3 })

    expect(text(find(view, '[data-projects-intro]'))).toContain('Projects your plan includes: 3.')
  })

  it('states an unlimited allowance in words, not a number', async () => {
    const view = await page({ plan: 'pro', reportedLimit: -1 })

    expect(text(find(view, '[data-projects-intro]'))).toContain('Your plan has no project limit.')
  })

  it('states a legacy allowance beside what the plan includes today (ADR 0020)', async () => {
    const view = await page({ plan: 'home', reportedLimit: 5, reportedPlanLimit: 3 })

    expect(text(find(view, '[data-projects-intro]'))).toContain(
      'Projects your plan includes: 3. Yours: 5 (legacy plan).',
    )
  })

  it('assumes one project, not the plan, until the server reports a limit', async () => {
    const view = await page({ plan: 'pro' })

    expect(text(find(view, '[data-projects-intro]'))).toContain('Projects your plan includes: 1.')
  })

  it('speaks German', async () => {
    await activateLocale('de')
    const view = await page()

    const said = text(find(view, '[data-projects-intro]'))
    expect(said).toContain('Ein Projekt')
    expect(said).not.toContain('A project')
  })
})

describe('the actions menu', () => {
  const home = (input: Partial<ProjectsInput> = {}) =>
    page({ plan: 'home', reportedLimit: 3, ...input })
  const synced = entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })

  /** The menu item for one action on one row. */
  const item = (view: ProjectsView, key: string, action: string) =>
    find<HTMLElement & { disabled: boolean }>(view, `[data-row="${key}"] [data-action="${action}"]`)

  /** Chooses an action from a row's menu, as clicking its item does. */
  async function choose(view: ProjectsView, key: string, action: string): Promise<void> {
    item(view, key, action).click()
    await view.updateComplete
  }

  /** The open confirmation dialog. */
  const dialog = (view: ProjectsView) => find(view, '[data-confirm-dialog][open]')

  it('offers only what applies to each row, and says why a refused one is refused', async () => {
    const view = await home({ local: [entry(), synced], server: [project()], online: true })

    expect(
      view.querySelector('[data-row="project_local_a"] [data-action="promote"]'),
    ).not.toBeNull()
    expect(
      view.querySelector('[data-row="project_local_a"] [data-action="deleteLocal"]'),
    ).not.toBeNull()
    expect(
      view.querySelector('[data-row="project_local_a"] [data-action="removeLocal"]'),
    ).toBeNull()
    expect(view.querySelector('[data-row="project_p1"] [data-action="removeLocal"]')).not.toBeNull()
    expect(
      view.querySelector('[data-row="project_p1"] [data-action="removeServer"]'),
    ).not.toBeNull()
    expect(view.querySelector('[data-row="project_p1"] [data-action="promote"]')).toBeNull()

    const offline = await home({
      local: [entry()],
      server: [project({ projectId: 'p3', dbName: 'project_p3', name: 'Remote' })],
      online: false,
      serverStale: true,
    })
    expect(item(offline, 'project_local_a', 'promote').disabled).toBe(true)
    expect(text(item(offline, 'project_local_a', 'promote'))).toContain('Needs a connection')
    expect(item(offline, 'project_p3', 'download').disabled).toBe(true)
  })

  it('separates the removals from the safe actions with a divider', async () => {
    const view = await home({ local: [entry(), synced], server: [project()], online: true })

    /** A row's menu, in order, with `divider` where one sits. */
    const menu = (key: string) =>
      [...find(view, `[data-row="${key}"] [data-actions]`).children]
        .map((child) =>
          child.localName === 'wa-divider' ? 'divider' : child.getAttribute('data-action'),
        )
        .filter((c) => c !== null)

    // The safe actions, then the removals: one divider, right before the first removal.
    expect(menu('project_local_a')).toEqual(['promote', 'export', 'divider', 'deleteLocal'])
    // Hand over is shown locked below Pro (#399), among the safe actions.
    expect(menu('project_p1')).toEqual([
      'export',
      'share',
      'transfer',
      'divider',
      'removeLocal',
      'removeServer',
    ])
  })

  it('starts a removal confirmation on Cancel, and a delete on the name field', async () => {
    const view = await home({ local: [entry(), synced], server: [project()] })

    await choose(view, 'project_p1', 'removeLocal')
    expect(find(view, '[data-cancel-confirm]').hasAttribute('autofocus')).toBe(true)
    await click(view, '[data-cancel-confirm]', dialog(view))
    await view.updateComplete

    await choose(view, 'project_local_a', 'deleteLocal')
    expect(find(view, '[data-cancel-confirm]').hasAttribute('autofocus')).toBe(false)
    expect(find(view, '[data-field="confirm-name"]').hasAttribute('autofocus')).toBe(true)
  })

  it('promotes and downloads straight from the menu', async () => {
    const view = await home({
      local: [entry()],
      server: [project({ projectId: 'p3', dbName: 'project_p3', name: 'Remote' })],
    })

    await choose(view, 'project_local_a', 'promote')
    await settled(view)
    await choose(view, 'project_p3', 'download')
    await settled(view)

    expect(recorded.acted).toEqual([
      ['promote', 'project_local_a'],
      ['download', 'project_p3'],
    ])
  })

  it('confirms removing a local copy, saying the server keeps it', async () => {
    const view = await home({ local: [synced], server: [project()] })

    await choose(view, 'project_p1', 'removeLocal')
    expect(text(dialog(view))).toContain(
      'The server keeps it. Changes not yet uploaded are uploaded first.',
    )
    expect(recorded.acted).toEqual([])
    await click(view, '[data-confirm]', dialog(view))
    await settled(view)

    expect(recorded.acted).toEqual([['removeLocal', 'project_p1']])
    expect(view.querySelector('[data-confirm-dialog][open]')).toBeNull()
  })

  it('offers Export on every row with a copy here, warning that it holds the setup codes', async () => {
    const view = await home({
      local: [entry(), synced],
      server: [project(), project({ projectId: 'p3', dbName: 'project_p3', name: 'Remote' })],
    })

    for (const key of ['project_local_a', 'project_p1']) {
      expect(text(item(view, key, 'export'))).toContain('Export project')
      expect(item(view, key, 'export').disabled).toBe(false)
      expect(
        text(find(view, `[data-row="${key}"] [data-action="export"] [data-export-warning]`)),
      ).toContain('Contains the setup codes. Keep it safe.')
    }
    // Only on the server: offered too, since it is downloaded first (#398).
    expect(item(view, 'project_p3', 'export').disabled).toBe(false)
  })

  it('downloads a project only on the server before exporting it (#398)', async () => {
    const view = await home({
      server: [project({ projectId: 'p3', dbName: 'project_p3', name: 'Remote' })],
    })

    await exportVia(view, 'project_p3')
    await settled(view)

    expect(recorded.acted).toEqual([
      ['downloadForExport', 'project_p3'],
      ['export', 'project_p3'],
    ])
  })

  it('does not export what could not be downloaded, and says why (#398)', async () => {
    const view = await home({
      server: [project({ projectId: 'p3', dbName: 'project_p3', name: 'Remote' })],
    })
    actionAnswer = async () => {
      throw new ProjectActionError('not-downloaded')
    }

    await exportVia(view, 'project_p3')
    await settled(view)

    expect(recorded.acted).toEqual([['downloadForExport', 'project_p3']])
    expect(text(find(view, '[data-error]'))).toContain('could not be downloaded completely')
  })

  it('offers Export offline and signed out too, since it reads only this device', async () => {
    const view = await home({
      local: [synced],
      server: [project()],
      online: false,
      serverStale: true,
      session: 'signed-out',
    })

    expect(item(view, 'project_p1', 'export').disabled).toBe(false)
  })

  /**
   * Chooses Export on a row and answers its dialog: plainly, or with `password` typed twice.
   * Resolves once the dialog has handed over; the export may still be running.
   */
  async function exportVia(view: ProjectsView, key: string, password?: string): Promise<void> {
    await choose(view, key, 'export')
    const exportDialog = find(view, 'project-export-dialog') as HTMLElement & {
      updateComplete: Promise<boolean>
    }
    if (password !== undefined) {
      const box = find<HTMLElement & { checked: boolean }>(exportDialog, '[data-field="protect"]')
      box.checked = true
      box.dispatchEvent(new Event('change', { bubbles: true }))
      await exportDialog.updateComplete
      for (const field of ['password', 'confirm-password']) {
        type(exportDialog, `[data-field="${field}"]`, password)
        find(exportDialog, `[data-field="${field}"]`).dispatchEvent(
          new Event('input', { bubbles: true }),
        )
      }
      await exportDialog.updateComplete
    }
    find(exportDialog, '[data-confirm-export]').click()
    await view.updateComplete
  }

  it('asks how to export the row it was chosen on, then exports it plain', async () => {
    const view = await home({ local: [entry(), synced], server: [project()] })

    await choose(view, 'project_p1', 'export')
    expect(view.querySelector('[data-confirm-dialog][open]')).toBeNull()
    expect(view.querySelector('[data-export-dialog][open]')).not.toBeNull()
    expect(text(find(view, '[data-export-dialog]'))).toContain('“Beta”')
    expect(recorded.acted).toEqual([])

    find(view, '[data-confirm-export]').click()
    await settled(view)

    expect(recorded.acted).toEqual([['export', 'project_p1']])
    expect(view.querySelector('[data-export-dialog][open]')).toBeNull()
    expect(view.querySelector('[data-error]')).toBeNull()
  })

  it('hands the password to the export when one is chosen (#307)', async () => {
    const view = await home({ local: [entry()] })

    await exportVia(view, 'project_local_a', 'a long enough password')
    await settled(view)

    expect(recorded.acted).toEqual([['export', 'project_local_a', 'a long enough password']])
    expect(view.exporting).toBeUndefined()
  })

  it('exports nothing when the dialog is cancelled', async () => {
    const view = await home({ local: [entry()] })

    await choose(view, 'project_local_a', 'export')
    find(view, '[data-cancel-export]').click()
    await view.updateComplete

    expect(view.exporting).toBeUndefined()
    expect(view.busy).toBe(false)
    expect(recorded.acted).toEqual([])
  })

  it('holds the page busy while exporting', async () => {
    let finish: () => void = () => {}
    actionAnswer = () =>
      new Promise<void>((resolve) => {
        finish = resolve
      })
    const view = await home({ local: [entry()] })

    await exportVia(view, 'project_local_a')
    expect(view.busy).toBe(true)
    finish()
    await settled(view)
  })

  it('says so when the export fails', async () => {
    actionAnswer = async () => {
      throw new Error('storage refused the read')
    }
    const view = await home({ local: [entry()] })

    await exportVia(view, 'project_local_a')
    await settled(view)

    expect(text(find(view, '[data-error]'))).toContain('That did not work. Please try again.')
  })

  it('says the project is too large, rather than offering a file the import would refuse', async () => {
    actionAnswer = async () => {
      throw new ZipError('tooLarge', 'x')
    }
    const view = await home({ local: [entry()] })

    await exportVia(view, 'project_local_a')
    await settled(view)

    expect(text(find(view, '[data-error]'))).toContain(
      'This project is too large to export as one file. Nothing was downloaded.',
    )
  })

  it.each([
    [
      'notDownloaded',
      'Some plans of this project are not on this device. Connect to the internet, then export again. Nothing was downloaded.',
    ],
    [
      'unusable',
      'A plan of this project cannot be shown, so it cannot be exported. Delete it on the Rooms page, then export again. Nothing was downloaded.',
    ],
  ] as const)('says why a plan stops the export: %s (#463)', async (reason, expected) => {
    actionAnswer = async () => {
      throw new PlansNotExportableError(reason)
    }
    const view = await home({ local: [entry()] })

    await exportVia(view, 'project_local_a')
    await settled(view)

    expect(text(find(view, '[data-error]'))).toContain(expected)
  })

  it('says the plans make the archive too large, naming the limit the import reads (#463)', async () => {
    actionAnswer = async () => {
      throw new PlansNotExportableError('tooLarge', ARCHIVE_LIMITS.maxBytes)
    }
    const view = await home({ local: [entry()] })

    await exportVia(view, 'project_local_a')
    await settled(view)

    expect(text(find(view, '[data-error]'))).toContain(
      `This project’s plans make the archive larger than ${String(ARCHIVE_LIMITS.maxBytes / 1024 / 1024)} MB. Remove or simplify a large plan, then try again. Nothing was downloaded.`,
    )
  })

  it('says a locked project can be exported after the next sync, not that it failed', async () => {
    // #303: the archive is plaintext and a locked read has no codes, so the export refuses.
    actionAnswer = async () => {
      throw new ProjectLockedError('exporting')
    }
    const view = await home({ local: [entry()] })

    await exportVia(view, 'project_local_a')
    await settled(view)

    const said = text(find(view, '[data-error]'))
    expect(said).toContain('it can be exported after the next sync. Nothing was downloaded.')
    expect(said).not.toContain('try again')
  })

  it('says why a local copy was kept when the upload did not get through', async () => {
    actionAnswer = async () => {
      throw new ProjectActionError('unpushed')
    }
    const view = await home({ local: [synced], server: [project()] })

    await choose(view, 'project_p1', 'removeLocal')
    await click(view, '[data-confirm]', dialog(view))
    await settled(view)

    expect(text(find(view, '[data-error]'))).toContain('Not everything could be uploaded')
  })

  it('deletes a local-only project only once its exact name is typed', async () => {
    const view = await home({ local: [entry()] })

    await choose(view, 'project_local_a', 'deleteLocal')
    const confirm = find<HTMLElement & { disabled: boolean }>(dialog(view), '[data-confirm]')
    expect(confirm.disabled).toBe(true)

    const field = find<HTMLElement & { value: string }>(dialog(view), '[data-field="confirm-name"]')
    field.value = 'alpha'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await view.updateComplete
    expect(confirm.disabled).toBe(true)

    field.value = 'Alpha'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await view.updateComplete
    expect(confirm.disabled).toBe(false)

    await click(view, '[data-confirm]', dialog(view))
    await settled(view)
    expect(recorded.acted).toEqual([['deleteLocal', 'project_local_a', 'Alpha']])
  })

  it('warns harder when an orphan copy may hold changes that never left', async () => {
    const view = await home({ local: [synced], server: [] })

    await choose(view, 'project_p1', 'deleteLocal')

    expect(text(dialog(view))).toContain('Changes not yet uploaded will be lost')
  })

  it('says the server project stays when deleting a half-done promotion', async () => {
    const halfway = entry({ projectId: 'p1' })
    const view = await home({ local: [halfway], server: [project()] })

    await choose(view, 'project_local_a', 'deleteLocal')

    expect(dialog(view).querySelector('[data-server-stays]')).not.toBeNull()
    expect(dialog(view).querySelector('[data-warn]')).toBeNull()
  })

  it('promises no server project when the list no longer names the recorded one', async () => {
    // Archived, deleted or no longer the caller's: there is nothing on the server that stays.
    const halfway = entry({ projectId: 'p1' })
    const view = await home({ local: [halfway], server: [] })

    await choose(view, 'project_local_a', 'deleteLocal')

    expect(dialog(view).querySelector('[data-server-stays]')).toBeNull()
  })

  it('warns that an archived project’s copy may hold changes that never left', async () => {
    const view = await home({ local: [synced], server: [project({ archived: true })] })

    await choose(view, 'project_p1', 'deleteLocal')

    expect(text(dialog(view))).toContain('was removed from the server')
  })

  it('confirms removing from the server, saying collaborators lose access', async () => {
    const view = await home({ local: [synced], server: [project()] })

    await choose(view, 'project_p1', 'removeServer')
    expect(text(dialog(view))).toContain(
      'Collaborators lose access. Your copy on this device stays editable, and you can put it back on the server within 90 days. After that, the server deletes it.',
    )
    await click(view, '[data-confirm]', dialog(view))
    await settled(view)

    expect(recorded.acted).toEqual([['removeServer', 'project_p1']])
  })

  it('puts a removed project back straight from the menu, above the removals', async () => {
    const view = await home({ local: [synced], server: [project({ archived: true })] })

    const menu = find(view, '[data-row="project_p1"] [data-actions]')
    const children = [...menu.children].map((child) =>
      child.localName === 'wa-divider' ? 'divider' : child.getAttribute('data-action'),
    )
    expect(children.filter((c) => c !== null)).toEqual([
      'restore',
      'export',
      'divider',
      'deleteLocal',
    ])
    expect(text(item(view, 'project_p1', 'restore'))).toContain('Put back on the server')

    // Nothing is lost by it, so nothing is asked first.
    await choose(view, 'project_p1', 'restore')
    expect(view.querySelector('[data-confirm-dialog][open]')).toBeNull()
    await settled(view)

    expect(recorded.acted).toEqual([['restore', 'project_p1']])
  })

  it('says why the server would not put a project back', async () => {
    actionAnswer = async () => {
      throw new ProjectUpdateError('project-limit-reached')
    }
    const view = await home({ local: [synced], server: [project({ archived: true })] })

    await choose(view, 'project_p1', 'restore')
    await settled(view)

    expect(text(find(view, '[data-error]'))).toContain('Your plan has no room for another project')
  })

  it('says why a project cannot be put back while the plan has no room', async () => {
    const view = await home({
      local: [synced],
      server: [project({ archived: true }), project({ projectId: 'p2', dbName: 'project_p2' })],
      reportedLimit: 1,
    })

    expect(item(view, 'project_p1', 'restore').disabled).toBe(true)
    expect(text(item(view, 'project_p1', 'restore'))).toContain(
      'Your plan has no room for another project',
    )
  })

  it('disables every action while one runs', async () => {
    let finish = () => {}
    actionAnswer = () =>
      new Promise<void>((resolve) => {
        finish = resolve
      })
    const view = await home({ local: [entry(), synced], server: [project()] })

    await choose(view, 'project_local_a', 'promote')

    expect(view.busy).toBe(true)
    expect(item(view, 'project_local_a', 'promote').disabled).toBe(true)
    expect(item(view, 'project_p1', 'removeServer').disabled).toBe(true)
    await choose(view, 'project_local_a', 'promote')
    expect(recorded.acted).toHaveLength(1)

    finish()
    await settled(view)
    expect(item(view, 'project_local_a', 'promote').disabled).toBe(false)
  })

  it('gives the free plan’s card no sync controls: the upgrade hint covers them', async () => {
    // Ruling C-R14.
    const view = await page({ local: [entry()] })

    expect(view.querySelector('[data-row="project_local_a"] [data-action="promote"]')).toBeNull()
    expect(view.querySelector('[data-row="project_local_a"] [data-action="download"]')).toBeNull()
    expect(item(view, 'project_local_a', 'deleteLocal').disabled).toBe(false)
    expect(view.querySelector('[data-upgrade-hint]')).not.toBeNull()

    // Nor a way back to the server for a removed project's copy.
    const removed = await page({ local: [synced], server: [project({ archived: true })] })
    expect(removed.querySelector('[data-row="project_p1"] [data-action="restore"]')).toBeNull()
    expect(item(removed, 'project_p1', 'deleteLocal').disabled).toBe(false)
  })

  it('says only the owner can remove a shared project from the server', async () => {
    // Ruling C-R13: a manager may rename, but not remove.
    const shared = project({ role: 'manage', owner: { ownerType: 'user', ownerId: 'them' } })
    const view = await home({ server: [shared] })

    expect(item(view, 'project_p1', 'removeServer').disabled).toBe(true)
    expect(text(item(view, 'project_p1', 'removeServer'))).toContain(
      'Only the owner can remove this from the server',
    )
  })

  it('says the project changed when its row is gone by the time it is confirmed', async () => {
    const view = await home({ local: [synced], server: [project()] })
    await choose(view, 'project_p1', 'removeLocal')

    view.input = { ...view.input, local: [], server: [] }
    await view.updateComplete
    await click(view, '[data-confirm]', dialog(view))
    await settled(view)

    expect(recorded.acted).toEqual([])
    expect(text(find(view, '[data-error]'))).toContain('This project changed — try again')
  })

  it('speaks German in its confirmations', async () => {
    await activateLocale('de')
    const view = await home({ local: [synced], server: [project()] })

    await choose(view, 'project_p1', 'removeServer')

    expect(text(dialog(view))).not.toContain('Collaborators lose access')

    const removed = await home({ local: [synced], server: [project({ archived: true })] })
    expect(text(item(removed, 'project_p1', 'restore'))).toContain('Wieder auf den Server stellen')
  })
})

describe('the read-only grace after a downgrade (#211, #284)', () => {
  // Noon UTC, so the date is the same in every time zone a test browser might run in.
  const GRACE = 1_793_016_000 // 2026-10-26
  const DELETE = 1_797_768_000 // 2026-12-20, noon UTC: say it through `shownDay`

  /** Over a Home limit of one: Beta kept writable, Gamma read-only, both downloaded. */
  const overInput = (over: Partial<ProjectsInput> = {}): Partial<ProjectsInput> => ({
    plan: 'home',
    reportedLimit: 1,
    local: [
      entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' }),
      entry({ dbName: 'project_p2', name: 'Gamma', projectId: 'p2' }),
    ],
    server: [
      project(),
      project({
        projectId: 'p2',
        dbName: 'project_p2',
        name: 'Gamma',
        readOnly: true,
        graceUntil: GRACE,
      }),
    ],
    syncStates: () => 'idle',
    ...over,
  })

  const item = (view: ProjectsView, key: string, action: string) =>
    view.querySelector<HTMLElement & { disabled: boolean }>(
      `[data-row="${key}"] [data-action="${action}"]`,
    )

  async function choose(view: ProjectsView, key: string, action: string): Promise<void> {
    const found = item(view, key, action)
    if (found === null) throw new Error(`no ${action} on ${key}`)
    found.click()
    await view.updateComplete
  }

  it('marks a read-only row, and says why, until when and how to restore it', async () => {
    const view = await page(overInput())

    const tag = find(view, '[data-row="project_p2"] [data-lifecycle="read-only"]')
    expect(text(tag)).toContain('Read-only')
    expect(tag.querySelector('wa-icon[name="lock"]')).not.toBeNull()
    const tip = text(find(view, '[data-row="project_p2"] [data-lifecycle-tip]'))
    expect(tip).toContain('over your plan’s project limit')
    expect(tip).toContain(`${shownDay(GRACE)}`)
    expect(tip).toContain('Upgrade')
    // The writable row carries no mark.
    expect(view.querySelector('[data-row="project_p1"] [data-lifecycle]')).toBeNull()
  })

  it('says page-wide which projects are read-only, until when, and both ways out', async () => {
    const view = await page(overInput())

    const callout = text(find(view, '[data-grace]'))
    expect(callout).toContain(`read-only until ${shownDay(GRACE)}`)
    expect(callout).toContain('Upgrade')
    // Instead of the plain over-limit sentence, which says everything stays usable.
    expect(view.querySelector('[data-over-limit]')).toBeNull()
  })

  it('points to the swap only where the menu offers it: not on the free card', async () => {
    // The free card hides "Keep this one active" and "Make read-only" (C-R14), and on a plan
    // with no synchronized projects archiving frees no writable slot: upgrading is the way back,
    // or keeping the codes on this device (#398).
    const freeView = await page(overInput({ plan: 'free' }))
    const free = text(find(freeView, '[data-grace]'))
    expect(free).toContain('Upgrade')
    expect(free).not.toContain('Keep this one active')
    expect(free).toContain('Keep on this device')
    // The row's own explanation names no hidden action either.
    const freeTip = text(find(freeView, '[data-row="project_p2"] [data-lifecycle-tip]'))
    expect(freeTip).toContain('Upgrade')
    expect(freeTip).not.toContain('Keep this one active')

    const memberView = await page(overInput())
    expect(text(find(memberView, '[data-grace]'))).toContain('menu')
    expect(text(find(memberView, '[data-row="project_p2"] [data-lifecycle-tip]'))).toContain(
      'Keep this one active',
    )
  })

  it('marks an auto-archived row with its deletion date and the upgrade that restores it', async () => {
    const view = await page(
      overInput({
        local: [],
        server: [
          project({
            projectId: 'p3',
            dbName: 'project_p3',
            name: 'Delta',
            archived: true,
            autoArchived: true,
            deleteAfter: DELETE,
          }),
        ],
        reportedLimit: 3,
      }),
    )

    const tag = find(view, '[data-row="project_p3"] [data-lifecycle="auto-archived"]')
    expect(text(tag)).toContain('Archived by plan')
    const tip = text(find(view, '[data-row="project_p3"] [data-lifecycle-tip]'))
    expect(tip).toContain(shownDay(DELETE))
    expect(tip).toContain('Upgrading brings it back')
    // Said on the row too, not only behind the tag: downloading before then is the last way to
    // its codes (#421).
    expect(text(find(view, '[data-row="project_p3"] [data-delete-after]')).trim()).toBe(
      `The server deletes it on ${shownDay(DELETE)}.`,
    )
    // Nothing to open: it can only be read, downloaded or exported.
    expect(view.querySelector('[data-row="project_p3"] [data-open]')).toBeNull()
    expect(text(item(view, 'project_p3', 'download'))).toContain('Download')
    expect(text(item(view, 'project_p3', 'export'))).toContain('Export project')
    expect(item(view, 'project_p3', 'restore')).toBeNull()
    expect(item(view, 'project_p3', 'keep')).toBeNull()
  })

  it('names no deletion day the server did not send (#421)', async () => {
    const view = await page(
      overInput({
        local: [],
        server: [
          project({
            projectId: 'p3',
            dbName: 'project_p3',
            name: 'Delta',
            archived: true,
            autoArchived: true,
          }),
        ],
        reportedLimit: 3,
      }),
    )
    expect(view.querySelector('[data-row="project_p3"] [data-delete-after]')).toBeNull()
    expect(text(item(view, 'project_p3', 'download'))).toContain('Download')
  })

  it('on Free, keeps one on this device, saying when the server deletes the archived one (#421)', async () => {
    const view = await page({
      plan: 'free',
      reportedLimit: 1,
      local: [],
      server: [
        project({
          projectId: 'p3',
          dbName: 'project_p3',
          name: 'Delta',
          archived: true,
          autoArchived: true,
          deleteAfter: DELETE,
        }),
      ],
    })
    await choose(view, 'project_p3', 'keep')

    const said = text(find(view, '[data-confirm-dialog][open] [data-server-stays]')).trim()
    expect(said).toBe(
      `The archived project on the server stays as it is, readable by you until the server deletes it. The server deletes it on ${shownDay(DELETE)}.`,
    )
  })

  it('on Free, keeps one whose deletion day the server did not send, naming no day (#421)', async () => {
    // A backend older than backend PR #75 (#58) archives without reporting `deleteAfter`.
    const view = await page({
      plan: 'free',
      reportedLimit: 1,
      local: [],
      server: [
        project({
          projectId: 'p3',
          dbName: 'project_p3',
          name: 'Delta',
          archived: true,
          autoArchived: true,
        }),
      ],
    })
    await choose(view, 'project_p3', 'keep')

    const said = text(find(view, '[data-confirm-dialog][open] [data-server-stays]')).trim()
    expect(said).toBe(
      'The archived project on the server stays as it is, readable by you until the server deletes it.',
    )
  })

  it('leaves the owner’s own archive as it was', async () => {
    const view = await page({
      plan: 'home',
      reportedLimit: 3,
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project({ archived: true })],
    })

    expect(view.querySelector('[data-lifecycle]')).toBeNull()
    expect(view.querySelector('[data-grace]')).toBeNull()
    expect(text(item(view, 'project_p1', 'restore'))).toContain('Put back on the server')
  })

  it('keeps a read-only project active from its menu, then reads the list again', async () => {
    const view = await page(overInput())

    await choose(view, 'project_p2', 'keepActive')
    await settled(view)

    expect(recorded.updated).toEqual([['p2', { readOnly: false }]])
    expect(recorded.refreshed).toBe(1)
    expect(view.querySelector('[data-error]')).toBeNull()
  })

  it('explains the swap when no writable slot is free, and still reads the list again', async () => {
    updateFails = new ProjectUpdateError('project-limit-reached')
    const view = await page(overInput())

    await choose(view, 'project_p2', 'keepActive')
    await settled(view)

    const said = text(find(view, '[data-error]'))
    expect(said).toContain('Make read-only')
    expect(said).toContain('Remove from server')
    expect(recorded.refreshed).toBe(1)
  })

  it('makes a writable project read-only, freeing its slot, only while over the limit', async () => {
    const view = await page(overInput())

    expect(item(view, 'project_p2', 'makeReadOnly')).toBeNull()
    await choose(view, 'project_p1', 'makeReadOnly')
    await settled(view)
    expect(recorded.updated).toEqual([['p1', { readOnly: true }]])
    expect(recorded.refreshed).toBe(1)

    // Within the limit: nothing is read-only, and the server would refuse it (409).
    const within = await page({
      plan: 'home',
      reportedLimit: 3,
      local: [entry({ dbName: 'project_p1', name: 'Beta', projectId: 'p1' })],
      server: [project()],
    })
    expect(item(within, 'project_p1', 'makeReadOnly')).toBeNull()
    expect(item(within, 'project_p1', 'keepActive')).toBeNull()
  })

  it('pushes this copy before making it read-only, then sends the lock', async () => {
    // Once locked the validator refuses every write, so what never left this copy never would.
    const view = await page(overInput())

    await choose(view, 'project_p1', 'makeReadOnly')
    await settled(view)

    expect(recorded.sequence).toEqual(['push:p1', 'patch:p1'])
    expect(view.querySelector('[data-error]')).toBeNull()
  })

  it('locks nothing when the push fails, and says the changes were not uploaded', async () => {
    pushFails = new Error('the push timed out')
    const view = await page(overInput())

    await choose(view, 'project_p1', 'makeReadOnly')
    await settled(view)

    expect(recorded.sequence).toEqual(['push:p1'])
    expect(recorded.updated).toEqual([])
    expect(text(find(view, '[data-error]'))).toContain('Not everything could be uploaded')
  })

  it('keeps a project active without a push: lifting a lock loses nothing', async () => {
    const view = await page(overInput())

    await choose(view, 'project_p2', 'keepActive')
    await settled(view)

    expect(recorded.sequence).toEqual(['patch:p2'])
  })

  it('offers a manager neither choice, but still says the project is read-only', async () => {
    const view = await page({
      plan: 'home',
      reportedLimit: 3,
      local: [entry({ dbName: 'project_p4', name: 'Theirs', projectId: 'p4', role: 'manage' })],
      server: [
        project({
          projectId: 'p4',
          dbName: 'project_p4',
          name: 'Theirs',
          role: 'manage',
          owner: { ownerType: 'user', ownerId: 'them' },
          readOnly: true,
          graceUntil: GRACE,
        }),
      ],
    })

    expect(item(view, 'project_p4', 'keepActive')).toBeNull()
    expect(item(view, 'project_p4', 'makeReadOnly')).toBeNull()
    expect(text(find(view, '[data-row="project_p4"] [data-lifecycle-tip]'))).toContain(
      'Only the owner',
    )
  })

  it('opens a read-only project non-editable', async () => {
    const view = await page(overInput())

    await click(view, '[data-row="project_p2"] [data-open]')

    expect(currentProjectDatabaseName()).toBe('project_p2')
    expect(projectIsEditable()).toBe(false)
  })

  it('marks a read-only project in the pro table and the free card too', async () => {
    const pro = await page(overInput({ plan: 'pro', reportedLimit: 1 }))
    expect(pro.querySelector('[data-row="project_p2"] [data-lifecycle="read-only"]')).not.toBeNull()

    const free = await page(overInput({ plan: 'free' }))
    expect(
      free.querySelector('[data-row="project_p2"] [data-lifecycle="read-only"]'),
    ).not.toBeNull()
    // The free card offers no sync controls (C-R14); its upgrade hint covers them.
    expect(item(free, 'project_p2', 'keepActive')).toBeNull()
  })

  it('speaks German', async () => {
    await activateLocale('de')
    const view = await page(overInput())

    expect(text(find(view, '[data-row="project_p2"] [data-lifecycle-tip]'))).toContain(
      `${shownDay(GRACE, 'de')}`,
    )
    expect(text(item(view, 'project_p2', 'keepActive'))).toContain('Dieses Projekt aktiv halten')
  })
})

describe('Home → Free: keeping a project on this device (#398)', () => {
  const GRACE = 1_793_016_000 // 2026-10-26, noon UTC
  /** A Home account downgraded to Free: three server projects, all read-only, nothing here. */
  const downgraded = (over: Partial<ProjectsInput> = {}): Partial<ProjectsInput> => ({
    plan: 'free',
    reportedLimit: 1,
    local: [],
    server: ['p1', 'p2', 'p3'].map((id, index) =>
      project({
        projectId: id,
        dbName: `project_${id}`,
        name: ['Beta', 'Gamma', 'Delta'][index] as string,
        readOnly: true,
        graceUntil: GRACE,
      }),
    ),
    ...over,
  })

  const item = (view: ProjectsView, key: string, action: string) =>
    view.querySelector<HTMLElement & { disabled: boolean }>(
      `[data-row="${key}"] [data-action="${action}"]`,
    )

  async function choose(view: ProjectsView, key: string, action: string): Promise<void> {
    const found = item(view, key, action)
    if (found === null) throw new Error(`no ${action} on ${key}`)
    found.click()
    await view.updateComplete
  }

  const dialog = (view: ProjectsView) => find(view, '[data-confirm-dialog][open]')

  it('offers Keep, Download and Export on every owned server project', async () => {
    const view = await page(downgraded())

    for (const key of ['project_p1', 'project_p2', 'project_p3']) {
      for (const action of ['keep', 'download', 'export']) {
        expect(item(view, key, action)?.disabled, `${action} on ${key}`).toBe(false)
      }
    }
    expect(text(item(view, 'project_p1', 'keep'))).toContain('Keep on this device')
  })

  it('does not offer Keep on a plan that syncs', async () => {
    const view = await page(downgraded({ plan: 'home' }))
    expect(item(view, 'project_p1', 'keep')).toBeNull()
  })

  it('confirms Keep with its consequences, then keeps that project', async () => {
    const view = await page(downgraded())

    await choose(view, 'project_p2', 'keep')
    const words = text(dialog(view))
    expect(dialog(view).getAttribute('label')).toBe('Keep “Gamma” on this device?')
    expect(words).toContain('It no longer synchronizes.')
    // Members read it until the server deletes it, archived or not (#421).
    expect(text(find(dialog(view), '[data-server-stays]')).trim()).toBe(
      'The project on the server stays as it is: read-only, then archived, and readable by its members until the server deletes it.',
    )
    expect(dialog(view).querySelector('[data-warn="over-limit"]')).toBeNull()
    // Nothing is removed, so the button is not a danger.
    expect(find(dialog(view), '[data-confirm]').getAttribute('variant')).toBe('brand')
    expect(recorded.acted).toEqual([])

    await click(view, '[data-confirm]', dialog(view))
    await settled(view)

    expect(recorded.acted).toEqual([['keep', 'project_p2']])
    expect(view.querySelector('[data-confirm-dialog][open]')).toBeNull()
  })

  it('says, before keeping, that a project already on this device puts the account over the limit', async () => {
    const view = await page(downgraded({ local: [entry()] }))

    await choose(view, 'project_p1', 'keep')

    expect(text(find(dialog(view), '[data-warn="over-limit"]'))).toContain(
      'no new project can be created',
    )
  })

  it('says why a keep was refused', async () => {
    const view = await page(downgraded())
    actionAnswer = async () => {
      throw new ProjectActionError('locked')
    }

    await choose(view, 'project_p1', 'keep')
    await click(view, '[data-confirm]', dialog(view))
    await settled(view)

    expect(text(find(view, '[data-error]'))).toContain('cannot read the project’s setup codes')
  })

  it('states the real numbers: server projects read-only, the limit counting this device', async () => {
    const view = await page(downgraded())

    const callout = text(find(view, '[data-grace]'))
    expect(callout).not.toContain('Projects your plan allows')
    expect(callout).toContain('Projects your plan includes on this device: 1.')
    expect(callout).toContain('Projects on this device: 0.')
    expect(callout).toContain('Projects on the server, read-only on your plan: 3.')
    expect(callout).toContain(`archived on ${shownDay(GRACE)}`)
    // The new project the plan includes can still be created, in its empty slot (#388).
    expect(view.querySelector('[data-slot-empty] [data-create]')).not.toBeNull()
  })

  it('says over the limit, once two projects are on this device, that none can be created', async () => {
    const view = await page(
      downgraded({
        local: [entry(), entry({ dbName: 'project_local_b', name: 'Kept' })],
      }),
    )

    const callout = text(find(view, '[data-grace]'))
    expect(callout).toContain('Projects on this device: 2.')
    expect(callout).toContain('no new project can be created')
  })
})

describe('a plan change ahead (#397)', () => {
  const AT = Date.parse('2027-01-15T12:00:00Z') / 1000
  /** A Pro owner of three server projects, the first chosen to stay writable. */
  const ahead = (projectLimit?: number): Partial<ProjectsInput> => ({
    // The new plan's limit comes from GET /plans `limits` (backend #109), as #407 reads it.
    ...(projectLimit === undefined ? {} : { planLimits: { home: projectLimit } }),
    plan: 'pro',
    reportedLimit: -1,
    server: [
      project({ projectId: 'p1', dbName: 'project_p1', name: 'Alpha', keepOnDowngrade: true }),
      project({ projectId: 'p2', dbName: 'project_p2', name: 'Beta', keepOnDowngrade: false }),
      project({ projectId: 'p3', dbName: 'project_p3', name: 'Gamma', keepOnDowngrade: false }),
    ],
    pendingChange: {
      plan: 'home',
      at: AT,
    },
  })

  const item = (view: ProjectsView, key: string, action: string) =>
    view.querySelector<HTMLElement & { disabled: boolean }>(
      `[data-row="${key}"] [data-action="${action}"]`,
    )

  async function choose(view: ProjectsView, key: string, action: string): Promise<void> {
    const found = item(view, key, action)
    if (found === null) throw new Error(`no ${action} on ${key}`)
    found.click()
    await view.updateComplete
  }

  it('announces the day, the plan and the counts, and what the choices are', async () => {
    const view = await page(ahead(2))
    const notice = find(view, 'wa-callout[data-plan-change]')
    expect(notice.getAttribute('variant')).toBe('warning')
    expect(text(notice)).toContain(
      `On ${shownDay(AT)} your plan changes to Home. It includes 2 projects; you have 3 on the server.`,
    )
    expect(text(notice)).toContain(
      'Choose the ones that stay writable (1 of 2 chosen). Your chosen projects come first, then the most recently changed. The other one becomes read-only then. Read-only projects are archived 30 days later, and deleted 90 days after that.',
    )
  })

  it('marks the chosen project, and offers the choice on the others', async () => {
    const view = await page(ahead(2))
    expect(text(find(view, '[data-row="project_p1"] [data-keep-writable]'))).toContain(
      'Stays writable',
    )
    expect(view.querySelector('[data-row="project_p2"] [data-keep-writable]')).toBeNull()
    expect(text(item(view, 'project_p2', 'chooseWritable'))).toContain(
      'Keep writable after the plan change',
    )
    expect(item(view, 'project_p1', 'chooseWritable')).toBeNull()
  })

  it('saves a choice on the server, then reads the list again', async () => {
    const view = await page(ahead(2))

    await choose(view, 'project_p2', 'chooseWritable')
    await settled(view)
    expect(recorded.updated).toEqual([['p2', { keepOnDowngrade: true }]])
    expect(recorded.refreshed).toBe(1)

    await choose(view, 'project_p1', 'unchooseWritable')
    await settled(view)
    expect(recorded.updated.at(-1)).toEqual(['p1', { keepOnDowngrade: false }])
  })

  it('says nothing becomes read-only when the new plan has room', async () => {
    const view = await page(ahead(5))
    expect(text(find(view, '[data-plan-change]'))).toContain('All your projects stay writable.')
  })

  it('without the new limit, still names the day and asks for the choice', async () => {
    const view = await page(ahead())
    expect(text(find(view, '[data-plan-change]')).trim()).toBe(
      `On ${shownDay(AT)} your plan changes to Home. Choose the projects that stay writable; projects over the new plan’s limit become read-only then. Your chosen projects come first, then the most recently changed. Read-only projects are archived 30 days later, and deleted 90 days after that.`,
    )
  })

  it('before a change to Free, says every server project becomes read-only and how to keep one', async () => {
    const view = await page({ ...ahead(), plan: 'home', pendingChange: { plan: 'free', at: AT } })
    expect(text(find(view, '[data-plan-change]')).trim()).toBe(
      `On ${shownDay(AT)} your plan changes to Free, which does not synchronize. Your 3 projects on the server become read-only then. Read-only projects are archived 30 days later, and deleted 90 days after that. Keep one on this device to go on working on it, or export the others.`,
    )
    expect(text(item(view, 'project_p2', 'keep'))).toContain('Keep on this device')
    expect(item(view, 'project_p2', 'chooseWritable')).toBeNull()
    // p1 still carries the choice from a plan that synced; on Free nothing stays writable.
    expect(view.querySelector('[data-keep-writable]')).toBeNull()
  })

  it('marks no archived project as staying writable, though it kept the choice', async () => {
    const view = await page({
      ...ahead(2),
      server: [
        project({ projectId: 'p1', dbName: 'project_p1', name: 'Alpha', keepOnDowngrade: true }),
        project({
          projectId: 'p4',
          dbName: 'project_p4',
          name: 'Delta',
          archived: true,
          keepOnDowngrade: true,
        }),
      ],
      // The owner's copy of the archive: a remnant row, which carries the server's flag.
      local: [entry({ dbName: 'project_p4', projectId: 'p4', name: 'Delta' })],
    })
    expect(view.querySelector('[data-row="project_p1"] [data-keep-writable]')).not.toBeNull()
    expect(view.querySelector('[data-row="project_p4"]')).not.toBeNull()
    expect(view.querySelector('[data-row="project_p4"] [data-keep-writable]')).toBeNull()
  })

  it('says, when keeping one before a change to Free, that the server copy is writable until then', async () => {
    const view = await page({ ...ahead(), plan: 'home', pendingChange: { plan: 'free', at: AT } })
    await choose(view, 'project_p2', 'keep')

    const said = text(find(view, '[data-confirm-dialog][open] [data-server-stays]')).trim()
    expect(said).toBe(
      'The project on the server stays as it is until your plan changes. Then it becomes read-only, is archived later, and stays readable by its members until the server deletes it.',
    )
  })

  it('takes the choice from the list read again, never flipping it itself (backend PR #111)', async () => {
    const view = await page(ahead(2))
    await choose(view, 'project_p2', 'chooseWritable')
    await settled(view)

    // Saved and re-read, but this page's list has not changed: no tag yet.
    expect(recorded.refreshed).toBe(1)
    expect(view.querySelector('[data-row="project_p2"] [data-keep-writable]')).toBeNull()

    // The re-read list says it is chosen: now it shows.
    view.input = {
      ...view.input,
      server: (view.input.server ?? []).map((listed) =>
        listed.projectId === 'p2' ? { ...listed, keepOnDowngrade: true } : listed,
      ),
    }
    await view.updateComplete
    expect(view.querySelector('[data-row="project_p2"] [data-keep-writable]')).not.toBeNull()
  })

  it('never sends readOnly and keepOnDowngrade together (400, backend PR #111)', async () => {
    // A read-only project during the grace, with a change ahead: both choices apply to it.
    const view = await page({
      ...ahead(2),
      server: [
        project({
          projectId: 'p2',
          dbName: 'project_p2',
          name: 'Beta',
          keepOnDowngrade: false,
          readOnly: true,
          graceUntil: 1_893_456_000,
        }),
        project({ projectId: 'p3', dbName: 'project_p3', name: 'Gamma', keepOnDowngrade: false }),
      ],
    })

    await choose(view, 'project_p2', 'keepActive')
    await settled(view)
    await choose(view, 'project_p2', 'chooseWritable')
    await settled(view)

    expect(recorded.updated).toEqual([
      ['p2', { readOnly: false }],
      ['p2', { keepOnDowngrade: true }],
    ])
  })

  it('says why when the server refuses the choice (403 not-the-owner)', async () => {
    updateFails = new ProjectUpdateError('not-the-owner')
    const view = await page(ahead(2))

    await choose(view, 'project_p2', 'chooseWritable')
    await settled(view)
    expect(text(find(view, '[data-error]'))).toContain('Only the owner can choose this')
    expect(recorded.refreshed).toBe(1)
  })

  it.each([
    // Today's backend, before PR #111, refuses the unknown field (400) or an unknown project (404).
    ['refused', 'The server did not accept this'],
    ['not-found', 'This project is no longer on the server'],
  ] as const)(
    'says it calmly when the server answers the choice with %s',
    async (reason, words) => {
      updateFails = new ProjectUpdateError(reason)
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const view = await page(ahead(2))

        await choose(view, 'project_p2', 'chooseWritable')
        await settled(view)
        expect(text(find(view, '[data-error]')).trim()).toBe(words)
        expect(recorded.refreshed).toBe(1)
        // A known refusal, not a fault: nothing is logged, and the page goes on.
        expect(logged).not.toHaveBeenCalled()
        expect(view.querySelector('[data-row="project_p2"]')).not.toBeNull()
      } finally {
        logged.mockRestore()
      }
    },
  )

  it('against a backend without keepOnDowngrade, announces the change but offers no choice', async () => {
    // The frontend deploys before backend PR #111: an older list carries no field at all.
    const view = await page({
      ...ahead(2),
      server: [
        project({ projectId: 'p1', dbName: 'project_p1', name: 'Alpha' }),
        project({ projectId: 'p2', dbName: 'project_p2', name: 'Beta' }),
      ],
    })
    expect(view.querySelector('[data-plan-change]')).not.toBeNull()
    expect(item(view, 'project_p1', 'chooseWritable')).toBeNull()
    expect(item(view, 'project_p2', 'unchooseWritable')).toBeNull()
    expect(view.querySelector('[data-keep-writable]')).toBeNull()
  })

  it('says nothing while no change is scheduled', async () => {
    // Today's backend before PR #108: /profile carries no pendingChange, though the list may
    // already report the choice. Neither the callout, the tag nor the choice may show.
    const { pendingChange: _p, ...none } = ahead(2)
    const view = await page(none)
    expect(view.querySelector('[data-plan-change]')).toBeNull()
    expect(view.querySelector('[data-keep-writable]')).toBeNull()
    for (const row of ['project_p1', 'project_p2']) {
      expect(item(view, row, 'chooseWritable')).toBeNull()
      expect(item(view, row, 'unchooseWritable')).toBeNull()
    }
  })

  it('says it in German, formally', async () => {
    await activateLocale('de')
    const view = await page(ahead(2))
    expect(text(find(view, '[data-plan-change]')).trim()).toBe(
      `Am ${shownDay(AT, 'de')} wechselt Ihr Tarif zu Home. Er umfasst 2 Projekte; Sie haben 3 auf dem Server. Wählen Sie die, die bearbeitbar bleiben (1 von 2 gewählt). Ihre gewählten Projekte kommen zuerst, dann die zuletzt geänderten. Das übrige wird dann schreibgeschützt. Schreibgeschützte Projekte werden 30 Tage später archiviert und 90 Tage danach gelöscht.`,
    )
    expect(text(find(view, '[data-keep-writable]'))).toContain('Bleibt bearbeitbar')
  })
})

describe('client names after leaving Pro (#399)', () => {
  const named = project({ projectId: 'p1', dbName: 'project_p1', name: 'Villa', client: 'Weber' })

  it('shows the client read-only in a Home row, and does not offer to change it', async () => {
    const view = await page({ plan: 'home', reportedLimit: 3, server: [named] })

    expect(text(find(view, '[data-row="project_p1"] [data-client]')).trim()).toBe('Client: Weber')
    await click(view, '[data-rename]', find(view, '[data-row="project_p1"]'))
    expect(view.querySelector('[data-rename-form] [data-field="client"]')).toBeNull()
  })

  it('keeps the client when a Home owner renames the project', async () => {
    const view = await page({ plan: 'home', reportedLimit: 3, server: [named] })
    await click(view, '[data-rename]', find(view, '[data-row="project_p1"]'))
    type(view, '[data-rename-form] [data-field="name"]', 'Villa Rosa')
    await click(view, '[data-save]')
    await settled(view)

    expect(recorded.updated).toEqual([['p1', { name: 'Villa Rosa' }]])
  })

  it('shows the client read-only in a Free slot row', async () => {
    const view = await page({
      plan: 'free',
      local: [entry({ dbName: 'project_local_a', name: 'Villa', client: 'Weber' })],
    })
    expect(text(find(view, '[data-row="project_local_a"] [data-client]')).trim()).toBe(
      'Client: Weber',
    )
  })

  it('says nothing about a client where there is none', async () => {
    const view = await page({ plan: 'home', reportedLimit: 3, server: [project()] })
    expect(view.querySelector('[data-row] [data-client]')).toBeNull()
  })

  it('makes it editable again on Pro', async () => {
    const view = await page({ plan: 'pro', reportedLimit: -1, server: [named] })
    await click(view, '[data-rename]', find(view, '[data-row="project_p1"]'))
    expect(view.querySelector('[data-rename-form] [data-field="client"]')).not.toBeNull()
  })

  it('says it in German', async () => {
    await activateLocale('de')
    const view = await page({ plan: 'home', reportedLimit: 3, server: [named] })
    expect(text(find(view, '[data-row="project_p1"] [data-client]')).trim()).toBe('Kunde: Weber')
  })
})

describe('sharing a project (#415)', () => {
  const share = (view: ProjectsView) =>
    view.querySelector('project-share-dialog') as HTMLElement & {
      open: boolean
      limit: number | undefined
      projectName: string
      updateComplete: Promise<boolean>
    }

  async function open(view: ProjectsView, key: string): Promise<void> {
    find(view, `[data-row="${key}"] [data-action="share"]`).click()
    await view.updateComplete
  }

  it('opens from the menu with the owner’s own member limit', async () => {
    const view = await page({
      plan: 'home',
      reportedLimit: 5,
      memberLimit: 3,
      server: [project({ name: 'Villa' })],
    })
    await open(view, 'project_p1')
    expect(share(view)).toMatchObject({ open: true, limit: 3, projectName: 'Villa' })
  })

  it('offers an upgrade at the limit to a bought plan, and none to a complimentary one (#432)', async () => {
    const bought = await page({
      plan: 'home',
      reportedLimit: 5,
      memberLimit: 3,
      server: [project()],
    })
    await open(bought, 'project_p1')
    expect((share(bought) as unknown as { canUpgrade: boolean }).canUpgrade).toBe(true)

    const granted = await page({
      plan: 'home',
      reportedLimit: 5,
      memberLimit: 3,
      server: [project()],
      complimentary: true,
    })
    await open(granted, 'project_p1')
    expect((share(granted) as unknown as { canUpgrade: boolean }).canUpgrade).toBe(false)
  })

  it('shows no limit for a project somebody else owns', async () => {
    const theirs = project({
      projectId: 'p2',
      dbName: 'project_p2',
      role: 'manage',
      owner: { ownerType: 'user', ownerId: 'them' },
    })
    const view = await page({ plan: 'home', reportedLimit: 5, memberLimit: 3, server: [theirs] })
    await open(view, 'project_p2')
    expect(share(view)).toMatchObject({ open: true, limit: undefined })
  })

  it('hands the upgrade path the dialog’s button', async () => {
    const view = await page({ plan: 'home', reportedLimit: 5, memberLimit: 0, server: [project()] })
    await open(view, 'project_p1')
    await waitUntil(() => view.querySelector('[data-share-upgrade]') !== null)
    find(view, '[data-share-upgrade]').click()
    expect(recorded.upgrades).toEqual([find(view, '[data-share-upgrade]')])
  })
})

describe('a project offered to the reader (#419)', () => {
  it('accepts it from the page, reads the list again and says it is theirs', async () => {
    transferOffers = [
      {
        projectId: 'p9',
        projectName: 'Loft',
        retainAccess: 'none',
        expiresAt: '2027-01-15T10:00:00Z',
      },
    ]
    const view = await page({ plan: 'home', reportedLimit: 5 })
    await waitUntil(() => view.querySelector('[data-offer="p9"]') !== null)
    find(view, '[data-offer="p9"] [data-accept-offer]').click()
    await waitUntil(() => view.querySelector('[data-offer-accepted]') !== null)

    expect(recorded.acted).toEqual([['acceptTransfer', 'p9']])
    expect(recorded.refreshed).toBe(1)
    expect(text(find(view, '[data-offer-accepted]'))).toContain('“Loft” is now yours.')
  })

  it('reads no offers offline', async () => {
    transferOffers = [
      {
        projectId: 'p9',
        projectName: 'Loft',
        retainAccess: 'none',
        expiresAt: '2027-01-15T10:00:00Z',
      },
    ]
    const view = await page({ plan: 'home', reportedLimit: 5, online: false })
    await view.updateComplete
    expect(view.querySelector('[data-offers]')).toBeNull()
  })
})

describe('a payment that did not go through (#429)', () => {
  it('warns that the plan ends and projects turn read-only if it stays unpaid', async () => {
    const view = await page({ plan: 'home', reportedLimit: 5, paymentDue: true })
    const warning = find(view, 'wa-callout[data-payment-due]')
    expect(warning.getAttribute('variant')).toBe('warning')
    expect(text(warning)).toContain(
      'If it stays unpaid, your plan ends and your projects on the server become read-only.',
    )
  })

  it('says nothing while payments go through', async () => {
    const view = await page({ plan: 'home', reportedLimit: 5 })
    expect(view.querySelector('[data-payment-due]')).toBeNull()
  })

  it('says it in German, formally', async () => {
    await activateLocale('de')
    const view = await page({ plan: 'home', reportedLimit: 5, paymentDue: true })
    expect(text(find(view, '[data-payment-due]'))).toContain('Bleibt sie aus, endet Ihr Tarif')
  })
})

describe('handing a project over (#399)', () => {
  const named = project({ projectId: 'p1', dbName: 'project_p1', name: 'Villa' })
  const item = (view: ProjectsView, key: string, action: string) =>
    view.querySelector<HTMLElement & { disabled: boolean }>(
      `[data-row="${key}"] [data-action="${action}"]`,
    )
  const dialog = (view: ProjectsView) => find(view, '[data-transfer-dialog]')

  async function offer(view: ProjectsView, email: string, retain = false): Promise<void> {
    item(view, 'project_p1', 'transfer')?.click()
    await view.updateComplete
    const transfer = view.querySelector('project-transfer-dialog') as HTMLElement & {
      updateComplete: Promise<boolean>
    }
    await transfer.updateComplete
    const field = find<HTMLElement & { value: string }>(dialog(view), '[data-field="email"]')
    field.value = email
    field.dispatchEvent(new Event('input'))
    if (retain) {
      const box = find<HTMLElement & { checked: boolean }>(dialog(view), '[data-field="retain"]')
      box.checked = true
      box.dispatchEvent(new Event('change'))
    }
    await transfer.updateComplete
    find(dialog(view), '[data-confirm-transfer]').click()
    await settled(view)
  }

  it('offers it to the new owner on Pro, and says it went out', async () => {
    const view = await page({ plan: 'pro', reportedLimit: -1, server: [named] })
    await offer(view, ' owner@example.org ', true)

    expect(recorded.offered).toEqual([
      ['p1', { toEmail: 'owner@example.org', retainAccess: 'read' }],
    ])
    expect(text(find(view, '[data-transfer-offered]'))).toContain(
      '“Villa” was offered to owner@example.org. It becomes theirs when they accept.',
    )
  })

  it('leaves entirely unless read access is kept', async () => {
    const view = await page({ plan: 'pro', reportedLimit: -1, server: [named] })
    await offer(view, 'owner@example.org')
    expect(recorded.offered).toEqual([['p1', { toEmail: 'owner@example.org' }]])
  })

  it('cannot send without a plausible address', async () => {
    const view = await page({ plan: 'pro', reportedLimit: -1, server: [named] })
    item(view, 'project_p1', 'transfer')?.click()
    await view.updateComplete
    const send = find<HTMLElement & { disabled: boolean }>(view, '[data-confirm-transfer]')
    expect(send.disabled).toBe(true)
  })

  it('is shown locked on Home, with the way to it', async () => {
    const view = await page({ plan: 'home', reportedLimit: 3, server: [named] })
    const locked = item(view, 'project_p1', 'transfer')
    expect(locked?.disabled).toBe(true)
    expect(text(locked)).toContain('Upgrade to Pro to hand a project over')
  })

  it('says the upgrade when the server refuses for the plan (plan-no-transfer)', async () => {
    updateFails = new ProjectUpdateError('plan-no-transfer')
    const view = await page({ plan: 'pro', reportedLimit: -1, server: [named] })
    await offer(view, 'owner@example.org')

    expect(text(find(view, '[data-error]'))).toContain('Upgrade to Pro to hand a project over')
    expect(view.querySelector('[data-transfer-offered]')).toBeNull()
  })

  it('says it in German, formally', async () => {
    await activateLocale('de')
    const view = await page({ plan: 'home', reportedLimit: 3, server: [named] })
    expect(text(item(view, 'project_p1', 'transfer'))).toContain(
      'Wechseln Sie zu Pro, um ein Projekt zu übergeben',
    )
  })
})

describe('a kept copy that still follows its server project (#429)', () => {
  const AT = 1_793_016_000 // 2026-10-26, noon UTC
  const kept = entry({
    dbName: 'project_local_kept',
    name: 'Kept',
    account: 'google|1',
    keptFrom: { projectId: 'p1', dbName: 'project_p1' },
  })
  const line = (view: ProjectsView): string =>
    text(find(view, '[data-row="project_local_kept"] [data-kept-follows]')).trim()

  it('says on its row until when it picks up members’ changes', async () => {
    const view = await page({
      plan: 'home',
      local: [kept],
      server: [project()],
      pendingChange: { plan: 'free', at: AT },
    })

    expect(line(view)).toBe(`Picks up members’ changes until ${shownDay(AT)}.`)
  })

  it('says until the server project turns read-only when no day is known', async () => {
    const view = await page({ local: [kept], server: [project()] })

    expect(line(view)).toBe('Picks up members’ changes until the server project becomes read-only.')
  })

  it('says nothing on a local project that follows nothing', async () => {
    const view = await page({ local: [entry()] })

    expect(view.querySelector('[data-kept-follows]')).toBeNull()
  })

  it('speaks German', async () => {
    await activateLocale('de')
    const dated = await page({
      plan: 'home',
      local: [kept],
      server: [project()],
      pendingChange: { plan: 'free', at: AT },
    })
    expect(line(dated)).toBe(`Übernimmt Änderungen der Mitglieder bis zum ${shownDay(AT, 'de')}.`)

    const open = await page({ local: [kept], server: [project()] })
    expect(line(open)).toBe(
      'Übernimmt Änderungen der Mitglieder, bis das Projekt auf dem Server schreibgeschützt wird.',
    )
  })
})
