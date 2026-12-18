import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DRAWING_ID_PREFIX, ROUTINE_PULL_SELECTOR } from '../../../src/domain/layouts/drawing-id.js'

describe('the drawing id module (#143)', () => {
  // scripts/measure-drawing-selector.mjs imports it under Node's type stripping, which does not
  // map a `.js` import to its `.ts` source: one import here and the CouchDB measurement in CI
  // fails to start. This catches it in the unit suite, before the container job does.
  it('imports nothing, so the CouchDB measurement can load it as it is', () => {
    const source = readFileSync(
      new URL('../../../src/domain/layouts/drawing-id.ts', import.meta.url),
      'utf8',
    )
    expect(source).not.toMatch(/^\s*(import|export)\s[^\n]*\sfrom\s/m)
  })

  it('leaves exactly the drawing prefix out of the routine pull', () => {
    expect(ROUTINE_PULL_SELECTOR).toEqual({ $not: { _id: { $regex: `^${DRAWING_ID_PREFIX}` } } })
  })
})
