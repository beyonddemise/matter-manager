import { afterEach, describe, expect, it } from 'vitest'
import type { LocalProjectEntry } from '../../src/data/index.js'
import type { Plan } from '../../src/domain/plan.js'
import {
  type DefaultProjectFacts,
  defaultProjectGiven,
  defaultProjectName,
  defaultProjectTarget,
  rememberDefaultProject,
} from '../../src/ui/default-project.js'
import { activateLocale } from '../../src/ui/i18n/localization.js'

/**
 * The project an account starts with (#389), decided from what this browser knows.
 *
 * Plans named as literals on purpose, as in `projects-model.test.ts`: the source may not branch
 * on a tier (ADR 0009), so a test that names them is an independent reading.
 */

const LOCAL: LocalProjectEntry = {
  dbName: 'project_local_a',
  name: 'Alpha',
  createdAt: '2026-12-16T00:00:00.000Z',
}

/** A signed-in account whose fresh list and local index are both empty: the default's case. */
const facts = (over: Partial<DefaultProjectFacts> = {}): DefaultProjectFacts => ({
  plan: 'free',
  account: 'google|1',
  signedIn: true,
  fresh: [],
  local: [],
  given: false,
  ...over,
})

/** A `localStorage` stand-in that remembers, or one that refuses every access. */
function memoryStorage(): () => Pick<Storage, 'getItem' | 'setItem'> {
  const items = new Map<string, string>()
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value)
    },
  }
  return () => storage
}
const refusing = (): Pick<Storage, 'getItem' | 'setItem'> => {
  throw new DOMException('denied', 'SecurityError')
}

describe('where an account’s default project goes', () => {
  it.each([
    ['free', 'local'],
    ['home', 'synced'],
    // Pro starts empty, with "Add project" (decided 2026-12-16).
    ['pro', undefined],
  ] satisfies [Plan, string | undefined][])('%s: %s', (plan, target) => {
    expect(defaultProjectTarget(facts({ plan }))).toBe(target)
  })

  it.each([
    ['a project on this device', { local: [LOCAL] }],
    ['a project on the server, from another device', { fresh: [{ projectId: 'p1' }] }],
    // Stale or unheard: the account may well have projects this browser has not been told of.
    ['no fresh list', { fresh: undefined }],
    ['signed out', { signedIn: false }],
    // A new token forgets the profile: until it is read, whose browser this is is unknown.
    ['no known account', { account: undefined }],
    ['a default already given here', { given: true }],
    // An index that could not be read is not an empty one: it may hold their project.
    ['an unreadable local index', { local: undefined }],
  ] satisfies [string, Partial<DefaultProjectFacts>][])('none with %s', (_case, over) => {
    expect(defaultProjectTarget(facts(over))).toBeUndefined()
  })
})

describe('remembering that a browser gave an account its default', () => {
  it('is per account', () => {
    const storage = memoryStorage()
    rememberDefaultProject(storage, 'google|1')

    expect(defaultProjectGiven(storage, 'google|1')).toBe(true)
    expect(defaultProjectGiven(storage, 'google|2')).toBe(false)
  })

  it('keeps every account it was told, not only the last', () => {
    const storage = memoryStorage()
    rememberDefaultProject(storage, 'google|1')
    rememberDefaultProject(storage, 'google|2')
    rememberDefaultProject(storage, 'google|1')

    expect(defaultProjectGiven(storage, 'google|1')).toBe(true)
    expect(defaultProjectGiven(storage, 'google|2')).toBe(true)
  })

  it('reads junk as nothing given, and never throws where storage is refused', () => {
    const storage = memoryStorage()
    storage().setItem('mm-default-project', '{not json')
    expect(defaultProjectGiven(storage, 'google|1')).toBe(false)

    expect(defaultProjectGiven(refusing, 'google|1')).toBe(false)
    expect(() => rememberDefaultProject(refusing, 'google|1')).not.toThrow()
  })
})

describe('the default name', () => {
  afterEach(() => activateLocale('en'))

  it('is My SmartHome, and Mein Smart Home in German', async () => {
    expect(defaultProjectName()).toBe('My SmartHome')
    await activateLocale('de')
    expect(defaultProjectName()).toBe('Mein Smart Home')
  })
})
