#!/usr/bin/env node
/**
 * Checks that the deployed application serves the security headers `public/_headers` sets for
 * `/*`: the Content-Security-Policy, directive by directive, and the others as written (#148).
 *
 * `npm run probe:runtime` asserts the policy against a local server, and `npm run check:deploy`
 * checks the file. Neither can see what Cloudflare Pages actually sends, which is what this
 * asks: it fetches the live page and compares.
 *
 * **Run by hand, and not in CI.** It checks a deployment, not the code: its answer depends on
 * what is deployed and on the network, so a red here says nothing about a pull request. Run it
 * after a deployment, and as part of the release checklist (`docs/release-1.0-checklist.md`).
 *
 * Usage:  npm run check:live-csp [-- --url <url>]
 *
 * The default URL is the production application, `https://app.matter-manager.io/` (PRODUCT.md,
 * "Web addresses"). `--url` checks another deployment, such as a preview
 * `<branch>.matter-manager-app.pages.dev` (README, "Deployment").
 *
 * The request carries nothing about whoever runs it: no cookie, no credential, and a generic
 * User-Agent.
 *
 * Exit status: 0 when every header matches, 1 on any difference or when the page could not be
 * read.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseHeaders } from './lib/headers-file.mjs'
import { compareHeaders, formatFindings } from './lib/live-headers.mjs'

/** The production application (PRODUCT.md, "Web addresses"). */
const PRODUCTION = 'https://app.matter-manager.io/'

/** The rule whose headers apply to every path, the shell included. */
const ALL_PATHS = '/*'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const file = join(root, 'public/_headers')

const urlIndex = process.argv.indexOf('--url')
const url = urlIndex === -1 ? PRODUCTION : process.argv[urlIndex + 1]
if (url === undefined || !URL.canParse(url)) {
  console.error('--url needs an absolute URL, such as https://app.matter-manager.io/')
  process.exit(1)
}

const problems = []
const rule = parseHeaders(readFileSync(file, 'utf8'), problems).find(
  (candidate) => candidate.path === ALL_PATHS,
)
if (problems.length > 0 || rule === undefined || rule.headers.size === 0) {
  console.error(`${file} could not be read as a rule for ${ALL_PATHS} with headers.`)
  for (const problem of problems) console.error(`  ${problem.where}: ${problem.what}`)
  console.error('Run npm run check:deploy for the details.')
  process.exit(1)
}

let response
try {
  response = await fetch(url, {
    headers: { 'user-agent': 'matter-manager-release-check' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  })
} catch (error) {
  console.error(`Could not fetch ${url}: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

console.log(`Fetched ${response.url} (${response.status})`)
if (!response.ok) {
  console.error('Not a success, so the headers are not the ones the application is served with.')
  process.exit(1)
}

const findings = compareHeaders(rule.headers, response.headers)
if (findings.length === 0) {
  const names = [...rule.headers.keys()].join(', ')
  console.log(`live headers: ok (${names} as in public/_headers for ${ALL_PATHS})`)
  process.exit(0)
}

console.error(
  `\n${response.url} does not serve what public/_headers sets for ${ALL_PATHS}.` +
    '\n"-" is in _headers and not served; "+" is served and not in _headers.\n',
)
for (const line of formatFindings(findings)) console.error(line)
process.exit(1)
