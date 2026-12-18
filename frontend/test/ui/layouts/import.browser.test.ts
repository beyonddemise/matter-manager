/**
 * Preparing a chosen file for import (#143, spec *Import*): checks 1 to 9, each with its own
 * message, and what a plan that passes becomes: the sanitised bytes that are stored, their
 * digest. The head is the domain's (`planNewLayout`).
 *
 * The sanitiser's own corpus is `sanitise.browser.test.ts`. What is tested here is the import's
 * side of it: the size refused before a byte is read, every refusal named in words, the removal
 * summary, and that only sanitised bytes are ever offered for storage.
 */
import { describe, expect, it } from 'vitest'
import { type ImportProblem, type PlanChoice, preparePlan } from '../../../src/ui/layouts/import.js'
import { planProblemText, removedText } from '../../../src/ui/layouts/plan-messages.js'
import { PLAN_MAX_BYTES, type PlanProblem } from '../../../src/ui/layouts/sanitise.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

const file = (text: string | Uint8Array): File =>
  new File([text as BlobPart], 'plan.svg', { type: 'image/svg+xml' })

const refused = async (choice: Promise<PlanChoice>): Promise<ImportProblem> => {
  const result = await choice
  if (result.ok) throw new Error('expected the plan to be refused')
  return result.problem
}

const deep = (levels: number): string =>
  `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10">${'<g>'.repeat(levels)}<rect width="1" height="1"/>${'</g>'.repeat(levels)}</svg>`

/** One file per check, refused by that check. */
const REFUSED: readonly [string, Uint8Array | string, PlanProblem['kind']][] = [
  ['not UTF-8', new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0xff, 0xfe]), 'not-utf8'],
  ['malformed', `<svg xmlns="${SVG_NS}" viewBox="0 0 1 1"><rect>`, 'malformed'],
  ['not an SVG', '<html xmlns="http://www.w3.org/1999/xhtml"/>', 'not-svg'],
  ['a DOCTYPE', `<!DOCTYPE svg><svg xmlns="${SVG_NS}" viewBox="0 0 1 1"/>`, 'doctype'],
  ['too deep', deep(70), 'too-deep'],
  ['no geometry', `<svg xmlns="${SVG_NS}"><rect width="1" height="1"/></svg>`, 'no-geometry'],
  [
    'nothing drawable',
    `<svg xmlns="${SVG_NS}" viewBox="0 0 1 1"><script>1</script></svg>`,
    'nothing-drawable',
  ],
]

describe('preparing a plan for import', () => {
  it('refuses a file over 2 MiB by its size, before reading it', async () => {
    const huge = {
      size: PLAN_MAX_BYTES + 1,
      arrayBuffer: () => Promise.reject(new Error('read a file it should have refused')),
    } as unknown as Blob
    expect(await refused(preparePlan(huge))).toEqual({
      kind: 'too-large',
      bytes: PLAN_MAX_BYTES + 1,
    })
  })

  it.each(REFUSED)('refuses a plan that is %s', async (_name, content, kind) => {
    expect((await refused(preparePlan(file(content)))).kind).toBe(kind)
  })

  it('stores only the sanitised plan, and says what was removed', async () => {
    const result = await preparePlan(
      file(
        `<svg xmlns="${SVG_NS}" width="300" height="150"><script>alert(1)</script>` +
          `<rect width="10" height="10" onclick="x()" onmouseover="y()"/></svg>`,
      ),
    )
    if (!result.ok) throw new Error(`refused: ${result.problem.kind}`)
    const stored = new TextDecoder().decode(result.plan.bytes)
    expect(stored).not.toContain('script')
    expect(stored).not.toContain('onclick')
    // The geometry is normalised onto the root, as the sanitiser leaves it.
    expect(stored).toContain('viewBox="0 0 300 150"')
    expect(result.plan.viewBox).toEqual([0, 0, 300, 150])
    expect(result.plan.removed.scripts).toBe(1)
    expect(result.plan.removed.eventHandlers).toBe(2)
    // The digest is of exactly the bytes stored.
    const hash = await crypto.subtle.digest('SHA-256', result.plan.bytes as BufferSource)
    const base64 = btoa(String.fromCharCode(...new Uint8Array(hash)))
    expect(result.plan.digest).toBe(`sha256-${base64}`)
  })
})

describe('a plan that sanitising makes too large', () => {
  it('is refused at import, not stored to be refused on every render', async () => {
    // Sanitising writes style attributes back from the CSSOM: `fill:#000` becomes
    // `fill: rgb(0, 0, 0);`. A drawing just under the limit can come out over it, and a stored
    // plan over the limit is one the layout view refuses every time it renders.
    const rect = '<rect width="1" height="1" style="fill:#000;stroke:#fff"/>'
    const text = `<svg xmlns="${SVG_NS}" viewBox="0 0 10 10">${rect.repeat(30_000)}</svg>`
    expect(new TextEncoder().encode(text).length).toBeLessThan(PLAN_MAX_BYTES)
    const problem = await refused(preparePlan(file(text)))
    expect(problem.kind).toBe('too-large-after-cleaning')
    expect(planProblemText(problem)).toContain('larger than 2 MB once cleaned')
  }, 60_000)
})

describe('the messages', () => {
  const problems: ImportProblem[] = [
    { kind: 'too-large', bytes: PLAN_MAX_BYTES + 1 },
    { kind: 'too-large-after-cleaning', bytes: PLAN_MAX_BYTES + 1 },
    { kind: 'unstable' },
    { kind: 'viewer-unavailable' },
    { kind: 'unreadable' },
    { kind: 'not-utf8' },
    { kind: 'malformed' },
    { kind: 'not-svg' },
    { kind: 'doctype' },
    { kind: 'too-many-elements', count: 100_001 },
    { kind: 'too-deep', depth: 70 },
    { kind: 'no-geometry' },
    { kind: 'use-cycle' },
    { kind: 'too-many-instances', count: 2_000_000 },
    { kind: 'nothing-drawable' },
  ]

  it('names every refusal in a sentence of its own', () => {
    const texts = problems.map(planProblemText)
    for (const text of texts) expect(text.trim()).not.toBe('')
    expect(new Set(texts).size).toBe(problems.length)
  })

  it('counts what was removed in words, leaving out what was not', () => {
    const counts = {
      scripts: 2,
      embeddedContent: 0,
      animations: 0,
      links: 0,
      eventHandlers: 14,
      unsafeUrls: 0,
      externalReferences: 1,
      styleRules: 0,
      reservedNames: 0,
      otherElements: 0,
      otherAttributes: 0,
    }
    expect(removedText(counts)).toBe(
      'Removed: 2 scripts, 14 event handlers, and 1 external reference.',
    )
    expect(removedText({ ...counts, scripts: 0, eventHandlers: 0, externalReferences: 0 })).toBe(
      undefined,
    )
  })
})
