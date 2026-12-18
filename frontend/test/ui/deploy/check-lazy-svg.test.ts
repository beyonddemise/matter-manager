import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const checker = join(packageRoot, 'scripts/check-lazy-svg.mjs')

/** The repository's list states nothing about these fixtures, so each scan brings its own. */
const AWAITING = { 'layouts/sanitise.ts': 'the layout view' }
const WIRED = {}

/** Runs the check over a throwaway `dist`, with the awaiting-consumer list given. */
function scan(
  files: Record<string, string>,
  awaiting: Record<string, string>,
): { code: number; output: string } {
  const dist = mkdtempSync(join(tmpdir(), 'check-lazy-svg-test-'))
  try {
    mkdirSync(join(dist, 'assets'))
    for (const [name, contents] of Object.entries(files)) writeFileSync(join(dist, name), contents)
    const list = join(dist, 'awaiting.json')
    writeFileSync(list, JSON.stringify(awaiting))
    const result = spawnSync('node', [checker, '--scan', dist, '--awaiting', list], {
      encoding: 'utf8',
    })
    return { code: result.status ?? -1, output: `${result.stdout}${result.stderr}` }
  } finally {
    rmSync(dist, { recursive: true, force: true })
  }
}

const INDEX = '<!doctype html><script type="module" src="/assets/index-aaa.js"></script>'
/** Stands in for DOMPurify: one of the configuration keys only the library itself reads. */
const SANITISER = 'const c={};if(c.SAFE_FOR_TEMPLATES){}'

/**
 * The shell as the build writes it once the sanitiser is wired in: the sanitiser's chunk named by
 * a `prefetch` link, which `sw.js` precaches like every other `/assets/` URL the shell names.
 */
const PRECACHED_INDEX = `${INDEX}<link rel="prefetch" as="script" crossorigin href="/assets/sanitise-bbb.js">`

const LAZY = {
  'index.html': PRECACHED_INDEX,
  'assets/index-aaa.js': 'const load=()=>import("./sanitise-bbb.js");export{load}',
  'assets/sanitise-bbb.js': SANITISER,
}

describe('while the sanitiser awaits its consumer', () => {
  it('accepts a build that does not contain it', () => {
    const { code, output } = scan(
      { 'index.html': INDEX, 'assets/index-aaa.js': 'export{}' },
      AWAITING,
    )
    expect(output).toContain('ok')
    expect(code).toBe(0)
  })

  it('refuses a chunk it cannot resolve, rather than calling the build sanitiser-free', () => {
    const missingEntry = scan({ 'index.html': INDEX }, AWAITING)
    expect(missingEntry.code).toBe(1)
    expect(missingEntry.output).toContain('cannot resolve')
    const missingImport = scan(
      { 'index.html': INDEX, 'assets/index-aaa.js': 'import"./gone-ccc.js";export{}' },
      AWAITING,
    )
    expect(missingImport.code).toBe(1)
    expect(missingImport.output).toContain('gone-ccc.js')
  })

  it('refuses a build that contains it, even lazily: nothing should import it yet', () => {
    const { code, output } = scan(LAZY, AWAITING)
    expect(code).toBe(1)
    expect(output).toContain('sanitise-bbb.js')
  })
})

describe('once the sanitiser is wired in', () => {
  it('accepts a sanitiser reached only through a dynamic import', () => {
    const { code, output } = scan(LAZY, WIRED)
    expect(output).toContain('reached only by dynamic import')
    expect(code).toBe(0)
  })

  it('catches a sanitiser inlined into the entry chunk', () => {
    const { code, output } = scan({ 'index.html': INDEX, 'assets/index-aaa.js': SANITISER }, WIRED)
    expect(code).toBe(1)
    expect(output).toContain('index-aaa.js')
  })

  it('catches one reached through a chain of static imports', () => {
    const { code } = scan(
      {
        'index.html': INDEX,
        'assets/index-aaa.js': 'import"./middle-ccc.js";export{}',
        'assets/middle-ccc.js': 'import"./sanitise-bbb.js";export{}',
        'assets/sanitise-bbb.js': SANITISER,
      },
      WIRED,
    )
    expect(code).toBe(1)
  })

  it('does not mistake the call site for the library', () => {
    // The entry legitimately names the configuration sanitise.ts writes, beside the import().
    const { code } = scan(
      {
        ...LAZY,
        'assets/index-aaa.js':
          'const load=()=>import("./sanitise-bbb.js");const c={USE_PROFILES:1,RETURN_DOM:1};export{load,c}',
      },
      WIRED,
    )
    expect(code).toBe(0)
  })

  it('catches a sanitiser bundled into a lazy view chunk', () => {
    // Out of the entry is not enough: main.ts warms every view chunk after first paint, so a
    // view carrying DOMPurify would still hand it to every visitor (#143 PR 6).
    const { code, output } = scan(
      {
        'index.html': INDEX,
        'assets/index-aaa.js': 'const load=()=>import("./layout-ddd.js");export{load}',
        'assets/layout-ddd.js': SANITISER,
      },
      WIRED,
    )
    expect(code).toBe(1)
    expect(output).toContain('layout-ddd.js carries DOMPurify')
  })

  it('catches a lazy chunk importing the sanitiser statically', () => {
    const { code, output } = scan(
      {
        ...LAZY,
        'assets/index-aaa.js': 'const load=()=>import("./layout-ddd.js");export{load}',
        'assets/layout-ddd.js': 'import"./sanitise-bbb.js";export{}',
      },
      WIRED,
    )
    expect(code).toBe(1)
    expect(output).toContain('layout-ddd.js imports it statically')
  })

  it('refuses a shell that does not name the sanitiser, so the worker would not precache it', () => {
    // Offline, an installed application must still render the plans it holds (#143): the
    // worker precaches exactly the /assets/ URLs the shell names.
    const { code, output } = scan({ ...LAZY, 'index.html': INDEX }, WIRED)
    expect(code).toBe(1)
    expect(output).toContain('not precached')
  })

  it('refuses a shell that preloads the sanitiser as a module, which every visit would run', () => {
    const { code, output } = scan(
      {
        ...LAZY,
        'index.html': `${INDEX}<link rel="modulepreload" crossorigin href="/assets/sanitise-bbb.js">`,
      },
      WIRED,
    )
    expect(code).toBe(1)
    expect(output).toContain('modulepreload')
  })

  it('refuses a build with no sanitiser anywhere, rather than calling it lazy', () => {
    const { code, output } = scan({ 'index.html': INDEX, 'assets/index-aaa.js': 'export{}' }, WIRED)
    expect(code).toBe(1)
    expect(output).toContain('no chunk at all')
  })

  it('refuses a chunk it cannot resolve', () => {
    const { code, output } = scan(
      { 'index.html': INDEX, 'assets/index-aaa.js': 'import"../elsewhere/x.js";export{}' },
      WIRED,
    )
    expect(code).toBe(1)
    expect(output).toContain('cannot resolve')
  })
})

describe('the build this repository produces', () => {
  it('passes, when there is one to look at', () => {
    // Skipped rather than failed without a build: `npm test` does not build the site.
    const built = spawnSync('node', [checker], { encoding: 'utf8' })
    const output = `${built.stdout}${built.stderr}`
    if (output.includes('No built site')) return
    expect(output).toContain('ok')
    expect(built.status).toBe(0)
  })
})
