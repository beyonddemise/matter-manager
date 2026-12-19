import '@awesome.me/webawesome-pro/dist/components/button/button.js'
import '@awesome.me/webawesome-pro/dist/components/callout/callout.js'
import '@awesome.me/webawesome-pro/dist/components/card/card.js'
import '@awesome.me/webawesome-pro/dist/components/icon/icon.js'
import '@awesome.me/webawesome-pro/dist/components/tag/tag.js'
import { fixture, html, waitUntil } from '@open-wc/testing-helpers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Plan } from '../../src/domain/plan.js'
import type { Account } from '../../src/ui/account-state.js'
import type {
  Billing,
  BillingActions,
  BillingReturn,
  SessionOutcome,
  UndoOutcome,
} from '../../src/ui/billing.js'
import { activateLocale } from '../../src/ui/i18n/localization.js'
import type { PlanMatrix } from '../../src/ui/plans.js'
import type { SessionState } from '../../src/ui/session.js'
import type { MethodsOutcome, SignInMethodsApi } from '../../src/ui/sign-in-methods.js'
import { renderPlanComparison } from '../../src/ui/upgrade-dialog.js'
import type { AccountView } from '../../src/ui/views/account.js'
import '../../src/ui/views/account.js'
import { shownDay } from './support/dates.js'

/**
 * The account page's billing (#263, phase 2): Subscribe and Manage billing, the next billing
 * date and the cancellation, every Stripe answer the page can be given, and the return from
 * Checkout. The redirect is a stub: a test must never navigate the runner away.
 */

const methods: MethodsOutcome = {
  kind: 'methods',
  methods: { google: true, github: false, email: false, passkeys: [] },
}

const api: SignInMethodsApi = {
  read: async () => methods,
  add: async () => ({ kind: 'dismissed' }),
  rename: async () => ({ kind: 'done' }),
  remove: async () => ({ kind: 'done' }),
}

const CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_1'
const PORTAL_URL = 'https://billing.stripe.com/p/session/test_1'
const FLOW_URL = 'https://billing.stripe.com/p/session/flow_1'

/** Billing actions answering each call as given, recording each call. */
function actions(
  checkout: SessionOutcome = { kind: 'redirect', url: CHECKOUT_URL },
  portal: SessionOutcome = { kind: 'redirect', url: PORTAL_URL },
  change: SessionOutcome = { kind: 'redirect', url: FLOW_URL },
  undo: UndoOutcome = { kind: 'done' },
) {
  return {
    checkout: vi.fn(async (_plan: Plan) => checkout),
    portal: vi.fn(async () => portal),
    change: vi.fn(async (_plan: Plan) => change),
    undo: vi.fn(async () => undo),
  } satisfies BillingActions
}

interface Options {
  readonly plan?: Plan
  readonly offer?: readonly Plan[]
  readonly billing?: Billing
  readonly actions?: BillingActions
  readonly online?: boolean
  readonly session?: SessionState
  readonly billingReturn?: BillingReturn
  readonly accountState?: Account
  readonly matrix?: PlanMatrix
}

async function account(options: Options = {}) {
  const redirect = vi.fn()
  const el = (await fixture(html`<account-view
    .api=${api}
    .passkeySupport=${() => false}
    email="ada@example.org"
    plan=${options.plan ?? 'free'}
    .offer=${options.offer}
    .billing=${options.billing}
    .billingActions=${options.actions ?? actions()}
    .redirect=${redirect}
    .online=${options.online ?? true}
    .session=${options.session ?? 'signed-in'}
    .billingReturn=${options.billingReturn}
    .accountState=${options.accountState}
    .loadPlans=${
      options.matrix === undefined
        ? undefined
        : async (onMatrix: (matrix: PlanMatrix) => void) => onMatrix(options.matrix as PlanMatrix)
    }
  ></account-view>`)) as AccountView
  await waitUntil(
    () => el.querySelector('[data-provider], [data-signed-out]') !== null,
    'the view never loaded',
  )
  return { el, redirect }
}

const text = (element: Element | null | undefined): string =>
  element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

const buttons = (el: Element, selector: string): HTMLElement[] => [
  ...el.querySelectorAll<HTMLElement>(selector),
]

afterEach(async () => {
  await activateLocale('en')
})

describe('subscribing', () => {
  it('offers each plan for sale above the account’s, the next one loudest', async () => {
    const { el } = await account({ plan: 'free', offer: ['home', 'pro'] })
    const subscribe = buttons(el, '[data-subscribe]')
    expect(subscribe.map((b) => b.getAttribute('data-subscribe'))).toEqual(['home', 'pro'])
    expect(subscribe.map(text)).toEqual(['Subscribe to Home', 'Subscribe to Pro'])
    expect(subscribe.map((b) => b.getAttribute('appearance'))).toEqual(['accent', 'outlined'])
    expect(el.querySelector('[data-manage-billing]')).toBeNull()
  })

  it('offers only what the deployment sells, and nothing at or below the plan', async () => {
    const { el } = await account({ plan: 'home', offer: ['home', 'pro'] })
    expect(buttons(el, '[data-subscribe]').map((b) => b.getAttribute('data-subscribe'))).toEqual([
      'pro',
    ])
  })

  it('starts a Checkout and sends the browser to the page it answers', async () => {
    const billing = actions()
    const { el, redirect } = await account({ offer: ['home', 'pro'], actions: billing })
    ;(el.querySelector('[data-subscribe="pro"]') as HTMLElement).click()
    await waitUntil(() => redirect.mock.calls.length === 1, 'never redirected')
    expect(billing.checkout).toHaveBeenCalledWith('pro')
    expect(redirect).toHaveBeenCalledWith(CHECKOUT_URL)
  })

  it('ignores a second press while the first is on its way', async () => {
    let answer: (outcome: SessionOutcome) => void = () => {}
    const checkout = vi.fn(
      () =>
        new Promise<SessionOutcome>((resolve) => {
          answer = resolve
        }),
    )
    const { el, redirect } = await account({
      offer: ['pro'],
      actions: { ...actions(), checkout, portal: async () => ({ kind: 'unavailable' }) },
    })
    const press = el.querySelector('[data-subscribe="pro"]') as HTMLElement
    press.click()
    press.click()
    await el.updateComplete
    expect(checkout).toHaveBeenCalledTimes(1)
    expect(press.hasAttribute('disabled')).toBe(true)
    answer({ kind: 'redirect', url: CHECKOUT_URL })
    await waitUntil(() => redirect.mock.calls.length === 1)
  })

  it('shows nothing to buy when the deployment sells nothing (a 404) or was never heard', async () => {
    for (const offer of [[], undefined]) {
      const { el } = await account(offer === undefined ? {} : { offer })
      expect(el.querySelector('[data-subscribe]')).toBeNull()
      expect(el.querySelector('[data-manage-billing]')).toBeNull()
      // As before billing existed: no error either.
      expect(el.querySelector('[data-billing-problem]')).toBeNull()
    }
  })

  it('shows nothing to buy when signed out', async () => {
    const { el } = await account({ offer: ['pro'], session: 'signed-out' })
    expect(el.querySelector('[data-subscribe]')).toBeNull()
  })
})

describe('an account with a subscription', () => {
  const ACTIVE: Billing = {
    status: 'active',
    currentPeriodEnd: '2026-12-24T12:00:00Z',
    cancelAtPeriodEnd: false,
  }

  it('says the next billing date and offers Manage billing, not a second Checkout', async () => {
    const { el } = await account({ plan: 'home', offer: ['home', 'pro'], billing: ACTIVE })
    expect(text(el.querySelector('[data-billing-next]'))).toBe(
      `Next billing date: ${shownDay('2026-12-24T12:00:00Z')}`,
    )
    expect(el.querySelector('[data-subscribe]')).toBeNull()
    const manage = el.querySelector('[data-manage-billing]') as HTMLElement
    expect(text(manage)).toBe('Manage billing')
    // The only action, so the one loud one.
    expect(manage.getAttribute('appearance')).toBe('accent')
  })

  it('says when a cancelled subscription ends instead of a billing date', async () => {
    const { el } = await account({
      plan: 'pro',
      offer: ['home', 'pro'],
      billing: { ...ACTIVE, cancelAtPeriodEnd: true },
    })
    expect(text(el.querySelector('[data-billing-ends]'))).toBe(
      `Your subscription ends on ${shownDay('2026-12-24T12:00:00Z')}.`,
    )
    expect(el.querySelector('[data-billing-next]')).toBeNull()
  })

  it('warns when the last payment did not go through', async () => {
    const { el } = await account({
      plan: 'pro',
      offer: ['pro'],
      billing: { ...ACTIVE, status: 'past_due' },
    })
    const warning = el.querySelector('wa-callout[data-billing-payment]')
    expect(warning?.getAttribute('variant')).toBe('warning')
    expect(text(warning)).toContain('Update your payment method under Manage billing')
    // While Stripe retries, the plan still holds: what happens if it is never paid (#429).
    expect(text(warning)).toContain(
      'If it stays unpaid, your plan ends and your projects on the server become read-only.',
    )
  })

  it('does not promise what an unpaid plan has already lost', async () => {
    const { el } = await account({
      plan: 'free',
      offer: ['pro'],
      billing: { ...ACTIVE, status: 'unpaid' },
    })
    const warning = el.querySelector('wa-callout[data-billing-payment]')
    expect(text(warning)).toContain('Update your payment method under Manage billing')
    expect(text(warning)).not.toContain('If it stays unpaid')
  })

  it('opens the portal and sends the browser there', async () => {
    const billing = actions()
    const { el, redirect } = await account({
      plan: 'home',
      offer: ['home', 'pro'],
      billing: ACTIVE,
      actions: billing,
    })
    ;(el.querySelector('[data-manage-billing]') as HTMLElement).click()
    await waitUntil(() => redirect.mock.calls.length === 1, 'never redirected')
    expect(billing.portal).toHaveBeenCalled()
    expect(redirect).toHaveBeenCalledWith(PORTAL_URL)
  })

  it('offers a new Checkout beside the portal once the subscription has ended', async () => {
    const { el } = await account({
      plan: 'free',
      offer: ['home', 'pro'],
      billing: { status: 'canceled', cancelAtPeriodEnd: false },
    })
    expect(buttons(el, '[data-subscribe]')).toHaveLength(2)
    expect(el.querySelector('[data-manage-billing]')?.getAttribute('appearance')).toBe('outlined')
    // An ended subscription has no next billing date.
    expect(el.querySelector('[data-billing-next]')).toBeNull()
  })

  it('names no past end date for a subscription that has already ended', async () => {
    // Stripe keeps `cancelAtPeriodEnd` set after the period it ended in.
    const { el } = await account({
      plan: 'free',
      offer: ['pro'],
      billing: {
        status: 'canceled',
        currentPeriodEnd: '2026-10-24T12:00:00Z',
        cancelAtPeriodEnd: true,
      },
    })
    expect(el.querySelector('[data-billing-ends]')).toBeNull()
    expect(el.querySelector('[data-billing-next]')).toBeNull()
  })

  it('gives the buttons back when Back restores the page from the bfcache', async () => {
    const { el, redirect } = await account({ plan: 'home', offer: ['pro'], billing: ACTIVE })
    ;(el.querySelector('[data-manage-billing]') as HTMLElement).click()
    await waitUntil(() => redirect.mock.calls.length === 1, 'never redirected')
    await el.updateComplete
    expect(el.querySelector('[data-manage-billing]')?.hasAttribute('disabled')).toBe(true)

    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    await el.updateComplete
    expect(el.querySelector('[data-manage-billing]')?.hasAttribute('disabled')).toBe(false)
  })

  it('shows no portal on a deployment that no longer sells anything', async () => {
    const { el } = await account({ plan: 'pro', offer: [], billing: ACTIVE })
    expect(el.querySelector('[data-manage-billing]')).toBeNull()
  })
})

describe('what Stripe’s answers say', () => {
  it.each([
    [
      { kind: 'already-subscribed' },
      'You already have a subscription. Change it under Manage billing.',
    ],
    [
      { kind: 'complimentary' },
      'Your plan is complimentary, so there is nothing to pay. To change it, please contact us.',
    ],
    [{ kind: 'rate-limited' }, 'Too many attempts. Please wait a minute and try again.'],
    [{ kind: 'unavailable' }, 'Billing could not be reached. Please try again.'],
    [{ kind: 'not-offered' }, 'Billing could not be reached. Please try again.'],
    [{ kind: 'signed-out' }, 'Your session has ended. Please sign in again.'],
  ] satisfies [SessionOutcome, string][])(
    '%j: says so inline, in the live region',
    async (outcome, words) => {
      const { el, redirect } = await account({ offer: ['pro'], actions: actions(outcome) })
      ;(el.querySelector('[data-subscribe="pro"]') as HTMLElement).click()
      await waitUntil(() => el.querySelector('[data-billing-problem]') !== null, 'no problem shown')
      const problem = el.querySelector('[data-billing-problem]') as HTMLElement
      expect(problem.closest('[role="status"]')).not.toBeNull()
      expect(text(problem)).toBe(words)
      expect(redirect).not.toHaveBeenCalled()
      // The button is usable again, and focus is not lost to the page.
      await waitUntil(() => !el.querySelector('[data-subscribe="pro"]')?.hasAttribute('disabled'))
    },
  )

  it('keeps saying why when the refused plan’s offer goes away behind it', async () => {
    const { el } = await account({ offer: ['pro'], actions: actions({ kind: 'not-offered' }) })
    ;(el.querySelector('[data-subscribe="pro"]') as HTMLElement).click()
    await waitUntil(() => el.querySelector('[data-billing-problem]') !== null, 'no problem shown')
    // The shell reloads the offer on `not-offered`; this deployment now sells nothing.
    el.offer = []
    await el.updateComplete
    expect(el.querySelector('[data-subscribe]')).toBeNull()
    expect(text(el.querySelector('[data-billing-problem]'))).toBe(
      'Billing could not be reached. Please try again.',
    )
  })

  it('does not open a Stripe page that answers after the session ended', async () => {
    let answer: (outcome: SessionOutcome) => void = () => {}
    const { el, redirect } = await account({
      plan: 'pro',
      offer: ['pro'],
      billing: { status: 'active', cancelAtPeriodEnd: false },
      actions: {
        ...actions(),
        checkout: async () => ({ kind: 'unavailable' }),
        portal: () =>
          new Promise<SessionOutcome>((resolve) => {
            answer = resolve
          }),
      },
    })
    ;(el.querySelector('[data-manage-billing]') as HTMLElement).click()
    await el.updateComplete
    el.session = 'signed-out'
    await el.updateComplete
    answer({ kind: 'redirect', url: PORTAL_URL })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(redirect).not.toHaveBeenCalled()
  })

  it('does not let a stale answer unblock a newer request', async () => {
    const answers: Array<(outcome: SessionOutcome) => void> = []
    const portal = vi.fn(
      () =>
        new Promise<SessionOutcome>((resolve) => {
          answers.push(resolve)
        }),
    )
    const { el, redirect } = await account({
      plan: 'pro',
      offer: ['pro'],
      billing: { status: 'active', cancelAtPeriodEnd: false },
      actions: { ...actions(), checkout: async () => ({ kind: 'unavailable' }), portal },
    })
    const manage = () => el.querySelector('[data-manage-billing]') as HTMLElement
    manage().click() // A, for the session about to end
    await el.updateComplete
    el.session = 'signed-out'
    await el.updateComplete
    el.session = 'signed-in'
    await el.updateComplete
    manage().click() // B, the new session's
    await el.updateComplete
    expect(portal).toHaveBeenCalledTimes(2)

    answers[0]?.({ kind: 'redirect', url: PORTAL_URL }) // A answers, stale
    await new Promise((resolve) => setTimeout(resolve, 50))
    await el.updateComplete
    // B is still on its way: the buttons stay disabled and a press starts nothing.
    expect(manage().hasAttribute('disabled')).toBe(true)
    manage().click()
    await el.updateComplete
    expect(portal).toHaveBeenCalledTimes(2)
    expect(redirect).not.toHaveBeenCalled()

    answers[1]?.({ kind: 'redirect', url: PORTAL_URL })
    await waitUntil(() => redirect.mock.calls.length === 1, 'B never redirected')
  })

  it('says there is nothing to manage when the portal finds no billing account', async () => {
    const { el } = await account({
      plan: 'pro',
      offer: ['pro'],
      billing: { status: 'canceled', cancelAtPeriodEnd: false },
      actions: actions(undefined, { kind: 'no-billing-account' }),
    })
    ;(el.querySelector('[data-manage-billing]') as HTMLElement).click()
    await waitUntil(() => el.querySelector('[data-billing-problem]') !== null)
    expect(text(el.querySelector('[data-billing-problem]'))).toBe(
      'There is no subscription to manage yet.',
    )
  })
})

describe('offline', () => {
  it('keeps the actions in view but disabled, and says why', async () => {
    const { el } = await account({ offer: ['home', 'pro'], online: false })
    const subscribe = buttons(el, '[data-subscribe]')
    expect(subscribe).toHaveLength(2)
    expect(subscribe.every((b) => b.hasAttribute('disabled'))).toBe(true)
    expect(text(el.querySelector('[data-billing-offline]'))).toBe('Needs a connection')
  })

  it('disables the actions while the session is merely held', async () => {
    const { el } = await account({ offer: ['pro'], session: 'offline-held' })
    expect(el.querySelector('[data-subscribe="pro"]')?.hasAttribute('disabled')).toBe(true)
  })
})

describe('the return from Checkout', () => {
  it('thanks the reader and says the plan follows once Stripe confirms', async () => {
    const { el } = await account({
      billingReturn: { flow: 'checkout', how: 'success' },
      offer: ['pro'],
    })
    const note = el.querySelector('wa-callout[data-checkout-return]')
    expect(note?.getAttribute('variant')).toBe('success')
    expect(text(note)).toBe(
      'Thank you. Your plan changes as soon as Stripe confirms the payment, usually within a minute.',
    )
  })

  it('says a cancelled Checkout charged nothing', async () => {
    const { el } = await account({
      billingReturn: { flow: 'checkout', how: 'cancel' },
      offer: ['pro'],
    })
    expect(text(el.querySelector('[data-checkout-return]'))).toBe(
      'Checkout was cancelled. Nothing was charged.',
    )
  })
})

describe('in German', () => {
  it('speaks formally', async () => {
    await activateLocale('de')
    const { el } = await account({
      plan: 'home',
      offer: ['home', 'pro'],
      billing: {
        status: 'active',
        currentPeriodEnd: '2026-12-24T12:00:00Z',
        cancelAtPeriodEnd: true,
      },
    })
    expect(text(el.querySelector('[data-manage-billing]'))).toBe('Abrechnung verwalten')
    expect(text(el.querySelector('[data-billing-ends]'))).toBe(
      `Ihr Abonnement endet am ${shownDay('2026-12-24T12:00:00Z', 'de')}.`,
    )
  })

  it('names each plan to subscribe to', async () => {
    await activateLocale('de')
    const { el } = await account({ plan: 'free', offer: ['home', 'pro'] })
    expect(buttons(el, '[data-subscribe]').map(text)).toEqual(['Home abonnieren', 'Pro abonnieren'])
  })
})

describe('a plan change ahead (#397)', () => {
  /** A Pro subscription Stripe has scheduled to change at the end of its period. */
  const changing = (plan: string): Billing => ({
    status: 'active',
    currentPeriodEnd: '2027-01-15T12:00:00Z',
    cancelAtPeriodEnd: plan === 'free',
    pendingChange: { plan, at: '2027-01-15T12:00:00Z' },
  })

  it('names the day and the plan, and where to choose what stays writable', async () => {
    const { el } = await account({ plan: 'pro', offer: ['home', 'pro'], billing: changing('home') })
    const notice = el.querySelector('wa-callout[data-plan-change]')
    expect(notice?.getAttribute('variant')).toBe('warning')
    expect(text(notice)).toBe(
      `On ${shownDay('2027-01-15T12:00:00Z')} your plan changes to Home. Choose on the Projects page which projects stay writable; those over the new plan’s limit become read-only then. Read-only projects are archived 30 days later, and deleted 90 days after that.`,
    )
  })

  it('tells a change to Free that server projects become read-only, and how to keep them', async () => {
    const { el } = await account({
      plan: 'home',
      offer: ['home', 'pro'],
      billing: changing('free'),
    })
    expect(text(el.querySelector('[data-plan-change]'))).toBe(
      `On ${shownDay('2027-01-15T12:00:00Z')} your plan changes to Free. Your projects on the server become read-only then. Read-only projects are archived 30 days later, and deleted 90 days after that. On the Projects page, keep one on this device, or export the others.`,
    )
  })

  it('says nothing while no change is scheduled', async () => {
    const { el } = await account({
      plan: 'pro',
      offer: ['pro'],
      billing: {
        status: 'active',
        currentPeriodEnd: '2027-01-15T12:00:00Z',
        cancelAtPeriodEnd: false,
      },
    })
    expect(el.querySelector('[data-plan-change]')).toBeNull()
  })

  it('says it in German, formally', async () => {
    await activateLocale('de')
    const { el } = await account({ plan: 'pro', offer: ['home', 'pro'], billing: changing('home') })
    expect(text(el.querySelector('[data-plan-change]'))).toBe(
      `Am ${shownDay('2027-01-15T12:00:00Z', 'de')} wechselt Ihr Tarif zu Home. Wählen Sie auf der Seite Projekte, welche Projekte bearbeitbar bleiben; die über dem Limit des neuen Tarifs werden dann schreibgeschützt. Schreibgeschützte Projekte werden 30 Tage später archiviert und 90 Tage danach gelöscht.`,
    )
  })
})

describe('the account state (#432)', () => {
  /** When the paid period ends and Stripe charges next, as the fixtures' backend says. */
  const AT = '2027-01-14T00:00:00Z'
  /** Nine euros, as Stripe states it: minor units, lowercase code. */
  const NINE_EUROS = { amount: 900, currency: 'eur', at: AT }
  const ACTIVE: Billing = { status: 'active', currentPeriodEnd: AT, cancelAtPeriodEnd: false }

  /** The backend's own matrix fixture, its price row named as the backend names it. */
  const MATRIX: PlanMatrix = {
    free: { Projects: 1, Price: 'Free forever' },
    home: { Projects: 3, Price: '€9 per month' },
    pro: { Projects: 'Unlimited*', Price: '€19 per month' },
  }

  interface Scenario {
    readonly name: string
    readonly plan: Plan
    readonly accountState: Account
    readonly billing?: Billing
    /** What the Plan card leads with, in English and in German. */
    readonly headline: readonly [string, string]
    /** The payment line under it, or `null` when there must be none. */
    readonly payment: readonly [string, string] | null
    /** The plans offered to buy, as their buttons read in English. */
    readonly buys: readonly string[]
    /** Whether Manage billing is offered. */
    readonly manages: boolean
    /** Whether the plan-change warning shows. */
    readonly warns: boolean
    /** What the comparison's price row says in the account's own column. */
    readonly price: string
  }

  const SCENARIOS: readonly Scenario[] = [
    {
      name: 'free',
      plan: 'free',
      accountState: { state: 'free', plan: 'free' },
      headline: ['Free plan', 'Tarif Kostenlos'],
      payment: null,
      buys: ['Upgrade to Home', 'Upgrade to Pro'],
      manages: false,
      warns: false,
      price: 'Free forever',
    },
    {
      name: 'renewing shows the next payment',
      plan: 'home',
      accountState: { state: 'renewing', plan: 'home', nextPayment: NINE_EUROS, periodEnd: AT },
      billing: ACTIVE,
      headline: ['Home', 'Home'],
      payment: [
        `Next payment €9.00 on ${shownDay(AT)}`,
        `Nächste Zahlung 9,00 € am ${shownDay(AT, 'de')}`,
      ],
      buys: [],
      manages: true,
      warns: false,
      price: '€9 per month',
    },
    {
      name: 'changing',
      plan: 'pro',
      accountState: {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'home', at: AT, kind: 'downgrade' },
        nextPayment: NINE_EUROS,
        periodEnd: AT,
      },
      billing: ACTIVE,
      headline: [
        `Pro until ${shownDay(AT)}, then Home`,
        `Pro bis ${shownDay(AT, 'de')}, danach Home`,
      ],
      payment: [
        `No further payment for Pro. From ${shownDay(AT)}: €9.00 per month.`,
        `Für Pro fällt keine weitere Zahlung an. Ab ${shownDay(AT, 'de')}: 9,00 € pro Monat.`,
      ],
      buys: [],
      manages: true,
      warns: true,
      price: '€19 per month',
    },
    {
      name: 'a cancellation',
      plan: 'home',
      accountState: {
        state: 'changing',
        plan: 'home',
        change: { plan: 'free', at: AT, kind: 'cancel' },
        periodEnd: AT,
      },
      billing: { ...ACTIVE, cancelAtPeriodEnd: true },
      headline: [
        `Home until ${shownDay(AT)}, then Free`,
        `Home bis ${shownDay(AT, 'de')}, danach Kostenlos`,
      ],
      payment: ['No further payment for Home.', 'Für Home fällt keine weitere Zahlung an.'],
      buys: [],
      manages: true,
      warns: true,
      price: '€9 per month',
    },
    {
      name: 'free extension',
      plan: 'home',
      accountState: {
        state: 'renewing',
        plan: 'home',
        freeUntil: '2027-04-30',
        nextPayment: { ...NINE_EUROS, at: '2027-04-30T00:00:00Z' },
        periodEnd: '2027-04-30T00:00:00Z',
      },
      billing: { ...ACTIVE, status: 'trialing' },
      headline: ['Home', 'Home'],
      // A UTC day, so the same words in every time zone.
      payment: [
        'Free until Apr 30, 2027, then €9.00 per month',
        'Kostenlos bis 30.04.2027, danach 9,00 € pro Monat',
      ],
      buys: [],
      manages: true,
      warns: false,
      price: '€9 per month',
    },
    {
      name: 'a cancellation during a free extension',
      plan: 'pro',
      accountState: {
        state: 'changing',
        plan: 'pro',
        freeUntil: '2027-04-30',
        change: { plan: 'free', at: '2027-04-30T00:00:00Z', kind: 'cancel' },
      },
      billing: { ...ACTIVE, status: 'trialing', cancelAtPeriodEnd: true },
      headline: [
        'Pro, free until Apr 30, 2027, then Free',
        'Pro, kostenlos bis 30.04.2027, danach Kostenlos',
      ],
      payment: ['No further payment for Pro.', 'Für Pro fällt keine weitere Zahlung an.'],
      buys: [],
      manages: true,
      warns: true,
      price: '€19 per month',
    },
    {
      name: 'complimentary',
      plan: 'pro',
      accountState: { state: 'complimentary', plan: 'pro' },
      headline: ['Pro · complimentary', 'Pro · kostenfrei'],
      payment: null,
      buys: [],
      manages: false,
      warns: false,
      price: 'Complimentary',
    },
    {
      name: 'complimentary ending',
      plan: 'pro',
      accountState: {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'free', at: '2027-02-15T00:00:00Z', kind: 'comp-end' },
        complimentary: { endsAt: '2027-02-15', endsTo: 'free' },
      },
      headline: [
        'Pro, complimentary until Feb 15, 2027, then Free',
        'Pro, kostenfrei bis 15.02.2027, danach Kostenlos',
      ],
      payment: null,
      buys: [],
      manages: false,
      warns: true,
      price: 'Complimentary',
    },
  ]

  /** The scenario's page, on a deployment selling Home and Pro, with the published matrix. */
  const page = (scenario: Scenario) =>
    account({
      plan: scenario.plan,
      offer: ['home', 'pro'],
      accountState: scenario.accountState,
      matrix: MATRIX,
      ...(scenario.billing === undefined ? {} : { billing: scenario.billing }),
    })

  describe.each(SCENARIOS)('$name', (scenario) => {
    it('leads the Plan card with the state, and says what is paid next', async () => {
      const { el } = await page(scenario)
      const state = el.querySelector('[data-account-state]')
      expect(state?.getAttribute('data-account-state')).toBe(scenario.accountState.state)
      expect(text(el.querySelector('[data-account-headline]'))).toBe(scenario.headline[0])
      const payment = el.querySelector('[data-account-payment]')
      if (scenario.payment === null) expect(payment).toBeNull()
      else expect(text(payment)).toBe(scenario.payment[0])
      // The state replaces the dates read from the subscription: one statement, not two.
      expect(el.querySelector('[data-billing-next], [data-billing-ends]')).toBeNull()
    })

    it('says it in German, formally, with the amount and days written the German way', async () => {
      await activateLocale('de')
      const { el } = await page(scenario)
      expect(text(el.querySelector('[data-account-headline]'))).toBe(scenario.headline[1])
      if (scenario.payment !== null)
        expect(text(el.querySelector('[data-account-payment]'))).toBe(scenario.payment[1])
    })

    it('offers only the actions the state allows', async () => {
      const { el } = await page(scenario)
      expect(buttons(el, '[data-subscribe]').map(text)).toEqual(scenario.buys)
      expect(el.querySelector('[data-manage-billing]') !== null).toBe(scenario.manages)
      expect(el.querySelector('[data-plan-change]') !== null).toBe(scenario.warns)
    })

    it('says in the comparison’s price row what the account pays for its plan', async () => {
      const { el } = await page(scenario)
      const cell = el.querySelector(
        `[data-plan-table] [data-row="Price"] [data-plan="${scenario.plan}"]`,
      )
      expect(text(cell)).toBe(scenario.price)
    })
  })

  it('states the change’s consequences and where to choose, as for a paid downgrade (#397)', async () => {
    const ending = SCENARIOS.find((scenario) => scenario.name === 'complimentary ending')
    const { el } = await page(ending as Scenario)
    expect(text(el.querySelector('[data-plan-change]'))).toBe(
      `On ${shownDay('2027-02-15T00:00:00Z')} your plan changes to Free. Your projects on the server become read-only then. Read-only projects are archived 30 days later, and deleted 90 days after that. On the Projects page, keep one on this device, or export the others.`,
    )
  })

  it('names German upgrade buttons formally', async () => {
    await activateLocale('de')
    const { el } = await page(SCENARIOS[0] as Scenario)
    expect(buttons(el, '[data-subscribe]').map(text)).toEqual([
      'Auf Home upgraden',
      'Auf Pro upgraden',
    ])
  })

  it('keeps warning of a failed payment alongside the state', async () => {
    const renewing = SCENARIOS[1] as Scenario
    const { el } = await page({ ...renewing, billing: { ...ACTIVE, status: 'past_due' } })
    expect(el.querySelector('[data-account-headline]')).not.toBeNull()
    expect(el.querySelector('wa-callout[data-billing-payment]')?.getAttribute('variant')).toBe(
      'warning',
    )
  })

  it('shows what it showed before when the backend sends no state', async () => {
    const { el } = await account({
      plan: 'home',
      offer: ['home', 'pro'],
      billing: ACTIVE,
      matrix: MATRIX,
    })
    expect(el.querySelector('[data-account-state]')).toBeNull()
    expect(text(el.querySelector('[data-billing-next]'))).toBe(`Next billing date: ${shownDay(AT)}`)
    expect(text(el.querySelector('[data-plan-table] [data-row="Price"] [data-plan="home"]'))).toBe(
      '€9 per month',
    )
  })

  it('subscribes from a free account with the press of Upgrade', async () => {
    const billing = actions()
    const { el, redirect } = await account({
      plan: 'free',
      offer: ['home', 'pro'],
      accountState: { state: 'free', plan: 'free' },
      actions: billing,
    })
    ;(el.querySelector('[data-subscribe="home"]') as HTMLElement).click()
    await waitUntil(() => redirect.mock.calls.length === 1, 'never redirected')
    expect(billing.checkout).toHaveBeenCalledWith('home')
  })
})

describe('the built-in comparison for a complimentary account (#432)', () => {
  /** The built-in tables, as a device that never heard the published matrix renders them. */
  const comparison = (complimentary: boolean) =>
    fixture(html`<div>${renderPlanComparison('pro', undefined, complimentary)}</div>`)

  it('says the account’s own plan is complimentary, and leaves the others’ prices', async () => {
    const el = await comparison(true)
    const price = (plan: Plan) =>
      text(el.querySelector(`[data-plan-table] [data-row="price"] [data-plan="${plan}"]`))
    expect(price('pro')).toBe('Complimentary')
    expect(price('home')).toBe('Subscription')
    expect(text(el.querySelector('[data-plan-card="pro"] [data-row="price"] dd'))).toBe(
      'Complimentary',
    )
  })

  it('states the subscription for a paying account', async () => {
    const el = await comparison(false)
    expect(text(el.querySelector('[data-plan-table] [data-row="price"] [data-plan="pro"]'))).toBe(
      'Subscription',
    )
  })
})

describe('changing the plan (#433)', () => {
  const AT = '2027-01-14T00:00:00Z'
  const ACTIVE: Billing = { status: 'active', currentPeriodEnd: AT, cancelAtPeriodEnd: false }
  const NINE_EUROS = { amount: 900, currency: 'eur', at: AT }
  const RENEWING_HOME: Account = {
    state: 'renewing',
    plan: 'home',
    nextPayment: NINE_EUROS,
    periodEnd: AT,
  }
  const RENEWING_PRO: Account = { ...RENEWING_HOME, plan: 'pro' }
  const DOWNGRADING: Account = {
    state: 'changing',
    plan: 'pro',
    change: { plan: 'home', at: AT, kind: 'downgrade' },
    nextPayment: NINE_EUROS,
    periodEnd: AT,
  }
  const CANCELLING: Account = {
    state: 'changing',
    plan: 'home',
    change: { plan: 'free', at: AT, kind: 'cancel' },
    periodEnd: AT,
  }

  /** A paying account's page, on a deployment selling Home and Pro. */
  const paying = (accountState: Account, over: Partial<Options> = {}) =>
    account({
      plan: accountState.plan,
      offer: ['home', 'pro'],
      billing:
        accountState.state === 'changing' && accountState.change?.kind === 'cancel'
          ? { ...ACTIVE, cancelAtPeriodEnd: true }
          : ACTIVE,
      accountState,
      ...over,
    })

  /** The Plan card's actions as they read, in page order. */
  const actionTexts = (el: Element) => buttons(el, '[data-billing] wa-button').map(text)

  it('offers a renewing Home account the upgrade, the cancellation and its invoices', async () => {
    const { el } = await paying(RENEWING_HOME)
    expect(actionTexts(el)).toEqual([
      'Upgrade to Pro',
      'Cancel subscription',
      'Payment method and invoices',
    ])
    // The upgrade is the one loud action; the cancellation is quiet.
    expect(el.querySelector('[data-change="pro"]')?.getAttribute('appearance')).toBe('accent')
    expect(el.querySelector('[data-change="free"]')?.getAttribute('appearance')).toBe('plain')
    expect(el.querySelector('[data-subscribe]')).toBeNull()
  })

  it('offers a renewing Pro account the change to Home, and no separate change to Free', async () => {
    const { el } = await paying(RENEWING_PRO)
    expect(actionTexts(el)).toEqual([
      'Change to Home',
      'Cancel subscription',
      'Payment method and invoices',
    ])
    expect(actionTexts(el)).not.toContain('Change to Free')
  })

  it.each([
    ['a downgrade', DOWNGRADING, 'Keep Pro'],
    ['a cancellation', CANCELLING, 'Keep Home'],
  ])('offers Keep and no upgrade while %s is scheduled', async (_, state, keep) => {
    const { el } = await paying(state)
    expect(actionTexts(el)).toEqual([keep, 'Payment method and invoices'])
    expect(el.querySelector('[data-keep-plan]')?.getAttribute('appearance')).toBe('accent')
    expect(el.querySelector('[data-change]')).toBeNull()
  })

  it.each([
    ['Upgrade to Pro', RENEWING_HOME, 'pro'],
    ['Change to Home', RENEWING_PRO, 'home'],
    ['Cancel subscription', RENEWING_HOME, 'free'],
  ] as const)('%s opens the Portal flow for exactly that change', async (_, state, plan) => {
    const billing = actions()
    const { el, redirect } = await paying(state, { actions: billing })
    ;(el.querySelector(`[data-change="${plan}"]`) as HTMLElement).click()
    await waitUntil(() => redirect.mock.calls.length === 1, 'never redirected')
    expect(billing.change).toHaveBeenCalledWith(plan)
    expect(billing.portal).not.toHaveBeenCalled()
    expect(redirect).toHaveBeenCalledWith(FLOW_URL)
  })

  it('opens the Portal home for the payment method and invoices', async () => {
    const billing = actions()
    const { el, redirect } = await paying(RENEWING_HOME, { actions: billing })
    ;(el.querySelector('[data-manage-billing]') as HTMLElement).click()
    await waitUntil(() => redirect.mock.calls.length === 1, 'never redirected')
    expect(billing.portal).toHaveBeenCalled()
    expect(redirect).toHaveBeenCalledWith(PORTAL_URL)
  })

  it('keeps the plan without leaving the page, says so, and puts focus on the next action', async () => {
    const billing = actions()
    const { el, redirect } = await paying(DOWNGRADING, { actions: billing })
    ;(el.querySelector('[data-keep-plan]') as HTMLElement).click()
    await waitUntil(() => billing.undo.mock.calls.length === 1, 'never kept')
    // The shell rereads the profile behind the answer; here it arrives as the next state.
    el.accountState = RENEWING_PRO
    await waitUntil(
      () => text(el.querySelector('p[role="status"]')) !== '',
      'the kept plan was never announced',
    )
    expect(text(el.querySelector('p[role="status"]'))).toBe(
      'Your plan stays Pro. The scheduled change was taken back.',
    )
    expect(redirect).not.toHaveBeenCalled()
    await waitUntil(
      () => document.activeElement === el.querySelector('[data-billing] wa-button'),
      'focus was not given back to an action',
    )
  })

  it.each<[string, SessionOutcome, string]>([
    [
      'change-pending',
      { kind: 'change-pending' },
      'A change to your plan is already scheduled. Press “Keep Home” first, then choose again.',
    ],
    [
      'same-plan',
      { kind: 'same-plan' },
      'Your account is already on this plan. The page now shows your current plan.',
    ],
    [
      'not-billable',
      { kind: 'not-billable' },
      'That plan cannot be chosen any more. The page now shows the plans on offer.',
    ],
    [
      'no-billing-account',
      { kind: 'no-billing-account' },
      'There is no subscription to manage yet.',
    ],
    [
      'complimentary',
      { kind: 'complimentary' },
      'Your plan is complimentary, so there is nothing to pay. To change it, please contact us.',
    ],
    [
      'rate-limited',
      { kind: 'rate-limited' },
      'Too many attempts. Please wait a minute and try again.',
    ],
    ['unavailable', { kind: 'unavailable' }, 'Billing could not be reached. Please try again.'],
  ])('says what a change refused with %s means', async (_, outcome, message) => {
    const { el, redirect } = await paying(RENEWING_HOME, {
      actions: actions(undefined, undefined, outcome),
    })
    ;(el.querySelector('[data-change="pro"]') as HTMLElement).click()
    await waitUntil(() => el.querySelector('[data-billing-problem]') !== null, 'nothing said')
    expect(text(el.querySelector('[data-billing-problem]'))).toBe(message)
    expect(redirect).not.toHaveBeenCalled()
  })

  it.each<[string, UndoOutcome, string]>([
    [
      'complimentary',
      { kind: 'complimentary' },
      'Your plan is complimentary, so there is nothing to pay. To change it, please contact us.',
    ],
    [
      'no-billing-account',
      { kind: 'no-billing-account' },
      'There is no subscription to manage yet.',
    ],
    [
      'rate-limited',
      { kind: 'rate-limited' },
      'Too many attempts. Please wait a minute and try again.',
    ],
    ['unavailable', { kind: 'unavailable' }, 'Billing could not be reached. Please try again.'],
  ])('says what a Keep refused with %s means', async (_, outcome, message) => {
    const { el } = await paying(CANCELLING, {
      actions: actions(undefined, undefined, undefined, outcome),
    })
    ;(el.querySelector('[data-keep-plan]') as HTMLElement).click()
    await waitUntil(() => el.querySelector('[data-billing-problem]') !== null, 'nothing said')
    expect(text(el.querySelector('[data-billing-problem]'))).toBe(message)
    expect(text(el.querySelector('p[role="status"]'))).toBe('')
  })

  it('disables every change offline, and says a connection is needed', async () => {
    const { el } = await paying(RENEWING_HOME, { online: false })
    const all = buttons(el, '[data-billing] wa-button')
    expect(all).toHaveLength(3)
    expect(all.every((button) => button.hasAttribute('disabled'))).toBe(true)
    expect(text(el.querySelector('[data-billing-offline]'))).toBe('Needs a connection')
  })

  it('disables Keep offline too', async () => {
    const { el } = await paying(DOWNGRADING, { online: false })
    expect(el.querySelector('[data-keep-plan]')?.hasAttribute('disabled')).toBe(true)
    expect(text(el.querySelector('[data-billing-offline]'))).toBe('Needs a connection')
  })

  it('leads with the payment method while a payment is due, and names it in the warning', async () => {
    const { el } = await paying(RENEWING_HOME, { billing: { ...ACTIVE, status: 'past_due' } })
    expect(actionTexts(el)).toEqual(['Payment method and invoices', 'Cancel subscription'])
    expect(el.querySelector('[data-manage-billing]')?.getAttribute('appearance')).toBe('accent')
    expect(text(el.querySelector('wa-callout[data-billing-payment]'))).toContain(
      'Update your payment method under Payment method and invoices.',
    )
  })

  it('says a change is being applied on the return from the Portal', async () => {
    const { el } = await paying(RENEWING_HOME, {
      billingReturn: { flow: 'change', how: 'success' },
    })
    const note = el.querySelector('wa-callout[data-change-return]')
    expect(note?.getAttribute('variant')).toBe('success')
    expect(text(note)).toBe(
      'Thank you. Your change is being applied and shows here as soon as Stripe confirms it, usually within a minute.',
    )
  })

  it('says quietly that nothing changed when the Portal was left without confirming', async () => {
    const { el } = await paying(RENEWING_HOME, { billingReturn: { flow: 'change', how: 'cancel' } })
    const note = el.querySelector('[data-change-return]')
    expect(note?.tagName).toBe('P')
    expect(text(note)).toBe('Your plan was not changed.')
  })

  describe('in German', () => {
    it('names each change formally', async () => {
      await activateLocale('de')
      const pro = await paying(RENEWING_PRO)
      expect(actionTexts(pro.el)).toEqual([
        'Zu Home wechseln',
        'Abonnement kündigen',
        'Zahlungsmethode und Rechnungen',
      ])
      const changing = await paying(DOWNGRADING)
      expect(actionTexts(changing.el)[0]).toBe('Pro behalten')
    })

    it('says a refused change formally', async () => {
      await activateLocale('de')
      const { el } = await paying(RENEWING_HOME, {
        actions: actions(undefined, undefined, { kind: 'change-pending' }),
      })
      ;(el.querySelector('[data-change="pro"]') as HTMLElement).click()
      await waitUntil(() => el.querySelector('[data-billing-problem]') !== null, 'nothing said')
      expect(text(el.querySelector('[data-billing-problem]'))).toBe(
        'Eine Änderung Ihres Tarifs ist bereits geplant. Klicken Sie zuerst auf „Home behalten“ und wählen Sie dann erneut.',
      )
    })
  })
})
