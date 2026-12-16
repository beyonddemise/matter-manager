/** The document both isolation tests write and look for; the same id, so they would collide. */
export const PROBE_ID = 'isolation:probe'

/** A probe document naming the file that left it, so a failure says which file leaked. */
export function probe(writtenBy: string): { _id: string; writtenBy: string } {
  return { _id: PROBE_ID, writtenBy }
}
