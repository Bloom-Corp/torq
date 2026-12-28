// `GET /v1/dash/items` for one app with no state filter walks (app_id, number) instead of sorting by id (dash-items.ts).
// The answers must be the ones ordering by id gives, which holds while number order is id order inside an app.
import { beforeEach, describe, expect, it } from 'vitest'
import type { ItemsResponse } from 'torq-protocol'
import { clearChecks, counts, release, run } from './checks-helpers'
import { adminHeaders, consoleCall } from './console-helpers'
import { clearFeedback, reportOf, send, setFeedback } from './feedback-helpers'
import { freshApp } from './helpers'
import { env } from './target'

beforeEach(async () => {
  await clearChecks()
  await clearFeedback()
})

interface Row {
  id: number
  app_id: string
  number: number
  kind: string
  severity: string
  state: string
  assignee: string | null
}

const allRows = async () =>
  (await env.DB.prepare('SELECT id, app_id, number, kind, severity, state, assignee FROM items ORDER BY id').all<Row>())
    .results

async function list(params: Record<string, string>): Promise<ItemsResponse> {
  const response = await consoleCall(`/v1/dash/items?${new URLSearchParams(params)}`, { headers: adminHeaders })
  expect(response.status).toBe(200)
  return (await response.json()) as ItemsResponse
}

describe('item numbers and ids', () => {
  it('rise together in each app through reports, checks and deletions', async () => {
    const apps = [freshApp(), freshApp()]
    const releases: string[] = []
    for (const appId of apps) {
      releases.push(await release({ appId }))
      await setFeedback(appId)
    }
    const report = async (appId: string) =>
      expect((await send(appId, { report: reportOf(appId), screenshot: null })).status).toBe(200)
    for (const appId of [...apps, ...apps]) await report(appId)
    // A check's alert takes its number from the same counter as a report.
    for (const id of releases) await counts(id, { downloaded: 100, applied: 50, failed: 50 })
    await run()
    // The newest item of the first app is deleted: its number is not used again.
    await env.DB.prepare('DELETE FROM items WHERE id = (SELECT MAX(id) FROM items WHERE app_id = ?)')
      .bind(apps[0])
      .run()
    for (const appId of apps) await report(appId)

    const rows = await allRows()
    expect(rows.some((row) => row.kind !== 'feedback')).toBe(true)
    for (const appId of apps) {
      const numbers = rows.filter((row) => row.app_id === appId).map((row) => row.number)
      expect(numbers.length).toBeGreaterThanOrEqual(3)
      expect(numbers).toEqual([...numbers].sort((a, b) => a - b))
    }
  })
})

describe('GET /v1/dash/items answers', () => {
  it('match a filter and sort by id, for random items, filters and cursors', async () => {
    // A fixed seed, so a failure repeats.
    let seed = 7
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647
      return seed % n
    }
    const pick = <T>(values: readonly T[]) => values[random(values.length)] as T
    const apps = ['order-a', 'order-b', 'order-c']
    const kinds = ['feedback', 'failure_rate']
    const severities = ['report', 'alert']
    const states = ['open', 'acknowledged', 'resolved']

    await env.DB.batch(
      Array.from({ length: 300 }, () => {
        const appId = pick(apps)
        return env.DB.prepare(
          `INSERT INTO items (app_id, number, kind, severity, state, assignee, title, first_at, last_at)
           VALUES (?1, (SELECT COALESCE((SELECT last FROM item_counters WHERE app_id = ?1), 0) + 1), ?2, ?3, ?4, ?5,
             't', '2026-01-01', '2026-01-01')`,
        ).bind(appId, pick(kinds), pick(severities), pick(states), pick(['sam', null, null]))
      }),
    )
    const before = (await allRows()).map((row) => row.id)
    // Erased items leave holes, and some of the cursors below point into them.
    await env.DB.batch(
      Array.from({ length: 40 }, () => env.DB.prepare('DELETE FROM items WHERE id = ?').bind(pick(before))),
    )
    await env.DB.prepare('INSERT INTO item_tags (item_id, tag) SELECT id, ? FROM items WHERE id % 5 = 0')
      .bind('crash')
      .run()
    const rows = await allRows()
    const key = (row: { app_id: string; number: number }) => `${row.app_id}#${row.number}`
    const idOf = new Map(rows.map((row) => [key(row), row.id]))

    const filters = { appId: [...apps, 'nobody'], state: states, kind: kinds, severity: severities, assignee: ['sam'] }
    for (let i = 0; i < 300; i++) {
      const params: Record<string, string> = { limit: String(1 + random(30)) }
      // Mostly one app and no state, which is the walk by number.
      for (const [name, values] of Object.entries(filters)) {
        if (random(100) < (name === 'appId' ? 80 : 20)) params[name] = pick(values)
      }
      // A cursor: none, an item's id, an erased id, another app's id, or one past the newest.
      if (random(4) > 0) params.before = String(random(10) === 0 ? 1_000_000 : pick(before))

      const matching = rows
        .filter(
          (row) =>
            (params.appId === undefined || row.app_id === params.appId) &&
            (params.state === undefined || row.state === params.state) &&
            (params.kind === undefined || row.kind === params.kind) &&
            (params.severity === undefined || row.severity === params.severity) &&
            (params.assignee === undefined || row.assignee === params.assignee) &&
            (params.before === undefined || row.id < Number(params.before)),
        )
        .sort((a, b) => b.id - a.id)
        .slice(0, Number(params.limit))
      const body = await list(params)
      const label = JSON.stringify(params)
      expect(
        body.items.map((item) => key({ app_id: item.appId, number: item.number })),
        label,
      ).toEqual(matching.map(key))
      expect(
        body.items.map((item) => item.tags),
        label,
      ).toEqual(matching.map((row) => (idOf.get(key(row))! % 5 === 0 ? ['crash'] : [])))
      expect(body.nextBefore, label).toBe(matching.length === Number(params.limit) ? matching.at(-1)!.id : undefined)
    }
  })
})
