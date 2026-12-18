/**
 * Bundles `src/ui/layouts/sanitise.ts` into one classic script that defines `PlanSanitiser`, and
 * `src/ui/layouts/plan-canvas.ts` into one that defines `<mm-plan-canvas>`.
 *
 * Shared by `probe-svg-rendering.mjs`, which loads both into a page to measure the sanitiser and
 * the holder that ship, and `check-lazy-svg.mjs`, which uses the sanitiser as its positive
 * control: the markers that check looks for must be present in the sanitiser itself, or "in no
 * chunk" would pass vacuously.
 *
 * Built with the application's own bundler and its pinned DOMPurify, never reimplemented, so
 * both measure the code that ships.
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** @returns {Promise<string>} the sanitiser as an IIFE assigning `window.PlanSanitiser` */
export function buildSanitiserBundle() {
  return buildScript('src/ui/layouts/sanitise.ts', 'PlanSanitiser')
}

/**
 * The element `probe:svg`'s held modes render through (#143 PR 6), so the probe measures the
 * holder the application uses rather than a copy of its stylesheet. Its `import()` of the
 * sanitiser is inlined; the probe hands it trees through `show`, never through `showPlan`.
 *
 * @returns {Promise<string>} an IIFE that defines `<mm-plan-canvas>`
 */
export function buildPlanCanvasBundle() {
  return buildScript('src/ui/layouts/plan-canvas.ts', 'PlanCanvasModule')
}

/**
 * One module as a classic script.
 *
 * @param {string} entry the module, relative to `frontend/`
 * @param {string} name the global the script assigns the module's exports to
 * @returns {Promise<string>}
 */
async function buildScript(entry, name) {
  const result = await build({
    configFile: false,
    root,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      lib: {
        entry: join(root, entry),
        formats: ['iife'],
        name,
      },
    },
  })
  const output = (Array.isArray(result) ? result[0] : result).output
  const chunk = output.find((file) => file.type === 'chunk')
  if (chunk === undefined) throw new Error(`Building ${entry} produced no script`)
  return chunk.code
}
