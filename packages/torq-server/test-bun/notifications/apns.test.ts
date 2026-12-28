// The APNs sender alone, against the fake, when its connection goes away with pushes in flight.
import { afterEach, describe, expect, test } from 'bun:test'
import { createApnsSender, type ApnsSender } from '../../src/notifications/apns'
import type { Outcome } from '../../src/notifications/provider'
import { createFakeApns, type FakeApns, type FakeApnsAnswer } from './fake-apns'
import { FIXTURE_CERT, apnsBody } from './helpers'

const opened: { sender: ApnsSender; apns: FakeApns }[] = []
afterEach(async () => {
  for (const { sender, apns } of opened.splice(0)) {
    await sender.close()
    await apns.close()
  }
})

/** A sender and a fake that allows 10 streams once a session's first request is answered. */
async function start() {
  const apns = await createFakeApns({ laterLimit: 10 })
  const { body } = await apnsBody()
  const logs: string[] = []
  const sender = await createApnsSender(body as unknown as Parameters<typeof createApnsSender>[0], {
    origin: apns.origin,
    ca: FIXTURE_CERT,
    now: Date.now,
    log: (line) => logs.push(line),
  })
  opened.push({ sender, apns })
  const push = (count: number) =>
    Array.from({ length: count }, (_, i) => sender.send({ token: `t${i}`, headers: {}, body: '{}', tries: 0 }))
  return { apns, sender, logs, push }
}

/** 40 ms answers, so a session holds 10 streams when the scripted one, the eleventh request, meets them. */
const faultAt11 = (fault: FakeApnsAnswer): FakeApnsAnswer[] => [
  ...Array.from({ length: 10 }, () => ({ delayMs: 40 })),
  fault,
  ...Array.from({ length: 40 }, () => ({ delayMs: 40 })),
]

const kinds = (outcomes: Outcome[]) =>
  outcomes.map((outcome) => (outcome.kind === 'retry' ? `retry ${outcome.reason}` : outcome.kind))

describe('APNs connection loss', () => {
  for (const [name, fault] of [
    ['a socket reset', { reset: true }],
    ['a GOAWAY and a close', { goaway: true }],
  ] as const) {
    test(`${name} retries every push in flight at once, the new session's first one alone`, async () => {
      const { apns, sender, push } = await start()
      apns.script(...faultAt11(fault))
      expect(kinds(await Promise.all(push(30)))).toEqual(Array(30).fill('sent'))
      expect(apns.sessions).toBe(2)
      const second = apns.requests.filter((request) => request.session === 2)
      expect(second[0]?.openAtStart).toBe(1)
      expect(apns.violations).toBe(0)
      expect(sender.open).toBe(0)
    })
  }

  test('a graceful GOAWAY lets the open streams finish, so nothing goes twice', async () => {
    const { apns, sender, push } = await start()
    // The others are answered at once, so the sender is starting a new stream as the GOAWAY arrives.
    apns.script(...Array.from({ length: 10 }, () => ({})), { graceful: true, delayMs: 40 })
    expect(kinds(await Promise.all(push(30)))).toEqual(Array(30).fill('sent'))
    expect(apns.requests).toHaveLength(30)
    expect(apns.sessions).toBe(2)
    expect(apns.violations).toBe(0)
    expect(sender.open).toBe(0)
  })

  test('one 503 delays only its own push, and the others on the session are not sent twice', async () => {
    const { apns, sender, push } = await start()
    apns.script(...faultAt11({ status: 503, reason: 'ServiceUnavailable' }))
    const outcomes = kinds(await Promise.all(push(30)))
    expect(outcomes.filter((kind) => kind !== 'sent')).toEqual(['retry ServiceUnavailable'])
    expect(apns.requests).toHaveLength(30)
    expect(apns.sessions).toBe(2)
    expect(apns.violations).toBe(0)
    expect(sender.open).toBe(0)
  })

  test('a server that goes away for good does not make the sender loop', async () => {
    const { apns, sender, logs, push } = await start()
    apns.script(...faultAt11({ down: true }))
    const outcomes = kinds(await Promise.all(push(30)))
    expect(outcomes.filter((kind) => kind === 'retry Disconnected').length).toBeGreaterThan(10)
    expect(outcomes.filter((kind) => kind !== 'sent' && kind !== 'retry Disconnected')).toEqual([])
    // No loop: a try opens at most two connections here, and a push has two tries.
    expect(logs.filter((line) => line.startsWith('apns: session error')).length).toBeLessThanOrEqual(4 * 30)
    expect(sender.open).toBe(0)
  })

  test('closing while retries wait for the new session opens no other one', async () => {
    const { apns, sender, push } = await start()
    // The first push goes alone, then ten together: all are reset, and their retries line up behind one.
    apns.script({}, { delayMs: 40 }, { reset: true })
    apns.script(...Array.from({ length: 8 }, () => ({ delayMs: 40 })), { delayMs: 100 })
    const sends = push(11)
    while (!apns.requests.some((request) => request.session === 2)) await Bun.sleep(1)
    await sender.close()
    const outcomes = kinds(await Promise.all(sends))
    expect(outcomes.filter((kind) => kind === 'retry stopping').length).toBeGreaterThan(0)
    expect(outcomes.filter((kind) => kind !== 'sent' && kind !== 'retry stopping')).toEqual([])
    await Bun.sleep(50)
    expect(apns.sessions).toBe(2)
    expect(sender.open).toBe(0)
  })
})
