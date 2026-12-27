/**
 * `Intl` formatters are slow to build (up to about 0.1 ms each in WebKit, and one relative time needs three) and long
 * lists ask for the same ones on every row, so each is built once and kept, by kind, locale and options.
 *
 * A date format with no `timeZone` stays in the zone it was made in, so its key holds the current zone. The zone is read
 * once in each run of code, not once per date: a laptop that changes zone is right the next time the page draws.
 */
const kept = new Map<string, unknown>()

// With no locale a formatter takes the browser's, so start again when that changes.
globalThis.addEventListener?.('languagechange', () => kept.clear())

function keep<T>(kind: string, locale: string | undefined, options: object, make: () => T): T {
  const key = `${kind} ${JSON.stringify([locale, options])}`
  let found = kept.get(key) as T | undefined
  if (found === undefined) kept.set(key, (found = make()))
  return found
}

let zone: string | undefined

function currentZone(): string {
  if (zone === undefined) {
    zone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    queueMicrotask(() => (zone = undefined))
  }
  return zone
}

export function dateFormat(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const kind = `date ${options.timeZone ?? currentZone()}`
  return keep(kind, locale, options, () => new Intl.DateTimeFormat(locale, options))
}

export function numberFormat(locale: string | undefined, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  return keep('number', locale, options, () => new Intl.NumberFormat(locale, options))
}

export function relativeFormat(locale: string, options: Intl.RelativeTimeFormatOptions): Intl.RelativeTimeFormat {
  return keep('relative', locale, options, () => new Intl.RelativeTimeFormat(locale, options))
}
