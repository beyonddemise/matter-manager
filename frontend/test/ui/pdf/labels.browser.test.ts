import { PDFDocument, StandardFonts } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import {
  AVERY_L7160,
  BROTHER_DK11209,
  browseDevices,
  type DeviceDocument,
  LABEL_ROLLS,
  type LabelStock,
  MM,
  type StoredDevice,
} from '../../../src/domain/index.js'
import { buildLabelPdf, type LabelOptions, labelColumns } from '../../../src/ui/pdf/labels.js'
import { DRAFTS } from './draft-words.js'
import { extractPlacedText } from './text-extraction.js'

/** The verified reference device; see `test/domain/matter/payload.test.ts`. */
const PAYLOAD = 'MT:Y.K9042C00KA0648G00'

const OPTIONS: LabelOptions = {
  stock: AVERY_L7160,
  title: 'Labels',
  noQrCode: 'Filed from a pairing code',
  withoutRoom: 'Without a room',
  drafts: DRAFTS,
}

/** The room line's size, in points, as `labels.ts` draws it. */
const DETAIL_SIZE = 7

/** The width an L7160 label's text column has, as `labels.ts` draws it. */
const TEXT_WIDTH = labelColumns(AVERY_L7160.labelWidth, AVERY_L7160.labelHeight).textWidth

const lamp: DeviceDocument = {
  _id: 'device:lamp',
  _rev: '1-a',
  updatedAt: '2026-08-19T08:00:00.000Z',
  type: 'device',
  name: 'Studio lamp',
  room: 'Attic/Studio',
  payload: PAYLOAD,
  manualCode: '34970112332',
  installedAt: '2026-08-19',
  addedAt: '2026-08-19T08:00:00.000Z',
  disabled: false,
  remarks: [],
}

/** The room lines of a sheet with one label for `lamp` in a room at `path`. */
async function roomLines(path: string) {
  const bytes = await buildLabelPdf(browseDevices([{ ...lamp, room: path }]), OPTIONS)
  return (await extractPlacedText(bytes)).filter((line) => line.size === DETAIL_SIZE)
}

/**
 * #238: a label names its room as the device list and the inventory do since #242. `Attic/Studio`
 * reads as a file name on a fuse box; `Attic › Studio` reads as a place.
 */
describe('the room on a label', () => {
  it('is printed as a breadcrumb', async () => {
    const texts = (await roomLines('Attic/Studio')).map((line) => line.text)
    expect(texts).toContain('Attic › Studio')
    expect(texts).not.toContain('Attic/Studio')
  })

  it('is cut to the label’s text width, ending in an ellipsis', async () => {
    const path = 'Ground Floor/East Wing/Utility Room/Behind the Washing Machine'
    const [line] = (await roomLines(path)).filter((placed) => placed.text.startsWith('Ground'))
    expect(line?.text.startsWith('Ground Floor › East Wing')).toBe(true)
    expect(line?.text.endsWith('…')).toBe(true)

    const font = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica)
    expect(font.widthOfTextAtSize(line?.text ?? '', DETAIL_SIZE)).toBeLessThanOrEqual(TEXT_WIDTH)
  })
})

describe('a draft on a label (#358)', () => {
  it('says Draft in its name line, and says it has no code where the QR would be', async () => {
    const draft: StoredDevice = {
      _id: 'device:d',
      _rev: '1-a',
      updatedAt: '2026-11-24T08:00:00.000Z',
      type: 'device',
      status: 'draft',
      name: 'Fan',
      addedAt: '2026-11-24T08:00:00.000Z',
      disabled: false,
      remarks: [],
    }
    const bytes = await buildLabelPdf(browseDevices([draft, lamp]), OPTIONS)
    const texts = (await extractPlacedText(bytes)).map((line) => line.text)

    expect(texts).toContain('Draft: Fan')
    expect(texts).toContain('No setup code yet')
    expect(texts).toContain('Studio lamp')
  })
})

/**
 * #469: a label printer is driven through the OS print dialog, one label per page. The driver
 * reads the media size from the page, and its head does not reach the tape's edge, so both the
 * page size and the stock's inset are what decide whether the code comes out whole.
 */
describe('a label for a label printer', () => {
  it('is one page per device, exactly the size of the label', async () => {
    const other = { ...lamp, _id: 'device:fan', name: 'Fan' }
    const bytes = await buildLabelPdf(browseDevices([lamp, other]), {
      ...OPTIONS,
      stock: BROTHER_DK11209,
    })
    const pages = (await PDFDocument.load(bytes)).getPages()

    expect(pages).toHaveLength(2)
    for (const page of pages) {
      const { width, height } = page.getSize()
      expect(width / MM).toBeCloseTo(62, 2)
      expect(height / MM).toBeCloseTo(29, 2)
    }
  })

  it.each(LABEL_ROLLS)('sizes the code to what $code prints', (stock: LabelStock) => {
    // The QR includes its quiet zone, so it must fit the printable band whole.
    const { qrSize, textWidth } = labelColumns(stock.labelWidth, stock.labelHeight, stock.inset)
    expect(qrSize).toBeLessThanOrEqual(stock.labelHeight - 2 * stock.inset + 0.001)
    expect(textWidth).toBeGreaterThan(25 * MM)
  })

  it.each(LABEL_ROLLS)('keeps every line of text inside the inset on $code', async (stock) => {
    const bytes = await buildLabelPdf(browseDevices([lamp]), { ...OPTIONS, stock })
    const lines = await extractPlacedText(bytes)

    expect(lines.map((line) => line.text)).toContain('34970112332')
    for (const line of lines) {
      // Helvetica's descender is about a fifth of the size, its cap height under three quarters.
      expect(line.y - line.size * 0.25).toBeGreaterThanOrEqual(stock.inset)
      expect(line.y + line.size * 0.75).toBeLessThanOrEqual(stock.labelHeight - stock.inset)
    }
  })

  it('places a sheet label as before', () => {
    // The default inset is the sheets' 2mm, so the existing layout does not move.
    expect(labelColumns(AVERY_L7160.labelWidth, AVERY_L7160.labelHeight)).toEqual(
      labelColumns(AVERY_L7160.labelWidth, AVERY_L7160.labelHeight, AVERY_L7160.inset),
    )
  })
})
