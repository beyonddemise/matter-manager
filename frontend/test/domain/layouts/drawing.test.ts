import { describe, expect, it } from 'vitest'
import { DRAWING_ID_PREFIX, documentId, drawingIdOf } from '../../../src/domain/index.js'

/**
 * Naming a layout's drawing (#143, spec "Document shape"): `drawing:<uuid>`, the head's uuid.
 *
 * The two documents are paired by id alone, so the pairing must be exact: a head whose drawing
 * id came out different would open a plan nobody can find, and a drawing id built from anything
 * other than a head would let a caller fetch or delete a document that is not a drawing.
 */

const UUID = '3b0c6f0e-6c1d-4c84-9a5e-2f9d8f3e7a10'

describe('the drawing of a layout', () => {
  it('shares the head’s uuid under its own prefix', () => {
    expect(drawingIdOf(documentId('layout', UUID))).toBe(`drawing:${UUID}`)
    expect(DRAWING_ID_PREFIX).toBe('drawing:')
  })

  it('sorts outside every listed type, so no ranged read ever sees one', () => {
    // `device:` < `drawing:` < `layout:` would put it between two ranges, which is fine only
    // because each range is bounded by its own prefix. Asserted, not assumed.
    const id = drawingIdOf(documentId('layout', UUID))
    expect(id.startsWith('device:')).toBe(false)
    expect(id.startsWith('layout:')).toBe(false)
  })

  it('refuses an id that is not a layout head’s', () => {
    expect(() => drawingIdOf(documentId('device', UUID))).toThrow(RangeError)
    expect(() => drawingIdOf('layout:')).toThrow(RangeError)
    expect(() => drawingIdOf(`drawing:${UUID}`)).toThrow(RangeError)
  })
})
