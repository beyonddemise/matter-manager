/**
 * The project an account starts with (#389): "My SmartHome", made for Free and Home when the
 * account has no project anywhere, so the first run needs no naming step. The reader renames it
 * later like any other.
 *
 * **"No project anywhere"** is decided from what this browser can vouch for: nothing in the
 * local index, and a *fresh* server list — this session's answer — naming none, archived
 * included. A stale or unheard list cannot vouch: the account may have a project on another
 * device this browser has not been told of, and a default made then would be a second one.
 *
 * **Once per browser and account.** Remembered in `localStorage` as soon as it exists, so it is
 * never made again: not on a re-render, a reload or a stale-then-fresh list (those already find
 * it in the index), and not after the reader deleted it (which nothing else would catch). Two
 * browsers making one at the same moment can still produce two; that is accepted (#389).
 *
 * @module
 */

import { msg } from '@lit/localize'
import type { LocalProjectEntry } from '../data/index.js'
import { getsDefaultProject, type Plan, planSyncs } from '../domain/plan.js'

/** The `localStorage` key holding the accounts this browser has given a default project. */
const GIVEN_KEY = 'mm-default-project'

/** The default project's name, in the interface's language. */
export function defaultProjectName(): string {
  return msg('My SmartHome', { desc: 'The name of the project made for a new account (#389).' })
}

/** What the decision reads. */
export interface DefaultProjectFacts {
  readonly plan: Plan
  /** The signed-in account's `sub`, when its profile is known. */
  readonly account: string | undefined
  /** Whether a session is held: the default belongs to an account. */
  readonly signedIn: boolean
  /** This session's server list, archived included; `undefined` when none was heard. */
  readonly fresh: readonly unknown[] | undefined
  /**
   * The local index, as this account sees it; `undefined` when it could not be read, which is
   * not the same as empty: it may hold the account's project.
   */
  readonly local: readonly LocalProjectEntry[] | undefined
  /** Whether this browser already gave the account its default ({@link defaultProjectGiven}). */
  readonly given: boolean
}

/**
 * Where the account's default project is to be made, or `undefined` when none is: `local` on a
 * plan that does not sync, `synced` on one that does. See the module comment for when.
 */
export function defaultProjectTarget(facts: DefaultProjectFacts): 'local' | 'synced' | undefined {
  if (!getsDefaultProject(facts.plan) || facts.given) return undefined
  if (!facts.signedIn || facts.account === undefined) return undefined
  if (facts.fresh === undefined || facts.fresh.length > 0) return undefined
  if (facts.local === undefined || facts.local.length > 0) return undefined
  return planSyncs(facts.plan) ? 'synced' : 'local'
}

/** The accounts recorded under {@link GIVEN_KEY}; none when absent, junk or unreadable. */
function givenAccounts(getStorage: () => Pick<Storage, 'getItem'>): string[] {
  try {
    const parsed: unknown = JSON.parse(getStorage().getItem(GIVEN_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

/**
 * Whether this browser already gave `account` its default project.
 *
 * @param getStorage supplier for `localStorage`, called inside the guard (`preferences.ts` says
 *   why); a refused or unreadable store reads as "not given"
 */
export function defaultProjectGiven(
  getStorage: () => Pick<Storage, 'getItem'>,
  account: string,
): boolean {
  return givenAccounts(getStorage).includes(account)
}

/**
 * Records that this browser gave `account` its default project. A refused write is dropped: the
 * index then still holds the project, so only a later deletion could bring a second one.
 */
export function rememberDefaultProject(
  getStorage: () => Pick<Storage, 'getItem' | 'setItem'>,
  account: string,
): void {
  try {
    const given = givenAccounts(getStorage)
    if (given.includes(account)) return
    getStorage().setItem(GIVEN_KEY, JSON.stringify([...given, account]))
  } catch {
    // Private browsing, a full quota, or an origin refusing `localStorage` outright.
  }
}
