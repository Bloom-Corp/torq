// How long the engine sleeps between slices (`sleepFor`): not at all with work due, and not in a loop while sends are out.
import { describe, expect, test } from 'bun:test'
import { tempDir } from '../helpers'
import {
  HOOK_HOST,
  addWebhook,
  deliveryOf,
  pushableInstall,
  rawDb,
  row,
  startPush,
  testPush,
  uploadApns,
  uploadFcm,
} from './helpers'

const until = async (check: () => Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return true
    await Bun.sleep(20)
  }
  return false
}

/** A webhook target that answers nothing until `release`, then answers everything. */
function slowHooks() {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  const calls: string[] = []
  const fetched = (async (input: string | URL | Request, init?: RequestInit) => {
    if (typeof input !== 'string' || !input.startsWith(HOOK_HOST)) return fetch(input, init)
    calls.push(input)
    await released
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch
  return { calls, release: () => release(), fetch: fetched }
}

describe('the engine sleeps', () => {
  test('the engine waits for a slow webhook answer without running slices', async () => {
    let slices = 0
    const hooks = slowHooks()
    const run = await startPush({ timer: true, fetch: hooks.fetch, engine: { beforeCommit: () => void slices++ } })
    await uploadApns(run.server)
    await addWebhook(run.server, ['message.sent'])
    const { installId } = await pushableInstall(run.server)
    await testPush(run.server, installId)
    expect(await until(async () => hooks.calls.length === 1)).toBe(true)
    await Bun.sleep(100)
    const settled = slices
    await Bun.sleep(300)
    expect(slices).toBe(settled)
    hooks.release()
    const sent = async () => (await row(run.server, 'SELECT sent_at FROM notify_events'))?.sent_at !== null
    expect(await until(sent)).toBe(true)
  })

  test('after a restart, due events beyond the batch and a later one all go out', async () => {
    const dataDir = tempDir()
    const first = await startPush({ dataDir })
    const { id } = await addWebhook(first.server, ['message.sent'])
    const insert = rawDb(first.config).query(
      `INSERT INTO notify_events (id, webhook_id, recipient, type, payload, next_at) VALUES (?, ?, 'u:a', 'message.sent', '{}', ?)`,
    )
    // The sender holds 50, so 10 of these stay due in the table while it waits.
    for (let n = 0; n < 60; n++) insert.run(`e${n}`, id, new Date(Date.now() - 1000).toISOString())
    insert.run('later', id, new Date(Date.now() + 2500).toISOString())

    let slices = 0
    const hooks = slowHooks()
    const second = await startPush({
      dataDir,
      secretsKey: first.config.secretsKey,
      timer: true,
      fetch: hooks.fetch,
      engine: { beforeCommit: () => void slices++ },
    })
    expect(await until(async () => hooks.calls.length === 10)).toBe(true)
    await Bun.sleep(100)
    const settled = slices
    await Bun.sleep(300)
    expect(slices).toBe(settled)

    hooks.release()
    const unsent = async () =>
      (await row(second.server, 'SELECT COUNT(*) AS n FROM notify_events WHERE sent_at IS NULL'))?.n
    expect(await until(async () => (await unsent()) === 0)).toBe(true)
    expect(hooks.calls).toHaveLength(61)
  }, 15_000)

  test('a push the provider asked to retry later wakes the engine at its time', async () => {
    const run = await startPush({ timer: true })
    await uploadFcm(run.server)
    const { installId } = await pushableInstall(run.server, {
      platform: 'android',
      framework: 'react-native',
      provider: 'fcm',
      apnsEnvironment: undefined,
    })
    run.fcm.script({ status: 503, headers: { 'retry-after': '1' } })
    const id = await testPush(run.server, installId)
    const status = async () => (await deliveryOf(run.server, id, installId))?.status
    expect(await until(async () => (await status()) === 'delivery_attempted')).toBe(true)
    // Without the delivery's time the engine would sleep 30 seconds.
    expect(await until(async () => (await status()) === 'sent')).toBe(true)
  })
})
