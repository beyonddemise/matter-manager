import '@awesome.me/webawesome-pro/dist/styles/webawesome.css'
import '@awesome.me/webawesome-pro/dist/components/page/page.js'
import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/card/card.js'
import '@awesome.me/webawesome-pro/dist/components/dialog/dialog.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StartupGate } from '../../src/ui/app-shell.js'
import '../../src/ui/app-shell.js'
import '../../src/ui/styles/app.css'
import type { TokenOutcome } from '../../src/ui/composition.js'
import type { LocalProjectDependencies } from '../../src/ui/local-projects.js'
import type { Probe } from '../../src/ui/startup.js'
import { noEscrow } from './refresher-stub.js'
import {
  destroyProjectStores,
  isolatedProjectStore,
  mintDeviceKeyUpFront,
} from './support/project-store.js'
import { refreshToken } from './support/startup-gate.js'

// See `mintDeviceKeyUpFront`: the cold device keygen must not land in a `waitUntil` budget.
mintDeviceKeyUpFront()

/**
 * Session-first startup (ADR 0024, #387): one test per row of the ADR's table, each with an
 * injected `TokenOutcome` and probe answer. No real network, no stored token of the browser's.
 */

const METHODS: Probe = {
  kind: 'reachable',
  methods: { google: true, github: false, email: true, passkeys: false },
}

/** A network the test switches. */
function network(onLine: boolean) {
  const listeners = new Set<() => void>()
  return {
    onLine,
    addEventListener(_type: string, listener: () => void) {
      listeners.add(listener)
    },
    removeEventListener(_type: string, listener: () => void) {
      listeners.delete(listener)
    },
    go(online: boolean) {
      this.onLine = online
      for (const listener of listeners) listener()
    },
  }
}

interface Mount {
  /** The probe's answer; changeable between asks. */
  probe?: Probe
  /** The stored refresh token. */
  token?: string
  /** The refresher's first answer; `undefined` never answers. */
  outcome?: TokenOutcome
  online?: boolean
  store?: LocalProjectDependencies
  /** Holds every probe's answer back until it settles. */
  probeHeld?: Promise<unknown>
  /** One answer per read of the stored token, in order; past the last, `token`. */
  tokenReads?: (() => Promise<string | undefined>)[]
}

/** `value`, in a later task. */
const later = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value)))

/** Mounts the shell with the given startup facts and answers. */
async function mount(options: Mount) {
  await Promise.all(
    ['wa-page', 'wa-button', 'wa-card', 'wa-tag', 'wa-callout'].map((name) =>
      customElements.whenDefined(name),
    ),
  )
  const answers = { probe: options.probe ?? METHODS }
  // The answers come in a later task, as a real `fetch` does, never within the microtasks of
  // the render that asked: the views rendered meanwhile finish their own updates first.
  const probes = vi.fn(async () => {
    await options.probeHeld
    return later(answers.probe)
  })
  const reads = [...(options.tokenReads ?? [])]
  const gate: StartupGate = {
    readRefreshToken: async () => {
      const read = reads.shift()
      return read === undefined ? options.token : read()
    },
    probe: probes,
    now: () => 1_800_000_000,
  }
  const report: { current?: (outcome: TokenOutcome) => void } = {}
  const net = network(options.online ?? true)
  const store = options.store ?? isolatedProjectStore()
  const element = (await fixture(html`
    <app-shell
      .gate=${gate}
      .refresher=${(onOutcome: (outcome: TokenOutcome) => void) => {
        report.current = onOutcome
        if (options.outcome !== undefined) {
          const first = options.outcome
          void later(first).then(onOutcome)
        }
        return { stop() {} }
      }}
      .escrow=${noEscrow}
      .connectivity=${net}
      .followLocale=${async () => undefined}
      .listProjects=${async () => []}
      .projectStore=${store}
    ></app-shell>
  `)) as HTMLElement & { updateComplete: Promise<unknown> }
  await element.updateComplete
  const play = async (outcome: TokenOutcome) => {
    report.current?.(outcome)
    await element.updateComplete
  }
  return { element, probes, answers, play, net, store }
}

/** The startup screen showing, or `null` while the application is. */
const screen = (element: Element) =>
  element.querySelector('[data-startup]')?.getAttribute('data-startup') ?? null

/** Waits for a screen, or for the application (`'app'`). */
async function waitFor(element: Element, expected: string) {
  await waitUntil(
    () =>
      expected === 'app' ? element.querySelector('wa-page') !== null : screen(element) === expected,
    `never showed ${expected}; showed ${screen(element) ?? 'the app'}`,
  )
}

/** A browser that signed out before: a local-only project nobody's account put here. */
async function legacyStore(): Promise<LocalProjectDependencies> {
  const store = isolatedProjectStore()
  await store.cache().addLocalProject({
    dbName: 'project_local_1',
    name: 'Workshop',
    createdAt: '2026-10-01T00:00:00.000Z',
  })
  return store
}

beforeEach(() => {
  window.location.hash = '#/devices'
})

afterEach(async () => {
  window.location.hash = ''
  await destroyProjectStores()
})

describe('a browser that has never signed in', () => {
  it('online, shows the sign-in screen and nothing else, with focus on the first method', async () => {
    const { element } = await mount({ outcome: { kind: 'signed-out' } })
    await waitFor(element, 'sign-in')

    expect(element.querySelector('wa-page')).toBeNull()
    // Centred in the viewport by Web Awesome's companion utilities, not by app.css.
    const gate = getComputedStyle(element.querySelector('[data-startup]') as Element)
    expect([gate.alignItems, gate.justifyContent]).toEqual(['center', 'center'])
    expect(element.querySelector('[data-google-sign-in]')).not.toBeNull()
    // The privacy notice stays reachable for anybody deciding whether to sign in.
    expect(element.querySelector('a[href$="/privacy"]')).not.toBeNull()
    await waitUntil(
      () => document.activeElement === element.querySelector('[data-google-sign-in]'),
      'focus did not land on the first sign-in method',
    )
  })

  it('offline, asks to sign in once while online, and moves on when the API answers', async () => {
    const { element, answers, probes } = await mount({
      probe: { kind: 'unreachable' },
      outcome: { kind: 'unreachable', tokenStored: false },
      online: false,
    })
    await waitFor(element, 'sign-in-once')

    // Still nothing: the retry says so in the screen's status region.
    ;(element.querySelector('[data-gate-retry]') as HTMLElement).click()
    await waitUntil(
      () => element.querySelector('[data-gate-status]')?.textContent?.includes('still') === true,
      'the retry said nothing',
    )

    answers.probe = METHODS
    ;(element.querySelector('[data-gate-retry]') as HTMLElement).click()
    await waitFor(element, 'sign-in')
    expect(probes).toHaveBeenCalledTimes(3)
  })

  it('is still unknown once the first run has adopted the empty catalogue', async () => {
    // C-R7 adopts `project_local` on a fresh device and writes its `project` document. That is
    // the application's doing, not data anybody made, so it must not open the browser.
    const store = isolatedProjectStore()
    await store.database('project_local').put({ _id: 'project', type: 'project', name: '' })
    await store.cache().addLocalProject({
      dbName: 'project_local',
      name: '',
      createdAt: '2026-10-01T00:00:00.000Z',
    })
    const { element } = await mount({ store, probe: { kind: 'unreachable' }, online: false })
    await waitFor(element, 'sign-in-once')
  })

  it('asks again by itself when the network comes back', async () => {
    const { element, answers, net } = await mount({
      probe: { kind: 'unreachable' },
      online: false,
    })
    await waitFor(element, 'sign-in-once')

    answers.probe = METHODS
    net.go(true)
    await waitFor(element, 'sign-in')
  })

  it('opens once a Google or GitHub return completes, whatever the probe said first', async () => {
    const { element, play } = await mount({})
    await waitFor(element, 'sign-in')

    await play({ kind: 'refreshed', expiresIn: 300 })
    await waitFor(element, 'app')
  })

  it('swaps the methods for a retry while the sign-in service is busy (429)', async () => {
    const { element } = await mount({ probe: { kind: 'busy' }, outcome: { kind: 'signed-out' } })
    await waitFor(element, 'sign-in')

    expect(element.querySelector('[data-google-sign-in]')).toBeNull()
    expect(element.querySelector('[data-gate-retry]')).not.toBeNull()
  })

  it('names the reason, with no retry, when the server refuses sign-in for good', async () => {
    const { element } = await mount({
      probe: { kind: 'unavailable', status: 403 },
      outcome: { kind: 'signed-out' },
    })
    await waitFor(element, 'sign-in')

    expect(element.querySelector('[data-sign-in-unavailable]')?.textContent).toContain('403')
    expect(element.querySelector('[data-gate-retry]')).toBeNull()
    expect(element.querySelector('[data-google-sign-in]')).toBeNull()
    await waitUntil(
      () => document.activeElement === element.querySelector('[data-gate-heading]'),
      'focus did not land on the heading',
    )
  })

  it('moves focus to the methods when a busy service lets sign-in through', async () => {
    const { element, answers } = await mount({
      probe: { kind: 'busy' },
      outcome: { kind: 'signed-out' },
    })
    await waitFor(element, 'sign-in')
    answers.probe = METHODS
    ;(element.querySelector('[data-gate-retry]') as HTMLElement).click()

    await waitUntil(
      () => document.activeElement === element.querySelector('[data-google-sign-in]'),
      'focus did not move to the first method',
    )
    expect(element.querySelector('[data-gate-status]')).toBeNull()
  })

  it('opens ungated on a deployment with no sign-in method (404)', async () => {
    const { element } = await mount({ probe: { kind: 'no-sign-in' } })
    await waitFor(element, 'app')
    expect(element.querySelector('[data-sign-in-pending]')).toBeNull()
  })
})

describe('a browser that knows its user', () => {
  it('opens offline with an expired token, says sign-in is pending, and names the user', async () => {
    const { element } = await mount({
      token: refreshToken(false, 'ada@example.com'),
      probe: { kind: 'unreachable' },
      outcome: { kind: 'unreachable', tokenStored: false },
      online: false,
    })
    // Open at once: the facts alone decide, before any answer.
    expect(element.querySelector('wa-page')).not.toBeNull()
    await waitUntil(
      () => element.querySelector('[data-sign-in-pending]') !== null,
      'no "Sign-in pending"',
    )

    expect(element.querySelector('[data-offline]')).not.toBeNull()
    expect(element.querySelector('[data-user-email]')?.textContent).toContain('ada@example.com')
    // The phone's drawer says whose data this is too.
    expect(element.querySelector('[data-nav-email]')?.textContent).toContain('ada@example.com')
    expect(element.querySelector('[data-status-announcement]')?.textContent).toContain(
      'Sign-in pending',
    )
  })

  it('opens offline with a valid token as plain offline, with no pending notice', async () => {
    const { element, probes } = await mount({
      token: refreshToken(true),
      outcome: { kind: 'unreachable', tokenStored: true },
      online: false,
    })
    await element.updateComplete
    await waitUntil(() => element.querySelector('[data-offline]') !== null, 'not offline')

    expect(element.querySelector('[data-sign-in-pending]')).toBeNull()
    // The refresh answer is the reachability check for a valid token: no probe.
    expect(probes).not.toHaveBeenCalled()
  })

  it('goes straight to the sign-in screen online with an expired token', async () => {
    const { element } = await mount({
      token: refreshToken(false),
      outcome: { kind: 'signed-out' },
    })
    await waitFor(element, 'sign-in')
  })

  it('shows the sign-in screen when the server ended the session at startup, keeping local data', async () => {
    const store = isolatedProjectStore()
    await store.cache().addLocalProject({
      dbName: 'project_local_1',
      name: 'Ada’s house',
      account: 'google|ada',
      createdAt: '2026-10-01T00:00:00.000Z',
    })
    const { element } = await mount({
      token: refreshToken(true),
      outcome: { kind: 'ended' },
      store,
    })
    await waitFor(element, 'sign-in')

    expect((await store.cache().readLocalProjects()).map((entry) => entry.name)).toEqual([
      'Ada’s house',
    ])
  })

  it('never pulls the view away mid-session: an ended session is a notice', async () => {
    const { element, play } = await mount({
      token: refreshToken(true),
      outcome: { kind: 'refreshed', expiresIn: 300 },
    })
    await waitFor(element, 'app')
    // Mid-session: the first answer is in (Sign out is offered only to a session).
    await waitUntil(() => element.querySelector('[data-sign-out]') !== null, 'never signed in')

    await play({ kind: 'ended' })
    await waitUntil(() => element.querySelector('[data-session-ended]') !== null, 'no notice')
    expect(screen(element)).toBeNull()
    expect(window.location.hash).toBe('#/devices')
    expect(element.querySelector('[data-session-ended-sign-in]')).not.toBeNull()
  })

  it('prompts rather than blocks when the sign-in service is busy', async () => {
    const { element } = await mount({
      token: refreshToken(false),
      probe: { kind: 'busy' },
      outcome: { kind: 'signed-out' },
    })
    await waitUntil(() => element.querySelector('[data-sign-in-prompt]') !== null, 'no prompt')
    expect(screen(element)).toBeNull()
  })

  it('opens with a notice when the server refuses sign-in for good', async () => {
    const { element } = await mount({
      token: refreshToken(false),
      probe: { kind: 'unavailable', status: 403 },
      outcome: { kind: 'signed-out' },
    })
    await waitUntil(() => element.querySelector('[data-sign-in-unavailable]') !== null, 'no notice')
    expect(screen(element)).toBeNull()
    expect(element.querySelector('[data-sign-in-prompt]')).toBeNull()
  })
})

describe('another person signing in', () => {
  it("never labels the new session with the stored token's address", async () => {
    // Ada's session ran out; Bea signs in on the same browser. Until Bea's profile arrives the
    // header knows no address for the session, and it must not borrow Ada's.
    const { element, play } = await mount({
      token: refreshToken(false, 'ada@example.com'),
      outcome: { kind: 'signed-out' },
    })
    await waitFor(element, 'sign-in')

    await play({ kind: 'refreshed', expiresIn: 3600 })
    await waitUntil(() => screen(element) === null, 'still gated')

    expect(element.querySelector('[data-user-email]')?.textContent ?? '').not.toContain('ada@')
    expect(element.querySelector('[data-nav-email]')?.textContent ?? '').not.toContain('ada@')
  })
})

describe('a probe overtaken by a session', () => {
  it('leaves the app open, with the notice, when that session ends before the probe answers', async () => {
    // A fresh browser back from Google: the handoff exchange signs it in while the methods probe
    // asked at boot is still out, and then the server ends that session. The late probe answers
    // a question nobody is asking any more; the ended session is a notice, not the gate.
    let release = () => {}
    const probeHeld = new Promise<void>((resolve) => {
      release = resolve
    })
    const { element, play, probes } = await mount({ probeHeld })
    await play({ kind: 'refreshed', expiresIn: 300 })
    await waitUntil(() => element.querySelector('[data-sign-out]') !== null, 'never signed in')

    await play({ kind: 'ended' })
    release()
    // The probe's own answer, then whatever the shell made of it.
    await probes.mock.results[0]?.value
    await later(undefined)
    await element.updateComplete

    expect(screen(element)).toBeNull()
    expect(element.querySelector('[data-session-ended]')).not.toBeNull()
  })
})

describe('a shell reattached while it boots', () => {
  it('keeps the newer boot: an older one finishing late installs nothing', async () => {
    // The first boot's read is slow and finds nothing; the shell is moved meanwhile, and the
    // second boot finds a valid token and is signed in. The first read lands last.
    let release = () => {}
    const slow = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined)
    })
    const before = document.querySelectorAll('app-shell').length
    // Not awaited: mounting waits for the first boot, which is the one held.
    const mounting = mount({
      tokenReads: [() => slow, async () => refreshToken(true)],
      outcome: { kind: 'refreshed', expiresIn: 300 },
    })
    // This test's shell is the newest: earlier tests' fixtures are still in the document.
    await waitUntil(() => document.querySelectorAll('app-shell').length > before, 'never mounted')
    const element = [...document.querySelectorAll('app-shell')].at(-1) as HTMLElement
    const parent = element.parentElement as HTMLElement
    parent.removeChild(element)
    parent.appendChild(element)
    await waitUntil(() => element.querySelector('[data-sign-out]') !== null, 'never signed in')

    release()
    const { probes } = await mounting
    await later(undefined)

    expect(screen(element)).toBeNull()
    expect(element.querySelector('[data-sign-out]')).not.toBeNull()
    // The stale boot found no token: had it run on, it would have asked the API.
    expect(probes).not.toHaveBeenCalled()
  })
})

describe('a browser whose storage cannot open', () => {
  it('still decides, as a browser that knows nobody', async () => {
    // Opening a PouchDB throws synchronously where IndexedDB is unusable (some private modes).
    const unusable = () => {
      throw new Error('IndexedDB is not available')
    }
    const store = { ...isolatedProjectStore(), cache: unusable, database: unusable }
    const { element } = await mount({ store, probe: { kind: 'unreachable' }, online: false })
    await waitFor(element, 'sign-in-once')
  })
})

describe('legacy local data from signed-out use', () => {
  it('opens online with a sign-in prompt', async () => {
    const { element } = await mount({ store: await legacyStore(), outcome: { kind: 'signed-out' } })
    await waitUntil(() => element.querySelector('[data-sign-in-prompt]') !== null, 'no prompt')
    expect(screen(element)).toBeNull()
  })

  it('opens with a sign-in prompt, not the busy screen, while the sign-in service is busy (429)', async () => {
    // ADR 0024: a 429 blocks only a browser with no known user and no legacy data.
    const { element } = await mount({ store: await legacyStore(), probe: { kind: 'busy' } })
    await waitUntil(() => element.querySelector('[data-sign-in-prompt]') !== null, 'no prompt')
    expect(screen(element)).toBeNull()
  })

  it('opens offline with sign-in pending', async () => {
    const { element } = await mount({
      store: await legacyStore(),
      probe: { kind: 'unreachable' },
      online: false,
    })
    await waitUntil(
      () => element.querySelector('[data-sign-in-pending]') !== null,
      'no "Sign-in pending"',
    )
  })
})
