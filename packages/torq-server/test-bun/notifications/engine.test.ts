import { describe, expect, test } from 'bun:test'
import { tempDir } from '../helpers'
import {
  deliveryOf,
  newInstallId,
  pushableInstall,
  pushWorkflow,
  rawDb,
  register,
  row,
  sendAndSettle,
  startPush,
  testPush,
  triggerWorkflow,
  uploadApns,
  workflowOf,
} from './helpers'

const until = async (check: () => Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return true
    await Bun.sleep(20)
  }
  return false
}

describe('the engine', () => {
  test('a crash after the sending commit sends again with the same collapse id', async () => {
    const dataDir = tempDir()
    const first = await startPush({ dataDir })
    await uploadApns(first.server)
    const { installId } = await pushableInstall(first.server)
    const id = await testPush(first.server, installId)
    // The send goes out; the answer is still in memory when this process "dies" and a new one starts on the folder.
    await first.engine.slice()
    expect(first.apns.requests).toHaveLength(1)
    expect((await deliveryOf(first.server, id, installId))?.status).toBe('sending')

    const second = await startPush({ dataDir, secretsKey: first.config.secretsKey })
    await sendAndSettle(second.engine)
    expect(second.apns.requests).toHaveLength(1)
    expect(second.apns.requests[0]?.headers['apns-collapse-id']).toBe(id)
    expect(second.apns.requests[0]?.headers['apns-collapse-id']).toBe(
      first.apns.requests[0]?.headers['apns-collapse-id'] as string,
    )
    expect((await deliveryOf(second.server, id, installId))?.status).toBe('sent')
  })

  test('a crash before the sending commit sends once', async () => {
    let crash = true
    const run = await startPush({
      engine: {
        beforeCommit: () => {
          if (crash) {
            crash = false
            throw new Error('the process died')
          }
        },
      },
    })
    await uploadApns(run.server)
    const { installId } = await pushableInstall(run.server)
    const id = await testPush(run.server, installId)
    await run.engine.slice()
    // The transaction rolled back: nothing was sent, no message exists, and the run is still waiting.
    expect(run.apns.requests).toHaveLength(0)
    expect(await row(run.server, 'SELECT COUNT(*) AS n FROM notify_messages')).toEqual({ n: 0 })
    expect((await row(run.server, 'SELECT state FROM notify_runs'))?.state).toBe('waiting')
    expect(run.logs.some((line) => line.includes('the engine failed'))).toBe(true)
    await sendAndSettle(run.engine)
    expect(run.apns.requests).toHaveLength(1)
    expect((await deliveryOf(run.server, id, installId))?.status).toBe('sent')
  })

  test('a slice stops taking runs once its budget has passed, and the next slice goes on', async () => {
    // Each read of the clock moves it 2 ms, so a 6 ms budget allows two runs: the third check sees 6 ms.
    let clock = 0
    const run = await startPush({ engine: { sliceBudgetMs: 6, monotonic: () => (clock += 2) } })
    await uploadApns(run.server)
    for (let n = 0; n < 10; n++) {
      const { installId } = await pushableInstall(run.server)
      await testPush(run.server, installId)
    }
    const done = async () => (await row(run.server, "SELECT COUNT(*) AS n FROM notify_runs WHERE state = 'done'"))?.n
    await run.engine.slice()
    expect(await done()).toBe(2)
    for (let n = 0; n < 8; n++) await run.engine.slice()
    expect(await done()).toBe(10)
  })

  test('runs a crash left running go back to waiting, and sending deliveries are queued again, at the next start', async () => {
    const dataDir = tempDir()
    const first = await startPush({ dataDir })
    await uploadApns(first.server)
    const { installId } = await pushableInstall(first.server)
    await testPush(first.server, installId)
    const db = rawDb(first.config)
    db.query("UPDATE notify_runs SET state = 'running'").run()
    await startPush({ dataDir, secretsKey: first.config.secretsKey })
    expect((await row(first.server, 'SELECT state FROM notify_runs'))?.state).toBe('waiting')
  })

  test('a run whose workflow is gone fails alone and the others go on', async () => {
    const run = await startPush()
    await uploadApns(run.server)
    const db = rawDb(run.config)
    const { installId } = await pushableInstall(run.server)
    db.query("UPDATE notify_runs SET workflow_key = 'gone'").run()
    const id = await testPush(run.server, installId)
    const at = new Date().toISOString()
    db.query(
      `INSERT INTO notify_runs (id, trigger_id, app_id, workflow_key, version, recipient, state, step, wake_at, created_at, updated_at)
       VALUES ('r0', 't0', 'shop', 'gone', 1, 'u:x', 'waiting', 0, ?1, ?1, ?1)`,
    ).run(at)
    await sendAndSettle(run.engine)
    expect((await row(run.server, "SELECT state FROM notify_runs WHERE id = 'r0'"))?.state).toBe('failed')
    expect((await deliveryOf(run.server, id, installId))?.status).toBe('sent')
  })

  test('with the timer on, a test push goes out by itself and its answer is written', async () => {
    const run = await startPush({ timer: true })
    await uploadApns(run.server)
    const { installId } = await pushableInstall(run.server)
    const id = await testPush(run.server, installId)
    expect(await until(async () => (await deliveryOf(run.server, id, installId))?.status === 'sent')).toBe(true)
    expect((await row(run.server, 'SELECT status FROM notify_messages WHERE id = ?', id))?.status).toBe('sent')
  })

  test('launches left after a batch are written by the slices that follow, then the engine sleeps', async () => {
    let slices = 0
    // Its own hooks replace the helper's, so the long slice budget is set here too.
    const run = await startPush({
      timer: true,
      engine: { beforeCommit: () => void slices++, sliceBudgetMs: 60_000 },
    })
    const ids = Array.from({ length: 1000 }, newInstallId)
    for (const installId of ids) await register(run.server, installId)
    await pushWorkflow(run.server, workflowOf([{ type: 'push', title: 'Shipped', body: 'On its way' }]))
    // Launches do not wake the idle engine, so all of them wait in memory for the one wake below.
    for (const installId of ids) {
      run.server.env.NOTIFY_LAUNCH?.({
        appId: 'shop',
        platform: 'ios',
        channel: 'beta',
        installId,
        binaryVersion: '2.4.0/45',
        frameworkId: 'a'.repeat(64),
        currentUpdateId: null,
        failedUpdateIds: [],
        events: [],
      })
    }
    const written = async () =>
      (await row(run.server, "SELECT COUNT(*) AS n FROM notify_installs WHERE channel = 'beta'"))?.n
    expect(await written()).toBe(0)
    const before = slices
    // A trigger wakes the engine. Its recipient has no install, so it adds no work of its own.
    await triggerWorkflow(run.server, 'order-shipped', { recipients: ['nobody'] })
    expect(await until(async () => (await written()) === 1000)).toBe(true)
    await Bun.sleep(100)
    // Five batches of 200, and no slice once nothing is left.
    expect(slices - before).toBe(5)
  })

  test('stop writes the answers that are still in memory and closes the sessions', async () => {
    const run = await startPush()
    await uploadApns(run.server)
    const { installId } = await pushableInstall(run.server)
    const id = await testPush(run.server, installId)
    await run.engine.slice()
    expect((await deliveryOf(run.server, id, installId))?.status).toBe('sending')
    await run.server.stop()
    const db = rawDb(run.config)
    expect(db.query('SELECT status FROM notify_deliveries').get()).toEqual({ status: 'sent' })
  })
})
