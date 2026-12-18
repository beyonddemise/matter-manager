/**
 * A day as the app shows it in this browser, for tests that state a date.
 *
 * The app formats every deadline with `Intl.DateTimeFormat(locale, { dateStyle: 'medium' })`
 * (`dateText`, the billing dates, the upgrade dialog) in the browser's own time zone. The test
 * instants are noon UTC, which is already the next day east of UTC+12, so a hard-coded
 * "Oct 26, 2026" fails there although the page is right. Formatting the expectation the same
 * way keeps the check about the words around the date, wherever the browser runs.
 *
 * @param when epoch seconds, as the contract writes deadlines, or an ISO instant
 * @param locale the interface language the assertion is in
 */
export function shownDay(when: number | string, locale: 'en' | 'de' = 'en'): string {
  const time = typeof when === 'number' ? when * 1000 : Date.parse(when)
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(time)
}
