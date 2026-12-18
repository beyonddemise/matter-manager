import { describe, expect, it, vi } from 'vitest'
import { preparePlan } from '../../../src/ui/layouts/import.js'
import { planProblemText } from '../../../src/ui/layouts/plan-messages.js'

/**
 * The sanitiser's chunk cannot be fetched: offline, before the service worker has cached it.
 * Its own file, because the mock replaces the module for every test in it.
 */
vi.mock('../../../src/ui/layouts/sanitise.js', () => {
  throw new TypeError('Failed to fetch dynamically imported module')
})

describe('choosing a plan while the plan viewer cannot load', () => {
  it('says the viewer could not load, not that the file is malformed', async () => {
    const choice = await preparePlan(
      new File(['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>'], 'plan.svg'),
    )
    expect(choice).toEqual({ ok: false, problem: { kind: 'viewer-unavailable' } })
    if (choice.ok) return
    expect(planProblemText(choice.problem)).toBe(
      'The plan viewer could not be loaded. Connect to the internet and choose the file again.',
    )
  })
})
