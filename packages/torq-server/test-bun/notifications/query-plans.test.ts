// The reads that list installs and messages, straight against the database: which index each takes, and that pages of
// the log join up where many messages share a time.
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { listInbox } from '../../src/notifications/inbox'
import { listInstalls } from '../../src/notifications/installs'
import { listMessages, parseLogQuery, readRun } from '../../src/notifications/log'
import { MIGRATIONS } from '../helpers'

/** A migrated database, and the plan of each statement run on it since the last `plans()`. */
function recorded() {
  const db = new Database(':memory:')
  for (const name of readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(join(MIGRATIONS, name), 'utf8'))
  }
  const statements: string[] = []
  const query = db.query.bind(db)
  Object.assign(db, {
    query: (sql: string) => {
      statements.push(sql)
      return query(sql)
    },
  })
  const plans = () =>
    statements.splice(0).map((sql) => {
      const count = new Set(sql.match(/\?\d+/g)).size || sql.split('?').length - 1
      const statement = db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      const steps = statement.all(...Array<string>(count).fill('x')) as { detail: string }[]
      statement.finalize()
      return steps.map((step) => step.detail).join(' | ')
    })
  return { db, plans }
}

const log = (db: Database, query: string) => listMessages(db, 'shop', parseLogQuery(new URLSearchParams(query)))
const CURSOR = 'cursor=2026-12-01T00:00:00.000Z~x'

describe('query plans', () => {
  test.each(['', 'workflow=a', 'status=sent', 'workflow=a&status=sent'])(
    'the log with "%s" reads in date order and seeks to the cursor',
    (query) => {
      const { db, plans } = recorded()
      log(db, query)
      log(db, `${query}&${CURSOR}`)
      expect(plans()).toEqual([
        'SEARCH notify_messages USING INDEX notify_messages_log (app_id=?)',
        'SEARCH notify_messages USING INDEX notify_messages_log (app_id=? AND created_at<?)',
      ])
    },
  )

  test.each(['', CURSOR])('the log of one recipient reads only their messages (%s)', (cursor) => {
    const { db, plans } = recorded()
    log(db, `recipient=u:ana&${cursor}`)
    expect(plans()[0]).toStartWith(
      'SEARCH notify_messages USING INDEX notify_messages_recipient (app_id=? AND recipient=?)',
    )
  })

  test.each(['unread', 'all', 'archived'] as const)('the %s inbox reads only the recipient’s messages', (status) => {
    const { db, plans } = recorded()
    listInbox(db, 'shop', 'u:ana', { status, before: null, limit: 20 })
    const taken = plans()
    expect(taken).toHaveLength(3)
    for (const plan of taken) {
      expect(plan).toContain('notify_messages_recipient (app_id=? AND recipient=? AND channel=?)')
    }
  })

  test('a run’s messages are found by the run', () => {
    const { db, plans } = recorded()
    db.exec(`INSERT INTO notify_runs (id, trigger_id, app_id, workflow_key, version, recipient, state, step,
      created_at, updated_at) VALUES ('r', 't', 'shop', 'k', 1, 'u:ana', 'done', 0, 'x', 'x')`)
    readRun(db, 'shop', 'r')
    expect(plans().at(-1)).toContain('notify_messages_run (run_id=?)')
  })

  test('installs are listed in id order, and one user’s by the user', () => {
    const { db, plans } = recorded()
    const all = { user: null, install: null, cursor: null }
    listInstalls(db, 'shop', all)
    listInstalls(db, 'shop', { ...all, cursor: 'c' })
    listInstalls(db, 'shop', { ...all, user: 'ana' })
    listInstalls(db, 'shop', { ...all, user: 'ana', cursor: 'c' })
    listInstalls(db, 'shop', { ...all, user: 'ana', install: 'i' })
    const [first, next, user, userNext, one] = plans()
    expect(first).toBe('SEARCH notify_installs USING INDEX notify_installs_app (app_id=?)')
    expect(next).toBe('SEARCH notify_installs USING INDEX notify_installs_app (app_id=? AND install_id>?)')
    for (const plan of [user, userNext]) expect(plan).toContain('notify_installs_user (app_id=? AND user_id=?)')
    expect(one).toContain('(install_id=?)')
  })
})

describe('log pages', () => {
  test('join up with every message once when many share a time', () => {
    const { db } = recorded()
    const insert = db.query(
      `INSERT INTO notify_messages (id, app_id, workflow_key, channel, recipient, status, created_at, updated_at)
       VALUES (?, ?, 'k', 'push', ?, 'sent', ?, 'x')`,
    )
    const expected: { id: string; at: string; recipient: string }[] = []
    for (let n = 0; n < 500; n++) {
      // Ids out of time order, seven times shared between them, and another app's messages in between.
      const id = `m${(n * 7919) % 1000}`.padEnd(5, '-')
      const at = `2026-12-0${1 + (n % 7)}T00:00:00.000Z`
      const recipient = n % 3 === 0 ? 'u:ana' : 'u:ben'
      insert.run(id, 'shop', recipient, at)
      insert.run(`other-${n}`, 'other', recipient, at)
      expected.push({ id, at, recipient })
    }
    expected.sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1))
    for (const [query, matches] of [
      ['', () => true],
      ['recipient=u:ana', (message) => message.recipient === 'u:ana'],
    ] as [string, (message: (typeof expected)[number]) => boolean][]) {
      const ids: string[] = []
      let cursor: string | null = null
      do {
        const page = log(db, cursor === null ? query : `${query}&cursor=${encodeURIComponent(cursor)}`)
        ids.push(...page.items.map((item) => item.id))
        cursor = page.next
      } while (cursor !== null)
      expect(ids).toEqual(expected.filter(matches).map((message) => message.id))
    }
  })
})
