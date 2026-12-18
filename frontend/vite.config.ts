import { join } from 'node:path'
import { defineConfig, loadEnv, type Plugin } from 'vite'

/**
 * The third-party font stylesheet every Web Awesome theme pulls in.
 *
 * `themes/glossy.css` line 3 is an `@import` of `fonts.bunny.net`. Vite cannot bundle an
 * external `@import` — there is nothing it could resolve it to — so it survives into the built
 * CSS verbatim, and every visitor's browser fetches it before anything renders.
 */
const THIRD_PARTY_FONTS = /@import\s+url\(\s*['"]https:\/\/fonts\.bunny\.net\/[^'")]*['"]\s*\);?/g

/**
 * Removes the theme's webfont `@import`, which `src/fonts/fonts.css` replaces.
 *
 * Editing a file in `node_modules` is not an option and vendoring the whole theme would mean
 * re-vendoring it on every Web Awesome upgrade, so the import is stripped as the stylesheet is
 * read. `enforce: 'pre'` puts this ahead of Vite's own CSS handling, while the text is still
 * the file on disk.
 *
 * **It fails when it finds nothing.** A stripper that silently does nothing is worse than no
 * stripper: the fonts would quietly go back to being fetched from Bunny and everything would
 * still build, still pass, and still look right to anybody with a network. So a Web Awesome
 * release that renames or moves that import breaks the build and says so.
 *
 * **The transform runs in development too, and only the assertion is build-only.** It was
 * `apply: 'build'` at first, which meant `npm run dev` still fetched fonts from Bunny while a
 * build did not - dev and production disagreeing about typography. That was tolerable while one
 * theme was involved; #70 makes eight selectable, seven of which fall back to the platform stack
 * in production, so a developer would have been looking at fonts no user ever sees. What
 * `apply: 'build'` was really protecting is the assertion below: a unit test that imports one
 * component never reads a theme, and failing there would be a false alarm.
 */
function stripThirdPartyFontImports(): Plugin {
  let stripped = 0
  let building = false

  return {
    name: 'strip-third-party-font-imports',
    enforce: 'pre',

    configResolved(config) {
      building = config.command === 'build'
    },

    transform(code, id) {
      if (!id.endsWith('.css')) return null
      THIRD_PARTY_FONTS.lastIndex = 0
      if (!THIRD_PARTY_FONTS.test(code)) return null

      stripped += 1
      THIRD_PARTY_FONTS.lastIndex = 0
      return { code: code.replace(THIRD_PARTY_FONTS, ''), map: null }
    },

    buildEnd(error) {
      // Only when the build itself succeeded: reporting this on top of a real failure would
      // bury the cause under a consequence.
      if (building && error === undefined && stripped === 0) {
        this.error(
          'No fonts.bunny.net @import was found in any stylesheet, so this plugin removed ' +
            'nothing.\nEither Web Awesome changed where its themes get webfonts - in which ' +
            'case update THIRD_PARTY_FONTS here and re-run scripts/fetch-offline-assets.mjs - ' +
            'or the theme import was dropped from main.ts.\nSee #106: without this the built ' +
            'site fetches its typography from a third party on every visit.',
        )
      }
    },
  }
}

/**
 * Names every lazily-reached view chunk in `index.html`, so the service worker precaches it.
 *
 * `public/sw.js` precaches exactly the `/assets/` URLs the built shell names (`assetsNamedIn`
 * there) — that is its whole manifest, chosen in ADR 0013 so the worker never needs
 * regenerating per build. Route-level code splitting (#214) breaks that contract silently:
 * a view chunk is reached only through `import()` in `routes.ts`, so nothing in the HTML names
 * it, the worker never caches it, and an installed offline application opens to a shell whose
 * views cannot arrive. This plugin closes the loop: each route view chunk, and everything it
 * imports statically, gets a `<link rel="modulepreload">` in the head.
 *
 * `modulepreload` rather than a bespoke manifest, because it is true twice over: the browser
 * fetches and compiles the views alongside first paint without executing them (the warm-up in
 * `main.ts` is what executes them, and by then they are local), and the worker's existing
 * `href` scan picks them up with no change to `sw.js` at all.
 *
 * Only the route views' closure, deliberately. The PDF writer and the ZXing fallback stay
 * unnamed: their entire point is that most visitors never download them (`check:lazy`,
 * `check:lazy-pdf`), and a preload would undo that for every visitor. The views are different —
 * every user navigates.
 *
 * `scripts/check-lazy-views.mjs` fails the build if this injection stops finding the view
 * chunks, so it cannot rot into a plugin that silently names nothing.
 */
function nameLazyViewChunksInShell(): Plugin {
  return {
    name: 'name-lazy-view-chunks-in-shell',
    transformIndexHtml: {
      order: 'post',
      handler(html, context) {
        const bundle = context.bundle
        if (bundle === undefined) return

        const byFileName = new Map(
          Object.values(bundle)
            .filter((output) => output.type === 'chunk')
            .map((chunk) => [chunk.fileName, chunk]),
        )

        // The route views: the chunks whose facade module lives in src/ui/views/. Their static
        // closure comes with them, because the worker caches URLs, not graphs — a view whose
        // shared helper chunk is missing offline is exactly as unopenable as a missing view.
        const wanted = new Set<string>()
        const queue = [...byFileName.values()]
          .filter((chunk) => /src[\\/]ui[\\/]views[\\/]/.test(chunk.facadeModuleId ?? ''))
          .map((chunk) => chunk.fileName)
        while (queue.length > 0) {
          const fileName = queue.shift()
          if (fileName === undefined || wanted.has(fileName)) continue
          wanted.add(fileName)
          queue.push(...(byFileName.get(fileName)?.imports ?? []))
        }

        return [...wanted]
          .filter((fileName) => !html.includes(`"/${fileName}"`))
          .sort()
          .map((fileName) => ({
            tag: 'link',
            attrs: { rel: 'modulepreload', crossorigin: true, href: `/${fileName}` },
            injectTo: 'head' as const,
          }))
      },
    },
  }
}

/**
 * Names the plan sanitiser's chunk in `index.html` with a `prefetch` link, so the service worker
 * precaches it (#143).
 *
 * The sanitiser is reached with `import()` only (`check:lazy-svg`), so nothing named it and the
 * worker never cached it: an installed application offline, or after a deploy, held its plans
 * but could not load what renders them. `prefetch`, not `modulepreload`: the worker's `href` scan
 * picks it up either way, but a prefetch is fetched at idle priority and neither parsed nor run,
 * so DOMPurify stays off the first load's critical path. `check:lazy-svg` fails the build if the
 * link goes missing or turns into a modulepreload.
 */
function nameSanitiserChunkForPrecache(): Plugin {
  return {
    name: 'name-sanitiser-chunk-for-precache',
    transformIndexHtml: {
      order: 'post',
      handler(_html, context) {
        const bundle = context.bundle
        if (bundle === undefined) return
        return Object.values(bundle)
          .filter(
            (output) =>
              output.type === 'chunk' &&
              /src[\\/]ui[\\/]layouts[\\/]sanitise\.ts$/.test(output.facadeModuleId ?? ''),
          )
          .map((chunk) => ({
            tag: 'link',
            attrs: { rel: 'prefetch', as: 'script', crossorigin: true, href: `/${chunk.fileName}` },
            injectTo: 'head' as const,
          }))
      },
    },
  }
}

/**
 * Where `.env` is read from: the repository root, beside `.env.example`.
 *
 * One level up from this file, not two. `'../..'` was right while this file lived in
 * `packages/web/`; the move to `frontend/` (6e17aab) kept it, so Vite looked in the directory
 * *above* the checkout, found no `.env`, and every `DEV_*` setting was silently ignored - the
 * proxy only worked where the defaults happened to match. Exported so a test pins it to the
 * directory that really holds `.env.example`.
 */
export const ENV_DIR = join(import.meta.dirname, '..')

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ENV_DIR, '')

  return {
    // import.meta.dirname (not __dirname): this package is "type": "module", and under
    // NodeNext module resolution __dirname does not exist in real ESM. import.meta.dirname
    // is the direct equivalent, available since Node 20.11 and always present given this
    // repo's node >=22 engine requirement.
    root: import.meta.dirname,
    plugins: [
      stripThirdPartyFontImports(),
      nameLazyViewChunksInShell(),
      nameSanitiserChunkForPrecache(),
    ],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      // `chunkSizeWarningLimit` is deliberately not set: the default 500 kB stands. It had been
      // raised four times (700 → 730 → 740 → 770) to keep pace with an entry chunk that carried
      // every view; #214 split the views out per route, which is what put the entry back under
      // the default. If the warning fires again, split what grew — raising the limit is how it
      // got to 770.
      rolldownOptions: {
        output: {
          /**
           * The PDF writer gets a chunk of its own, and this is load-bearing rather than tidy.
           *
           * `device-list.ts` loads `pdf/inventory.js` and `pdf/labels.js` with `import()`,
           * because `pdf-lib`, `@pdf-lib/standard-fonts`, `@pdf-lib/upng` and `pako` are 408 kB
           * — 40% of the bundle every visitor downloads — for a feature reached by pressing
           * Export. Without this group that split reported success and delivered nothing:
           * rolldown emits its CommonJS interop helpers once and had parked them in the pdf
           * chunk, so the entry statically imported all 422 kB to get three small functions.
           * Unminified the edge read
           * `import { c as __exportAll, l as __toESM, s as __commonJSMin } from "./yield-….js"`.
           * The entry needs those helpers for `pouchdb-browser`, which is CommonJS.
           *
           * Naming the group separates the two: the helpers get their own 0.58 kB
           * `rolldown-runtime` chunk and the writer is reached only through the dynamic import.
           * `scripts/check-lazy-pdf.mjs` is what noticed, and what keeps noticing — it walks the
           * entry's static closure rather than trusting the size column.
           *
           * **`tslib` is deliberately not in the test.** It is only here as a dependency of
           * `pdf-lib` and follows it into this chunk on its own. Naming it would mean that the
           * first entry-side dependency to use it would drag the whole writer back into the
           * first load.
           */
          codeSplitting: {
            groups: [{ name: 'pdf', test: /node_modules[\\/](pdf-lib|@pdf-lib|pako)[\\/]/ }],
          },
        },
      },
    },

    server: {
      // Fail rather than move. Vite picks the next free port when 5173 is taken, and everything
      // around it is written down: the backend's dev profile and CouchDB's development CORS overlay
      // both say 5173, and the API's `APP_ORIGIN` names
      // it as the one origin allowed to make a cross-origin request. A silent move leaves the
      // application loading at an address the API refuses, which reads as a broken sign-in
      // rather than as a busy port.
      strictPort: true,
      proxy: devProxy(env),
    },
  }
})

/**
 * Where `/api` and `/db` go in development.
 *
 * Exported so a test can supply its own environment. Reading `loadEnv` inside the test instead
 * would make the assertions depend on whichever `.env` the machine happens to have, which is
 * exactly the sort of test that passes for its author and fails for everybody else.
 */
export function devProxy(env: Record<string, string>) {
  return {
    /**
     * `/api` and `/db` are proxied so that development and production agree.
     *
     * In production the application keeps its Cloudflare Pages deployment and Pages Functions
     * forward these two paths to the API and to CouchDB, so the browser only ever addresses its
     * own origin - which is why `_headers` needs no third-party entry in `connect-src` and why
     * nothing in `src/ui` has to know a hostname.
     *
     * Development has to match, or the relative URLs the application uses would work in exactly
     * one of the two places, and the one they failed in would be the one nobody runs before
     * deploying.
     *
     * The prefix is stripped, because the API serves `/projects` and `/auth/*` at its root and
     * CouchDB serves databases at its own. Keeping it would push knowledge of the proxy into
     * every route on both sides.
     */
    '/api': {
      target: env.DEV_API_TARGET || 'http://localhost:3000',
      changeOrigin: true,
      rewrite: (path: string) => path.replace(/^\/api/, ''),
    },
    '/db': {
      target: env.DEV_COUCHDB_TARGET || 'http://localhost:5985',
      changeOrigin: true,
      rewrite: (path: string) => path.replace(/^\/db/, ''),
    },
  }
}
