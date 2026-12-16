/**
 * The plans, as the page needs to read them.
 *
 * **How many projects a plan includes is not here.** The published plan matrix decides it, and
 * each account keeps the limit it was given (ADR 0020): the page reads both from `GET /profile`
 * (`projectLimit`, `planProjectLimit`) and never from a table of its own, so management can change
 * a limit without a release. `SYNCED_PLANS` and `withinLimit` mirror the backend's `PlanPolicy`,
 * because the page must predict what the service will answer rather than discover it from a
 * refused request. The service stays the authority; a drift here costs a disabled button that
 * should have been enabled (or the reverse, which the service then refuses), never a wrong write.
 * ADR 0009 forbids `plan === '…'`
 * anywhere outside this file: every question about a plan is a lookup in a table keyed by
 * {@link Plan}, so adding a fourth plan stops compiling until each table has an answer for it.
 *
 * @module
 */

/** The account tiers, matching the contract's `Profile.plan` enum. */
export type Plan = 'free' | 'home' | 'pro'

/**
 * Names this build still reads as a plan, and the plan each means (#384).
 *
 * The first paid plan was called `member` until it took its public name, `home`. Profiles cached
 * on devices, and a server not yet deployed, may still say `member`; read strictly, those
 * accounts would show as Free until the next profile fetch. Nothing here writes an alias back;
 * the one sent is {@link WIRE_PLANS}, for requests, until backend #105 is deployed. Remove an
 * entry once no server or cache can hold it.
 */
const PLAN_ALIASES = Object.freeze({
  member: 'home',
} as const satisfies Record<string, Plan>)

/**
 * TRANSITIONAL: the name a request body sends for a plan, where it differs from the plan's own.
 * Remove together with the read alias ({@link PLAN_ALIASES}) once backend #105 is deployed
 * (issue #384's last checkbox).
 *
 * Why: a push to main deploys this frontend at once, while production's backend may still be
 * the one before #105, which knows only `member`. #105 accepts `member` as a request alias, so
 * sending it works against both, and the rename can ship before the backend does. Every value
 * here must read back as its own plan through {@link readPlan}, or a profile reread after the
 * request would disagree with what was asked for.
 */
export const WIRE_PLANS = Object.freeze({
  home: 'member',
} as const satisfies Partial<Record<Plan, keyof typeof PLAN_ALIASES>>)

/**
 * The plan name to put in a request body: {@link WIRE_PLANS} for a plan that has one, the plan
 * itself otherwise. For request bodies only; nothing read is ever written back through it.
 */
export function wirePlan(plan: Plan): string {
  return Object.hasOwn(WIRE_PLANS, plan) ? WIRE_PLANS[plan as keyof typeof WIRE_PLANS] : plan
}

/** A plan name as it may arrive from a server or a cache: a {@link Plan}, or a read alias of one. */
export type PlanName = Plan | keyof typeof PLAN_ALIASES

/**
 * The limit assumed when the server never said one: a device that never signed in, or a cache
 * written before limits were reported. One project, the least any plan grants, so a guess never
 * offers more than the account may have; the server's answer replaces it once heard.
 */
export const UNHEARD_PROJECT_LIMIT = 1

/** Whether each plan may own a server project at all. Mirrors the backend table. */
export const SYNCED_PLANS: Readonly<Record<Plan, boolean>> = Object.freeze({
  free: false,
  home: true,
  pro: true,
} satisfies Record<Plan, boolean>)

/**
 * Which projects-page layout each plan sees (#388).
 *
 * A table so the view switches on a looked-up name, not on a tier literal; the value is a layout
 * identifier, not a plan. Free and Home share the slot list, so Free sees the slots Home would
 * add; Pro's many projects are a table to look one up in.
 */
export const LAYOUTS: Readonly<Record<Plan, 'slots' | 'table'>> = Object.freeze({
  free: 'slots',
  home: 'slots',
  pro: 'table',
} satisfies Record<Plan, 'slots' | 'table'>)

/**
 * Whether an account on each plan starts with a project made for it, "My SmartHome" (#389), when
 * it has none anywhere. Pro starts empty, with "Add project" (decided 2026-12-16).
 */
const DEFAULT_PROJECT: Readonly<Record<Plan, boolean>> = Object.freeze({
  free: true,
  home: true,
  pro: false,
} satisfies Record<Plan, boolean>)

/** Whether each plan is shown the upgrade offer. The top plan has nothing left to upgrade to. */
const UPGRADES: Readonly<Record<Plan, boolean>> = Object.freeze({
  free: true,
  home: true,
  pro: false,
} satisfies Record<Plan, boolean>)

/**
 * Whether one more project is allowed.
 *
 * The only place the `-1` sentinel is interpreted. Negative first: `owned >= -1` is true for
 * every count, so comparing before testing would make the unlimited plan the one that can never
 * create anything.
 */
export function withinLimit(owned: number, limit: number): boolean {
  return limit < 0 || owned < limit
}

/**
 * Whether a value is one of the plans this build knows. Strict: a read alias such as `member` is
 * not a `Plan` value, so every table keyed by {@link Plan} has an answer for whatever passes;
 * {@link readPlan} is what accepts an alias.
 */
export function isPlan(value: unknown): value is Plan {
  return typeof value === 'string' && Object.hasOwn(SYNCED_PLANS, value)
}

/**
 * A plan name from a server, a cache or a matrix column key, as the plan it names, or `undefined`
 * for one this build does not know. Resolves read aliases ({@link PLAN_ALIASES}).
 *
 * `Object.hasOwn` before indexing, as in {@link isPlan}: the name is outside data, and a bare
 * record lookup would answer `readPlan('constructor')` with a function off the prototype chain.
 */
export function readPlan(value: unknown): Plan | undefined {
  if (isPlan(value)) return value
  return typeof value === 'string' && Object.hasOwn(PLAN_ALIASES, value)
    ? PLAN_ALIASES[value as keyof typeof PLAN_ALIASES]
    : undefined
}

/**
 * The plan assumed when none is known: a device that never signed in, or a value this build does
 * not recognise. The one that grants least, for the reason {@link planOf} gives.
 */
export const DEFAULT_PLAN: Plan = 'free'

/**
 * A stored or received value as a plan, `free` when it is not one.
 *
 * Free because it is the plan that grants least: a cache written by a newer build, or a device
 * that never signed in, must not read as entitled to something the account may not have.
 */
export function planOf(value: unknown): Plan {
  return readPlan(value) ?? DEFAULT_PLAN
}

/** The limit the page enforces: what the server reported when known, else {@link UNHEARD_PROJECT_LIMIT}. */
export function limitFor(reported?: number): number {
  return reported ?? UNHEARD_PROJECT_LIMIT
}

/**
 * Whether limit `a` allows more projects than limit `b`.
 *
 * Unlimited first, for the reason {@link withinLimit} gives: `-1` is the largest limit and the
 * smallest number, so `a > b` answers every comparison involving it backwards.
 */
export function allowsMore(a: number, b: number): boolean {
  if (a < 0) return b >= 0
  return b >= 0 && a > b
}

/**
 * Whether the account keeps a limit above what its plan includes today: the matrix lowered the
 * plan after the account was given more (ADR 0020). Derived from the two numbers the profile
 * reports; unknown when the plan's limit was not heard.
 *
 * @param accountLimit the profile's `projectLimit`
 * @param planLimit the profile's `planProjectLimit`, when reported
 */
export function isLegacyLimit(accountLimit: number, planLimit: number | undefined): boolean {
  return planLimit !== undefined && allowsMore(accountLimit, planLimit)
}

/** Whether the plan puts projects on the server. */
export function planSyncs(plan: Plan): boolean {
  return SYNCED_PLANS[plan]
}

/** Whether an account on the plan is given a default project when it has none (#389). */
export function getsDefaultProject(plan: Plan): boolean {
  return DEFAULT_PROJECT[plan]
}

/** Whether the plan is shown the upgrade offer. */
export function showsUpgrade(plan: Plan): boolean {
  return UPGRADES[plan]
}

/**
 * Whether an account that owns `owned` projects may own one more.
 *
 * @param owned owned projects wherever they live; shared ones never count
 * @param reported the server's `projectLimit`, when it has been heard
 */
export function canOwnAnother(owned: number, reported?: number): boolean {
  return withinLimit(owned, limitFor(reported))
}

/**
 * How many empty slots a slot list shows: one per project the limit still has room for.
 *
 * An unlimited limit has no count to show, so it gets one: always room for the next project,
 * never an unbounded list. None once over the limit, where nothing can be created.
 *
 * @param owned owned projects wherever they live, as {@link canOwnAnother} counts them
 */
export function emptySlotCount(owned: number, limit: number): number {
  if (limit < 0) return 1
  return Math.max(0, limit - owned)
}

/**
 * How many locked slots show what the next plan up would add (#388): the slots of `upgradeLimit`
 * beyond the `shown` ones. One for an unlimited next plan, for the reason {@link emptySlotCount}
 * gives.
 *
 * @param shown the slots the list already shows, filled and empty
 * @param upgradeLimit the next plan's project limit, from the published matrix (ADR 0020)
 */
export function lockedSlotCount(shown: number, upgradeLimit: number): number {
  if (upgradeLimit < 0) return 1
  return Math.max(0, upgradeLimit - shown)
}

/**
 * Whether an account owns more projects than its limit — the state a downgrade leaves behind.
 *
 * Not the same as being at the limit: at it, the page simply has no room left; over it, the
 * page says why nothing can be created even though everything stays listed and usable.
 * Unlimited is tested first for the same reason as in {@link withinLimit}: `owned > -1` is
 * always true.
 */
export function exceedsLimit(owned: number, limit: number): boolean {
  return limit >= 0 && owned > limit
}

/**
 * The plans in upgrade order, lowest first (#224).
 *
 * The one place the order is written. The upgrade dialog walks it to lay out its columns and to
 * find the plans above the account's, so the view never compares against a tier literal.
 */
export const PLANS: readonly Plan[] = Object.freeze(['free', 'home', 'pro'] satisfies Plan[])

/** What the plan comparison says about one plan beyond its project limit and its sync. */
export interface PlanFeatures {
  /** Whether projects carry a client name. */
  readonly clientName: boolean
  /** Whether a project can be handed to another account. */
  readonly transfer: boolean
  /**
   * `subscription` for a plan bought through Stripe (ADR 0009, update 2026-11-24). The amount is
   * not here: the published matrix and Stripe's Checkout state it, so a price change needs no
   * release.
   */
  readonly price: 'free' | 'subscription'
}

/**
 * The comparison's rows that no other table answers. Sync comes from {@link SYNCED_PLANS}, so it
 * is not repeated here; projects are the published matrix's alone (ADR 0020).
 */
export const PLAN_FEATURES: Readonly<Record<Plan, PlanFeatures>> = Object.freeze({
  free: { clientName: false, transfer: false, price: 'free' },
  home: { clientName: false, transfer: false, price: 'subscription' },
  pro: { clientName: true, transfer: true, price: 'subscription' },
} satisfies Record<Plan, PlanFeatures>)

/**
 * The lowest plan that includes a feature, for a sentence naming the way to it ("Upgrade to …
 * to hand a project over", #399). In {@link PLANS} order, from {@link PLAN_FEATURES}; the top
 * plan when none does, which the table above never leaves true.
 */
export function lowestPlanWith(feature: 'clientName' | 'transfer'): Plan {
  return PLANS.find((plan) => PLAN_FEATURES[plan][feature]) ?? (PLANS.at(-1) as Plan)
}

/** The plans above `plan`, in upgrade order: what an account on it could still wait for. */
export function plansAbove(plan: Plan): readonly Plan[] {
  return PLANS.slice(PLANS.indexOf(plan) + 1)
}

/**
 * The plans above `plan` that the deployment sells (`GET /billing`), in upgrade order: what an
 * account on it can subscribe to (#263). A lower plan is never offered here: moving down is a
 * change to an existing subscription, which the Stripe portal makes.
 *
 * @param offered the plans the deployment has a Stripe price for
 */
export function plansForSale(plan: Plan, offered: readonly Plan[]): readonly Plan[] {
  return plansAbove(plan).filter((above) => offered.includes(above))
}

/**
 * Each plan's project limit, read from the `limits` that `GET /plans` serves beside its columns
 * (backend #101): `{ free|home|pro: { projects: int|null, members: int|null } }`.
 *
 * `null` is the backend's "unlimited" and becomes the `-1` every limit here uses (ADR 0020), so
 * {@link withinLimit} and the slot counts need not learn a second spelling. A plan whose entry is
 * missing, or whose `projects` is not a whole number from 0 up, is left out: the backend omits it
 * when its matrix cannot say, and a page that does not know a limit shows no locked slot rather
 * than one drawn from a guess. Only plan keys are read; the `member` alias names plans, it is
 * not a key this map was ever served under.
 */
export function readProjectLimits(limits: unknown): Readonly<Partial<Record<Plan, number>>> {
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) return {}
  const read: Partial<Record<Plan, number>> = {}
  for (const plan of PLANS) {
    const entry: unknown = Object.hasOwn(limits, plan)
      ? (limits as Record<string, unknown>)[plan]
      : undefined
    if (typeof entry !== 'object' || entry === null || !Object.hasOwn(entry, 'projects')) continue
    const projects: unknown = (entry as { projects: unknown }).projects
    if (projects === null) read[plan] = -1
    else if (Number.isInteger(projects) && (projects as number) >= 0)
      read[plan] = projects as number
  }
  return read
}

/**
 * Whether `value` is a plan an account can wait for: one with a plan below it, so there is
 * something to upgrade from. Derived from {@link PLANS}, never from a plan literal (ADR 0009).
 */
export function isWaitlistPlan(value: unknown): value is Plan {
  return isPlan(value) && PLANS.indexOf(value) > 0
}
