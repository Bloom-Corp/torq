// Counting and resolving an audience straight against the database: the query plans, and the answers over random data
// against a brute-force count.
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import type { NotifyAudience } from 'torq-protocol'
import { countAudience, resolveAudiences, SPARSE_CHANNEL } from '../../src/notifications/audience'
import { binaryKey } from '../../src/notifications/installs'
import { MIGRATIONS } from '../helpers'

function migrated(): Database {
  const db = new Database(':memory:')
  for (const name of readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(join(MIGRATIONS, name), 'utf8'))
  }
  return db
}

interface Install {
  id: string
  app: string
  platform: 'ios' | 'android'
  channel: string | null
  version: string
  update: string
  user: string | null
  failed: boolean
}

/** Installs of two apps that share user ids: some users have several phones, and some installs have no user. */
function seed(db: Database, random: () => number, size: number): Install[] {
  const pick = <T>(values: T[]) => values[Math.floor(random() * values.length)] as T
  const installs = Array.from({ length: size }, (_, index): Install => ({
    // Random at the front, so install-id order is not the order the rows were written in.
    id: `${Math.floor(random() * 1e9)}-${index}`,
    app: pick(['shop', 'shop', 'shop', 'other']),
    platform: pick(['ios', 'android']),
    channel: pick(['production', 'production', 'production', 'beta', null]),
    version: pick(['1.0.0', '1.2.0', '1.3.0/7', '2.0.0']),
    update: pick(['U', 'V']),
    user: random() < 0.3 ? null : `u${Math.floor(random() * (size / 3))}`,
    failed: random() < 0.2,
  }))
  const insert = db.query(
    `INSERT INTO notify_installs (install_id, app_id, platform, framework, sdk_version, provider, secret_hash,
       permission, channel, binary_version, binary_key, update_id, user_id, created_at, updated_at)
     VALUES (?, ?, ?, 'react-native', '1', 'apns', 'x', 'granted', ?, ?, ?, ?, ?, 'x', 'x')`,
  )
  const fail = db.query("INSERT INTO notify_install_failures VALUES (?, 'W', 'x')")
  for (const i of installs) {
    insert.run(i.id, i.app, i.platform, i.channel, i.version, binaryKey(i.version), i.update, i.user)
    if (i.failed) fail.run(i.id)
  }
  return installs
}

/** Each audience with the same rule written in JavaScript. */
const AUDIENCES: [NotifyAudience, (install: Install) => boolean][] = [
  [{}, () => true],
  [{ channel: 'production' }, (i) => i.channel === 'production'],
  [
    { channel: 'production', binary: '>=1.2.0' },
    (i) => i.channel === 'production' && (binaryKey(i.version) as string) >= (binaryKey('1.2.0') as string),
  ],
  [
    { channel: 'beta', binary: '<1.3.0' },
    (i) => i.channel === 'beta' && (binaryKey(i.version) as string) < (binaryKey('1.3.0') as string),
  ],
  [{ channel: 'production', platform: 'ios' }, (i) => i.channel === 'production' && i.platform === 'ios'],
  [{ channel: 'production', users: 'identified' }, (i) => i.channel === 'production' && i.user !== null],
  [{ channel: 'production', users: 'anonymous' }, (i) => i.channel === 'production' && i.user === null],
  [{ channel: 'production', update: 'U' }, (i) => i.channel === 'production' && i.update === 'U'],
  [{ channel: 'production', rolledBack: 'W' }, (i) => i.channel === 'production' && i.failed],
  [{ channel: 'nobody' }, () => false],
]

/** Each recipient of the matched installs with its install ids, counted one install at a time. */
function bruteForce(installs: Install[], matches: (install: Install) => boolean) {
  const recipients = new Map<string, string[]>()
  let matched = 0
  for (const install of installs) {
    if (install.app !== 'shop' || !matches(install)) continue
    matched++
    const recipient = install.user === null ? `i:${install.id}` : `u:${install.user}`
    recipients.set(recipient, [...(recipients.get(recipient) ?? []), install.id].sort())
  }
  return { recipients, installs: matched }
}

/** Resolves one trigger to its end in chunks of `chunk` installs. */
function resolve(db: Database, audience: NotifyAudience, chunk: number) {
  db.exec('DELETE FROM notify_runs; DELETE FROM notify_triggers')
  db.query(
    `INSERT INTO notify_triggers (id, app_id, workflow_key, version, audience, confirm, status, resolve_phase, actor,
       created_at) VALUES ('t', 'shop', 'k', 1, ?, 1000000, 'resolving', 'count', 'a', 'x')`,
  ).run(JSON.stringify(audience))
  while (resolveAudiences(db, new Date(), chunk, () => false)) {
    // Each call reads one chunk.
  }
  const trigger = db.query('SELECT counts FROM notify_triggers').get() as { counts: string }
  const runs = db.query('SELECT recipient, installs FROM notify_runs').all() as {
    recipient: string
    installs: string
  }[]
  return {
    counts: JSON.parse(trigger.counts) as { recipients: number; installs: number },
    runs: new Map(runs.map((run) => [run.recipient, JSON.parse(run.installs) as string[]])),
    written: runs.length,
  }
}

/** A small seeded generator (mulberry32), so a failure repeats. */
function generator(seedValue: number) {
  let state = seedValue
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('audience counts and runs', () => {
  test.each([1, 2, 3, 4, 5])('match a brute-force count over random installs (seed %i)', (seedValue) => {
    const db = migrated()
    const installs = seed(db, generator(seedValue), 300)
    for (const [audience, matches] of AUDIENCES) {
      const expected = bruteForce(installs, matches)
      const counts = { recipients: expected.recipients.size, installs: expected.installs }
      expect(countAudience(db, 'shop', audience)).toEqual(counts)
      const resolved = resolve(db, audience, 7)
      expect(resolved.counts).toMatchObject(counts)
      expect(resolved.written).toBe(counts.recipients)
      expect(resolved.runs).toEqual(expected.recipients)
    }
    db.close()
  })
})

/** The distinct plans of the chunk query's walk over the installs, for one trigger resolved to its end. */
function walkPlans(db: Database, audience: NotifyAudience): string[] {
  const statements = new Set<string>()
  const query = db.query.bind(db)
  Object.assign(db, {
    query: (sql: string) => {
      statements.add(sql)
      return query(sql)
    },
  })
  resolve(db, audience, 500)
  Object.assign(db, { query })
  return [...statements]
    .filter((sql) => sql.includes('notify_installs j') && sql.includes('AS first'))
    .flatMap((sql) => {
      const binds = Array<string>(sql.split('?').length - 1).fill('x')
      return (query(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as { detail: string }[]).map((step) => step.detail)
    })
    .filter((step) => /^(SEARCH|SCAN) i\b|TEMP B-TREE/.test(step))
}

describe('the index an audience is read from', () => {
  // Enough installs that the production channel holds more than SPARSE_CHANNEL of them, and beta fewer.
  const db = migrated()
  const installs = seed(db, generator(9), SPARSE_CHANNEL * 3)
  const inOrder = ['SEARCH i USING INDEX notify_installs_app (app_id=? AND install_id>?)']

  test.each([{}, { platform: 'ios' }, { channel: 'production' }] as NotifyAudience[])(
    '%o walks the installs in id order, with no sort',
    (audience) => {
      expect(walkPlans(db, audience)).toEqual(inOrder)
    },
  )

  test.each([{ channel: 'beta' }, { channel: 'production', binary: '<1.0.0' }] as NotifyAudience[])(
    '%o reads only the installs of its channel',
    (audience) => {
      const [first] = walkPlans(db, audience)
      expect(first).toStartWith('SEARCH i USING INDEX notify_installs_release (app_id=? AND channel=?')
    },
  )

  // The production channel, whole and with a binary range.
  test.each(AUDIENCES.slice(1, 3))('%o over a large channel matches a brute-force count', (audience, matches) => {
    const expected = bruteForce(installs, matches)
    const resolved = resolve(db, audience, 500)
    expect(resolved.written).toBe(expected.recipients.size)
    expect(resolved.runs).toEqual(expected.recipients)
  })
})

describe('audience query plans', () => {
  test('a count with no channel reads the installs through the user index', () => {
    const db = migrated()
    const statements: string[] = []
    const query = db.query.bind(db)
    Object.assign(db, { query: (sql: string) => (statements.push(sql), query(sql)) })
    countAudience(db, 'shop', { platform: 'ios' })
    const steps = query(`EXPLAIN QUERY PLAN ${statements[0]}`).all('x', 'x') as { detail: string }[]
    expect(steps.map((step) => step.detail)).toContain('SEARCH i USING INDEX notify_installs_user (app_id=?)')
    db.close()
  })

  // With a channel filter SQLite would look a user's installs up through the channel, which reads the whole channel
  // once for each matched install. These plans keep counting and resolving from growing with its square.
  const filtered: NotifyAudience[] = [
    { channel: 'production' },
    { channel: 'production', binary: '>=1.2.0' },
    { channel: 'production', platform: 'ios' },
  ]

  test.each(filtered)('%o looks each user up by the user', (audience) => {
    const db = migrated()
    seed(db, generator(1), 30)
    const statements = new Set<string>()
    const query = db.query.bind(db)
    const spy = (sql: string) => {
      statements.add(sql)
      return query(sql)
    }
    Object.assign(db, { query: spy })
    const planOf = (sql: string) => {
      const binds = Array<string>(sql.split('?').length - 1).fill('x')
      return (query(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as { detail: string }[]).map((step) => step.detail)
    }

    countAudience(db, 'shop', audience)
    const [count] = [...statements]
    expect(planOf(count as string).join('\n')).not.toContain('SUBQUERY')

    statements.clear()
    resolve(db, audience, 500)
    const lookups = [...statements]
      .filter((sql) => sql.includes('notify_installs j'))
      .map((sql) => planOf(sql).filter((step) => /^(SEARCH|SCAN) j\b/.test(step)))
    // The chunk's "first install" check and the write pass's list of a user's installs.
    const byUser = ['SEARCH j USING INDEX notify_installs_user (app_id=? AND user_id=?)']
    expect(lookups).toEqual([byUser, byUser])
    db.close()
  })
})
