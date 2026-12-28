// D1 reports `meta.rows_read`; the SQLite adapter reports 0, so the cost of one app's item list is checked on
// Cloudflare only.
import { beforeEach, describe, expect, it } from 'vitest'
import type { ItemsResponse } from 'torq-protocol'
import { clearChecks } from '../checks-helpers'
import { adminHeaders, consoleCall } from '../console-helpers'
import { env } from '../target'

beforeEach(clearChecks)

/** Asks the real handler, and adds up the rows its batch read. */
async function list(query: string): Promise<{ body: ItemsResponse; read: number }> {
  let read = 0
  const DB = {
    prepare: (sql: string) => env.DB.prepare(sql),
    batch: async (statements: D1PreparedStatement[]) => {
      const results = await env.DB.batch(statements)
      for (const result of results) read += result.meta.rows_read
      return results
    },
  } as unknown as D1Database
  const response = await consoleCall(`/v1/dash/items?${query}`, { headers: adminHeaders }, { DB })
  expect(response.status).toBe(200)
  return { body: (await response.json()) as ItemsResponse, read }
}

describe('what a page of one app’s items costs when the app has many', () => {
  it('reads about a page of rows, not every item, for the first page and the pages after it', async () => {
    const insert = (appId: string, number: number) =>
      env.DB.prepare(
        `INSERT INTO items (app_id, number, kind, severity, state, title, first_at, last_at)
         VALUES (?, ?, 'feedback', 'report', 'resolved', 't', '2026-01-01', '2026-01-01')`,
      ).bind(appId, number)
    await env.DB.batch(Array.from({ length: 1000 }, (_, i) => insert('cost-app', i + 1)))
    await env.DB.batch(Array.from({ length: 100 }, (_, i) => insert('other-app', i + 1)))

    // About 300 rows: the 100 of the page, again for their tags, and a tag lookup each. The sort read all 1,000.
    for (const query of ['appId=cost-app', 'appId=cost-app&kind=feedback']) {
      const first = await list(`${query}&limit=100`)
      expect(first.body.items.map((item) => item.number).slice(0, 2)).toEqual([1000, 999])
      expect(first.read, query).toBeLessThanOrEqual(350)
      const second = await list(`${query}&limit=100&before=${first.body.nextBefore}`)
      expect(second.body.items[0]!.number).toBe(900)
      expect(second.read, query).toBeLessThanOrEqual(350)
    }

    // A cursor whose item was erased still gives the next page. The walk then starts at the newest item.
    const { body } = await list('appId=cost-app&limit=100')
    await env.DB.prepare('DELETE FROM items WHERE id = ?').bind(body.nextBefore!).run()
    const after = await list(`appId=cost-app&limit=100&before=${body.nextBefore}`)
    expect(after.body.items[0]!.number).toBe(900)
    expect(after.read).toBeLessThanOrEqual(550)
  })
})
