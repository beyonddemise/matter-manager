import { describe, expect, it } from 'vitest'
import { idRange } from '../../../src/domain/documents/ids.js'
import { projectKeyRange } from '../../../src/domain/documents/keys.js'
import {
  newestSchemaOf,
  SCHEMA_VERSION,
  schemaMarker,
  schemaMarkerRange,
  schemaVersionOf,
} from '../../../src/domain/documents/schema.js'

describe('schema markers (#373)', () => {
  it('reads a project with no markers as schema 1', () => {
    expect(newestSchemaOf([])).toBe(1)
  })

  it('reads the highest version among the markers, by number rather than by text', () => {
    expect(newestSchemaOf(['schema:2', 'schema:10', 'schema:3'])).toBe(10)
  })

  it('reads a marker it cannot parse as newer than any build', () => {
    for (const id of ['schema:', 'schema:two', 'schema:02', 'schema:-1', 'schema:2.5'])
      expect(newestSchemaOf([id])).toBeGreaterThan(SCHEMA_VERSION)
  })

  it('ignores ids outside the marker prefix', () => {
    expect(newestSchemaOf(['device:x', 'key:escrow'])).toBe(1)
  })

  it('writes a marker that reads back as its own version', () => {
    const marker = schemaMarker(3)
    expect(marker).toEqual({ _id: 'schema:3', type: 'schema', version: 3 })
    expect(newestSchemaOf([marker._id])).toBe(3)
  })

  it('keeps markers out of the device and key ranges, so no list or export reads them', () => {
    const { startkey, endkey } = schemaMarkerRange()
    const id = schemaMarker(SCHEMA_VERSION)._id
    expect(id >= startkey && id <= endkey).toBe(true)
    for (const range of [idRange('device'), projectKeyRange()])
      expect(id >= range.startkey && id <= range.endkey).toBe(false)
  })

  it('says a draft needs schema 2 and everything else schema 1', () => {
    expect(schemaVersionOf({ status: 'draft' })).toBe(2)
    expect(schemaVersionOf({ type: 'device' })).toBe(1)
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(schemaVersionOf({ status: 'draft' }))
  })
})
