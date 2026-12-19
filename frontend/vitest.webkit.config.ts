import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

/**
 * The plan sanitiser's tests again, in WebKit (`npm run test:webkit`).
 *
 * iOS Safari is where plans are drawn in the field, and the sanitiser is the browser's own
 * parsers driven by DOMPurify: a sanitiser that holds in Chromium is not proven in WebKit
 * (#375, #409). `probe:svg` already renders a hostile plan in both; this runs every sanitiser
 * case there too. A config of its own rather than a project in `vitest.config.ts`, because the
 * v8 coverage `test:coverage` collects is Chromium's alone, and only the sanitiser's suite
 * belongs here: the rest of the UI is not engine-sensitive the way a parser is.
 */
export default defineConfig({
  resolve: { conditions: ['module', 'browser', 'production'] },
  test: {
    name: 'ui-webkit',
    include: ['test/ui/layouts/sanitise.browser.test.ts'],
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: 'webkit' }],
    },
  },
})
