// A run that names its installs reads them by primary key, checks their app, and puts the latest one first.
import { describe, expect, test } from 'bun:test'
import { NAMED_INSTALLS_SQL } from '../../src/notifications/engine'
import { NAMED_ZONE_SQL } from '../../src/notifications/schedules'
import {
  addUserKey,
  APP,
  newInstallId,
  pushableInstall,
  pushWorkflow,
  rawDb,
  register,
  rows,
  settle,
  signIn,
  startPush,
  trigger,
  uploadApns,
  workflowOf,
} from './helpers'

async function ready() {
  const run = await startPush()
  await uploadApns(run.server)
  const body = '{{ recipient.timezone }} {{ recipient.locale }}'
  await pushWorkflow(run.server, workflowOf([{ type: 'push', title: 'Hello', body }]))
  return run
}

const messages = (server: Awaited<ReturnType<typeof ready>>['server']) =>
  rows<{ status: string; reason: string | null; body: string | null }>(
    server,
    'SELECT status, reason, body FROM notify_messages',
  )

describe('the installs a run names', () => {
  test('are read by primary key', async () => {
    const { config } = await ready()
    const db = rawDb(config)
    for (const sql of [NAMED_INSTALLS_SQL, NAMED_ZONE_SQL]) {
      const plan = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(APP, '[]') as { detail: string }[]
      expect(plan.map((step) => step.detail).join('\n')).toContain(
        'SEARCH notify_installs USING INDEX sqlite_autoindex_notify_installs_1 (install_id=?)',
      )
    }
  })

  test('give a user with two phones the zone and locale of the latest one', async () => {
    const { server, config, engine } = await ready()
    const key = await addUserKey(server)
    // The latest phone registers second and has the later id, so neither of those orders puts it first.
    const [older, latest] = [newInstallId(), newInstallId()].sort() as [string, string]
    for (const installId of [older, latest]) {
      const answer = await register(server, installId)
      const { installSecret } = (await answer.json()) as { installSecret: string }
      await signIn(server, { installId, secret: installSecret }, 'u_two', key)
    }
    const db = rawDb(config)
    const set = db.query('UPDATE notify_installs SET timezone = ?, locale = ?, updated_at = ? WHERE install_id = ?')
    set.run('Europe/Berlin', 'de-DE', '2026-01-01T00:00:00.000Z', older)
    set.run('America/New_York', 'en-US', '2026-02-01T00:00:00.000Z', latest)

    await trigger(server, 'order-shipped', { audience: {}, data: {} })
    await settle(engine)

    expect((await messages(server)).map((m) => m.body)).toEqual(['America/New_York en-US'])
    const ids = JSON.stringify([older, latest])
    expect(db.query(NAMED_ZONE_SQL).get(APP, ids)).toEqual({ timezone: 'America/New_York' })
  })

  test("leave out an install that is another app's", async () => {
    const { server, config, engine } = await ready()
    const phone = await pushableInstall(server)
    await trigger(server, 'order-shipped', { recipients: [{ install: phone.installId }], data: {} })
    const db = rawDb(config)
    db.query('UPDATE notify_installs SET app_id = ? WHERE install_id = ?').run('other', phone.installId)

    await settle(engine)

    expect(await messages(server)).toMatchObject([{ status: 'skipped', reason: 'no_install' }])
    expect(db.query(NAMED_ZONE_SQL).get(APP, JSON.stringify([phone.installId]))).toBeNull()
  })
})
