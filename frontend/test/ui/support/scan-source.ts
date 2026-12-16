import type { ScanSource } from '../../../src/ui/scan/source.js'

/**
 * A scan source with no camera, for tests of the add-device form that are not about scanning.
 *
 * Without it the form asks the browser's real `mediaDevices`, so the test depends on the machine
 * it runs on: CI has no camera, but a laptop with a webcam, or a Mac that sees an iPhone through
 * Continuity Camera, offers scanning instead of the upload picker a test may be waiting for.
 */
export function noCamera(): ScanSource {
  return {
    available: async () => false,
    open: async () => {
      throw new Error('a source that is not available should never be opened')
    },
    read: async () => [],
    close: () => {},
  }
}
