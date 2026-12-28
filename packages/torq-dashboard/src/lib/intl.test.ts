import { afterAll, describe, expect, test } from 'bun:test'
import { dateFormat, numberFormat, relativeFormat } from './intl'
import { formatClock, formatFull } from './time'

const home = new Intl.DateTimeFormat().resolvedOptions().timeZone

/** What a laptop does when it moves: the zone changes under a page that stays open. The page draws again later. */
async function moveTo(timeZone: string) {
  process.env.TZ = timeZone
  await Promise.resolve()
}

afterAll(() => moveTo(home))

const clock = { hour: '2-digit', minute: '2-digit' } as const

describe('kept formatters', () => {
  test('the same kind, locale and options give the same formatter', () => {
    expect(dateFormat('en-GB', clock)).toBe(dateFormat('en-GB', { ...clock }))
    expect(dateFormat(undefined, clock)).toBe(dateFormat(undefined, clock))
    expect(numberFormat('en-GB', { maximumFractionDigits: 0 })).toBe(
      numberFormat('en-GB', { maximumFractionDigits: 0 }),
    )
    expect(relativeFormat('en', { style: 'short' })).toBe(relativeFormat('en', { style: 'short' }))
  })

  test('another locale or other options give another formatter', () => {
    const one = { minimumFractionDigits: 1 }
    expect(numberFormat('de-DE', one).format(1234.5)).toBe('1.234,5')
    expect(numberFormat('en-GB', one).format(1234.5)).toBe('1,234.5')
    expect(numberFormat('en-GB', { maximumFractionDigits: 0 }).format(1234.5)).toBe('1,235')
    expect(dateFormat('en-US', clock)).not.toBe(dateFormat('en-GB', clock))
    expect(dateFormat('en-GB', { ...clock, timeZone: 'UTC' })).not.toBe(dateFormat('en-GB', clock))
  })

  test('an empty locale is still refused after the browser locale is kept', () => {
    numberFormat(undefined, {})
    expect(() => numberFormat('', {})).toThrow(RangeError)
  })

  test("a change of the browser's language builds them again", () => {
    const before = numberFormat(undefined, {})
    dispatchEvent(new Event('languagechange'))
    expect(numberFormat(undefined, {})).not.toBe(before)
  })

  test('local times follow the computer to another time zone, and back', async () => {
    const then = new Date('2026-12-03T14:05:00Z')
    await moveTo('Europe/London')
    const london = dateFormat('en-GB', clock)
    expect(formatClock(then, 'en-GB')).toBe('14:05')
    expect(formatFull(then, 'en-GB')).toEndWith('14:05 UTC')

    await moveTo('Asia/Kolkata')
    expect(formatClock(then, 'en-GB')).toBe('19:35')
    expect(formatFull(then, 'en-GB')).toMatch(/19:35 \(.*14:05 UTC\)$/)

    await moveTo('Europe/London')
    expect(formatClock(then, 'en-GB')).toBe('14:05')
    expect(dateFormat('en-GB', clock)).toBe(london)
  })

  test('a UTC format is kept through a change of zone', async () => {
    await moveTo('Europe/London')
    const utc = dateFormat('en-GB', { ...clock, timeZone: 'UTC' })
    await moveTo('Asia/Kolkata')
    expect(dateFormat('en-GB', { ...clock, timeZone: 'UTC' })).toBe(utc)
  })
})
