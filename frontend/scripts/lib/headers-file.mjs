/**
 * Reading Cloudflare Pages' `_headers` file: the rules, their path patterns, and a
 * Content-Security-Policy's directives.
 *
 * Shared by `check-deploy-headers.mjs`, which checks the file, and `check-live-csp.mjs`, which
 * checks that the deployment serves what the file says. One parser, so the two cannot read the
 * same file two ways.
 *
 * https://developers.cloudflare.com/pages/configuration/headers/
 *
 * @module
 */

/**
 * Turns a Cloudflare path pattern into a matcher.
 *
 * `*` spans anything including `/`; `:name` is one path segment. Everything else is literal,
 * so a `.` in `index.html` cannot quietly become "any character".
 *
 * @param {string} pattern a rule's path, as written in `_headers`
 * @returns {RegExp}
 */
export function matcher(pattern) {
  const source = pattern
    .split('')
    .map((character) => {
      if (character === '*') return '.*'
      return /[a-zA-Z0-9/_-]/.test(character) ? character : `\\${character}`
    })
    .join('')
    // Applied after escaping, so the `\:` an escaped colon produced is what is replaced.
    .replace(/\\:[a-zA-Z0-9_]+/g, '[^/]+')
  return new RegExp(`^${source}$`)
}

/**
 * Parses the file into `{ path, headers, line }`, failing closed on any line it cannot place:
 * each one is pushed onto `problems` rather than skipped. Header names are lowercased.
 *
 * @param {string} text the file's contents
 * @param {{ where: string, what: string, detail: string }[]} problems where unplaceable lines go
 * @returns {{ path: string, headers: Map<string, string>, line: number }[]}
 */
export function parseHeaders(text, problems) {
  const rules = []
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return

    if (line.startsWith('/')) {
      rules.push({ path: line, headers: new Map(), line: index + 1 })
      return
    }

    // Cloudflare also accepts an absolute URL as a rule — `https://site.pages.dev/sw.js`.
    // This parser does not model host patterns, and the failure of *not* saying so is silent
    // and specific: `https://…` contains a colon, so it parses as a header named `https`, and
    // every `Cache-Control` beneath it attaches to whichever rule came before. The absolute
    // rule is then never evaluated, and any complaint names the wrong line.
    //
    // Refused rather than handled, which is the same choice the `:placeholder` matcher makes:
    // there is no rule this project needs whose pattern is a URL, so the safe answer is to
    // reject the form rather than to be clever about it.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(line)) {
      problems.push({
        where: `line ${index + 1}`,
        what: 'an absolute URL as a rule, which this checker does not model',
        detail:
          `${line} — write it as a path pattern instead. Left as a URL it parses as a header ` +
          'called "https", its own headers attach to the rule above it, and nothing here ever ' +
          'checks the path it names.',
      })
      return
    }

    const colon = line.indexOf(':')
    const current = rules.at(-1)
    if (colon === -1 || current === undefined) {
      problems.push({
        where: `line ${index + 1}`,
        what: current === undefined ? 'a header before any path' : 'neither a path nor a header',
        detail: line,
      })
      return
    }
    current.headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
  })
  return rules
}

/**
 * The directives of a policy, as a map from lowercased name to its source list, in the order
 * written.
 *
 * **A repeated directive keeps its first copy**, because that is the one browsers enforce: CSP3
 * ignores a directive whose name has already been seen. Kept last-wins, a policy reading
 * `script-src 'unsafe-eval'; …; script-src 'self'` would look strict while browsers allowed eval.
 * {@link duplicateDirectives} names the repeats, so a check can refuse them outright.
 *
 * @param {string} value a Content-Security-Policy header value
 * @returns {Map<string, string[]>}
 */
export function parsePolicy(value) {
  const directives = new Map()
  for (const [name, sources] of directivesOf(value)) {
    if (!directives.has(name)) directives.set(name, sources)
  }
  return directives
}

/**
 * The directives a policy names more than once, each once, in the order first repeated. Browsers
 * ignore every copy after the first, so a repeat is at best dead text and at worst a reader's
 * mistake about which sources are in force.
 *
 * @param {string} value a Content-Security-Policy header value
 * @returns {string[]}
 */
export function duplicateDirectives(value) {
  const seen = new Set()
  const repeated = new Set()
  for (const [name] of directivesOf(value)) {
    if (seen.has(name)) repeated.add(name)
    seen.add(name)
  }
  return [...repeated]
}

/** Every directive as written, repeats included: `[lowercased name, sources]`. */
function directivesOf(value) {
  const all = []
  for (const part of value.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/)
    if (name !== undefined && name !== '') all.push([name.toLowerCase(), sources])
  }
  return all
}
