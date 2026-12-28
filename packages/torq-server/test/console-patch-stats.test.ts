// Patch numbers (patch-updates.md, section 11). A `downloaded` event's patch reason splits its stats row, so these tests
// hold every number that adds up downloads to the same value with and without the reasons.
import { PATCH_REASONS, armCounts, summarize, type InsightsRow, type ReleaseResponse } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { runChecks } from '../src/checks/run'
import { arms, started } from './experiments-helpers'
import { FRAMEWORK, admin, daysAgo, event, freshApp, insightRows, launch, publish } from './helpers'
import { patchedPair } from './patch-helpers'
import { activeOn, counts, dash, ok, release, setting, startRamp } from './ramps-helpers'
import { env } from './target'

const releasePage = async (id: string) =>
  ok<ReleaseResponse>(await dash('GET', `/v1/dash/releases/${id}?days=90`, undefined))

/** A channel with a release on a ramp that fails more than the one before it, and a running experiment on another app. */
async function world() {
  const app = freshApp()
  const before = await release({ appId: app })
  const next = await release({ appId: app, percent: 30 })
  // Downloads and no first launch: the one check that reads `downloaded` itself.
  const silent = await release({ appId: app, channel: 'silent' })
  await counts(silent, { downloaded: 400 })
  const lab = freshApp()
  const outside = (await publish({ appId: lab })).id
  const ids = await arms(lab)
  const { experiment } = await started(lab, ids, { percent: 40 })
  const all = [before, next, outside, ...ids]
  for (const [i, id] of all.entries()) {
    for (const ago of [0, 1, 3]) {
      await counts(id, { downloaded: 400 + i, applied: 200 + i, failed: id === next ? 40 : 3, incompatible: 2, ago })
      await activeOn(daysAgo(ago), id, 900 + i)
    }
  }
  await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
  await ok(await startRamp(next, { steps: [10, 50, 100] }))
  return { app, lab, before, next, arms: ids, experiment: experiment.id, all: [...all, silent] }
}

/**
 * Splits every plain `downloaded` row over the patch reasons, keeping its total. The first release keeps some downloads
 * without one; all of every other release's have one, so a read that skips patch reasons finds none there.
 * Returns the downloads with one.
 */
async function addPatchReasons(ids: string[]): Promise<Map<string, number>> {
  const { results } = await env.DB.prepare(
    `SELECT release_id, day, count FROM stats WHERE event = 'downloaded' AND reason = ''
     AND release_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(ids))
    .all<{ release_id: string; day: string; count: number }>()
  const tried = new Map<string, number>()
  for (const row of results) {
    const each = PATCH_REASONS.map((reason, i) => [reason, i + 1] as const)
    const split = each.reduce((n, [, count]) => n + count, 0)
    const others = row.release_id === ids[0] ? row.count - split : 0
    const rest = [
      ['', others && 1],
      ['other', others && others - 1],
      ['patch', row.count - split - others],
      ...each,
    ] as const
    await env.DB.prepare(`DELETE FROM stats WHERE release_id = ? AND day = ? AND event = 'downloaded'`)
      .bind(row.release_id, row.day)
      .run()
    for (const [reason, count] of rest) {
      if (count === 0) continue
      // `patch` is also in `each`, so its two parts share one row.
      await env.DB.prepare(
        `INSERT INTO stats VALUES (?, ?, 'downloaded', ?, ?) ON CONFLICT DO UPDATE SET count = count + excluded.count`,
      )
        .bind(row.release_id, row.day, reason, count)
        .run()
    }
    tried.set(row.release_id, (tried.get(row.release_id) ?? 0) + row.count - others)
  }
  return tried
}

/** Every number a person or the server reads that adds up downloads or failures. */
async function numbers(w: Awaited<ReturnType<typeof world>>, now: Date) {
  const get = async (path: string) => ok<unknown>(await dash('GET', path, undefined))
  const channel = `appId=${w.app}&platform=ios&channel=production`
  const lab = `appId=${w.lab}&platform=ios&channel=production`
  const pages = []
  for (const id of w.all) {
    const page = await releasePage(id)
    // The one thing that is meant to differ.
    pages.push({ ...page, days: page.days.map((day) => ({ ...day, patches: undefined })) })
  }
  const insights = []
  for (const app of [w.app, w.lab]) {
    const rows = (await insightRows({ appId: app })) as unknown as InsightsRow[]
    const perRelease = w.all.map((id) => armCounts(rows, id, daysAgo(13), daysAgo(0)))
    insights.push({ summaries: summarize(rows, now), perRelease })
  }
  // The publish guard: each release of the same bytes with its failures (`failed_count`).
  const bytes = await admin(`/v1/admin/releases?${channel}&bundleSha256=${'a'.repeat(64)}`)
  const checks = await runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, now, { dryRun: true })
  if (!checks.ran || !checks.dryRun) throw new Error('expected a dry run')
  return JSON.parse(
    JSON.stringify(
      {
        pages,
        projects: await get('/v1/dash/projects'),
        releases: [await get(`/v1/dash/releases?${channel}`), await get(`/v1/dash/releases?${lab}`)],
        days: await get(`/v1/dash/channel-days?${channel}&days=90`),
        compare: await get(`/v1/dash/compare?a=${w.next}&b=${w.before}`),
        insights,
        experiment: await get(`/v1/dash/experiments/${w.experiment}`),
        bytes: await bytes.json(),
        checks: checks.plan,
      },
      // Each ramp change draws a random id for its write.
      (key, value: unknown) => (key === 'op' ? undefined : value),
    ),
  ) as { pages: ReleaseResponse[]; checks: { changes: unknown[]; rampChanges: unknown[] } }
}

describe('patch reasons change no number that adds up downloads', () => {
  it('gives the same release pages, charts, comparisons, experiment, checks and ramp with and without them', async () => {
    const w = await world()
    const now = new Date()
    const plain = await numbers(w, now)
    // The world is one where the numbers matter: there are findings and a ramp to judge.
    expect(JSON.stringify(plain.checks.changes)).toContain('"downloaded":400')
    expect(plain.checks.rampChanges).toHaveLength(1)
    expect(plain.pages[0]?.days.reduce((n, d) => n + d.downloaded, 0)).toBe(1200)

    const tried = await addPatchReasons(w.all)
    expect(await numbers(w, now)).toEqual(plain)

    const page = await releasePage(w.next)
    const patched = page.days.flatMap((d) => Object.values(d.patches ?? {})).reduce((n, count) => n + count, 0)
    expect(patched).toBe(tried.get(w.next))
  })

  it("counts an embedded device's download, and leaves `patches` off a day no patch was tried", async () => {
    const appId = freshApp()
    const { id } = await publish({ appId, frameworkId: FRAMEWORK })
    // A device on its store build holds no release, so `currentUpdateId` is null.
    const first = await launch(
      { appId },
      { currentUpdateId: null, events: [event(id, 'downloaded', daysAgo(1)), event(id, 'downloaded', daysAgo(0))] },
    )
    expect(first.body.eventsAccepted).toBe(true)
    const none = await releasePage(id)
    expect(none.days.some((d) => 'patches' in d)).toBe(false)

    await launch({ appId }, { currentUpdateId: null, events: [event(id, 'downloaded', daysAgo(0), 'patch:base')] })
    const page = await releasePage(id)
    expect(page.days.at(-1)).toMatchObject({ downloaded: 2, patches: { 'patch:base': 1 } })
    expect(page.days.at(-2)).toMatchObject({ downloaded: 1 })
    expect(page.days.at(-2)).not.toHaveProperty('patches')
    expect(page.summary.downloaded).toBe(3)
  })

  it('never sends the stored patches themselves, with their hashes and builds', async () => {
    const appId = freshApp()
    const { target, offer } = await patchedPair(appId)
    for (const path of [
      `/v1/dash/releases/${target.id}`,
      `/v1/dash/releases?appId=${appId}&platform=ios&channel=production`,
    ]) {
      const text = await (await dash('GET', path, undefined)).text()
      expect(text).toContain(target.id)
      expect(text).not.toContain(offer.sha256)
      expect(text).not.toContain('"patches"')
    }
  })
})
