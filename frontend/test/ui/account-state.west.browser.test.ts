import { render } from 'lit'
import { describe, expect, it } from 'vitest'
import { planChangeOf, utcDayText } from '../../src/ui/account-state.js'
import { renderAccountState } from '../../src/ui/views/account-billing.js'
import { dateText } from '../../src/ui/views/projects-text.js'

/**
 * The days an operator picks (`freeUntil`, `complimentary.endsAt`, #432) west of UTC, where a
 * date-only value formatted in the browser's own zone reads as the day before (#354). Run by the
 * `ui-west` project, whose page clock is America/Los_Angeles.
 */
describe('an operator’s day, west of UTC', () => {
  it('is the day the operator picked, not the evening before', () => {
    // The guard: this zone really is behind UTC, so the test could fail.
    expect(
      new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(Date.parse('2027-04-30')),
    ).toBe('Apr 29, 2027')
    expect(utcDayText('2027-04-30', 'en')).toBe('Apr 30, 2027')
    expect(utcDayText('2027-02-15', 'de')).toBe('15.02.2027')
  })

  it('says a complimentary plan’s end as the same day in every notice, not the evening before', () => {
    const change = planChangeOf(
      {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'free', at: '2027-02-15T00:00:00Z', kind: 'comp-end' },
        complimentary: { endsAt: '2027-02-15', endsTo: 'free' },
      },
      undefined,
    )
    if (change === undefined) throw new Error('no change read')

    expect(change.utcDay).toBe(true)
    // The guard: said locally, this moment is the day before here.
    expect(dateText(change.at)).toBe('Feb 14, 2027')
    // The notices (account page and Projects page) say it as the operator's day, as the headline does.
    expect(dateText(change.at, change.utcDay === true)).toBe(utcDayText('2027-02-15', 'en'))
  })

  it('keeps a Stripe downgrade a moment, said in the reader’s own zone', () => {
    const change = planChangeOf(
      {
        state: 'changing',
        plan: 'pro',
        change: { plan: 'home', at: '2027-01-14T03:00:00Z', kind: 'downgrade' },
      },
      undefined,
    )

    expect(change).not.toHaveProperty('utcDay')
  })

  it('names one day for a cancellation during a free extension, in the headline and the warning', () => {
    const host = document.createElement('div')
    render(
      renderAccountState({
        state: 'changing',
        plan: 'pro',
        freeUntil: '2027-04-30',
        change: { plan: 'free', at: '2027-04-30T00:00:00Z', kind: 'cancel' },
      }),
      host,
    )
    const headline = host.querySelector('[data-account-headline]')?.textContent ?? ''
    const warning = host.querySelector('[data-plan-change]')?.textContent ?? ''
    const day = dateText(Date.parse('2027-04-30T00:00:00Z') / 1000)

    // The guard: here, that moment is the evening before the operator's day.
    expect(day).toBe('Apr 29, 2027')
    expect(headline).toContain(day)
    expect(warning).toContain(day)
  })
})
