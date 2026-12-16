import { describe, expect, it } from 'vitest'
import { ProjectLockedError, ProjectNeedsUpdateError } from '../../../src/data/index.js'
import {
  lockedProjectMessage,
  needsUpdateMessage,
  refusedChangeMessage,
  writeRefusalOf,
} from '../../../src/ui/i18n/problems.js'

describe('why a write was refused (#303, #373)', () => {
  it('tells a newer-schema refusal from a locked one, and both from a storage failure', () => {
    expect(writeRefusalOf(new ProjectNeedsUpdateError('saving'))).toBe('update')
    expect(writeRefusalOf(new ProjectLockedError('saving'))).toBe('locked')
    expect(writeRefusalOf(new Error('QuotaExceededError'))).toBeUndefined()
  })

  it('says to update for the one, and to wait for the sync for the other', () => {
    expect(refusedChangeMessage('update')).toBe(needsUpdateMessage())
    expect(needsUpdateMessage()).toMatch(/newer version.*Nothing was saved.*reloads/i)
    expect(refusedChangeMessage('locked')).toBe(lockedProjectMessage('change'))
  })
})
