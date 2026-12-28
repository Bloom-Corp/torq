// The console's off switch for patch updates (patch-updates.md, section 12), and that no console read carries a
// release's patches. It runs in the console project; releases are published through the device handlers.
import { describe, expect, it } from 'vitest'
import { ADMIN_TOKEN, adminHeaders, browserCall, consoleCall, seedMember } from './console-helpers'
import { admin, freshApp, publish, uuidv7 } from './helpers'
import { offered, patchOffer, patchedPair, patchesField, storedPatches } from './patch-helpers'
import { env, exec } from './target'

const get = (appId: string, headers: Record<string, string> = adminHeaders) =>
  consoleCall(`/v1/dash/patches?appId=${appId}`, { headers })

async function put(body: unknown, headers: Record<string, string> = adminHeaders) {
  const response = await consoleCall('/v1/dash/patches', {
    method: 'PUT',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function auditRows(appId: string) {
  const { results } = await env.DB.prepare(
    "SELECT actor, action, target, detail FROM audit WHERE action LIKE 'patches.%' AND json_extract(detail, '$.appId') = ? ORDER BY id",
  )
    .bind(appId)
    .all<{ actor: string; action: string; target: string | null; detail: string }>()
  return results.map((r) => ({ ...r, detail: JSON.parse(r.detail) as unknown }))
}

describe('GET and PUT /v1/dash/patches', () => {
  it('is on for a project nobody has switched', async () => {
    const appId = freshApp()
    expect(await (await get(appId)).json()).toEqual({ appId, ios: true, android: true })
  })

  it('turns one platform off, takes its patches from every release, and writes an audit row', async () => {
    const appId = freshApp()
    const other = freshApp()
    const ios = await patchedPair(appId)
    const second = await publish({ appId, id: uuidv7(), patches: patchesField({ [ios.target.id]: patchOffer() }) })
    const android = await patchedPair(appId, { platform: 'android' })
    const elsewhere = await patchedPair(other)
    expect(await offered({ appId }, { currentUpdateId: ios.target.id })).toMatchObject({ action: 'update' })

    const off = await put({ appId, platform: 'ios', on: false })
    expect(off).toEqual({ status: 200, body: { appId, ios: false, android: true, cleared: 2 } })
    expect(await storedPatches(ios.target.id)).toBeNull()
    expect(await storedPatches(second.id)).toBeNull()
    expect(await storedPatches(android.target.id)).not.toBeNull()
    expect(await storedPatches(elsewhere.target.id)).not.toBeNull()
    // From the next launch no iOS answer names a patch.
    expect((await offered({ appId }, { currentUpdateId: ios.target.id })).patch).toBeUndefined()
    expect(await offered({ appId, platform: 'android' }, { currentUpdateId: android.base.id })).toMatchObject({
      patch: android.offer,
    })
    // A publish after it stores none for iOS and still does for Android.
    const field = patchesField({ [second.id]: patchOffer() })
    expect(await storedPatches((await publish({ appId, id: uuidv7(), patches: field })).id)).toBeNull()
    expect(await storedPatches((await publish({ appId, platform: 'android', patches: field })).id)).toBe(field)

    expect(await (await get(appId)).json()).toEqual({ appId, ios: false, android: true })
    expect(await auditRows(appId)).toEqual([
      { actor: 'admin-token', action: 'patches.off', target: null, detail: { appId, platform: 'ios' } },
    ])
  })

  it('turns both off without a platform, and on again, without bringing old patches back', async () => {
    const appId = freshApp()
    const ios = await patchedPair(appId)
    const android = await patchedPair(appId, { platform: 'android' })
    expect((await put({ appId, on: false })).body).toEqual({ appId, ios: false, android: false, cleared: 2 })
    expect((await put({ appId, on: false })).body).toEqual({ appId, ios: false, android: false, cleared: 0 })
    expect((await put({ appId, platform: 'android', on: true })).body).toEqual({
      appId,
      ios: false,
      android: true,
      cleared: 0,
    })
    expect((await put({ appId, on: true })).body).toEqual({ appId, ios: true, android: true, cleared: 0 })
    expect(await storedPatches(ios.target.id)).toBeNull()
    expect(await storedPatches(android.target.id)).toBeNull()
    const field = patchesField({ [ios.target.id]: patchOffer() })
    expect(await storedPatches((await publish({ appId, id: uuidv7(), patches: field })).id)).toBe(field)
    expect((await auditRows(appId)).map((r) => r.action)).toEqual([
      'patches.off',
      'patches.off',
      'patches.on',
      'patches.on',
    ])
  })

  it('keeps the patches releases hold when turned on', async () => {
    const appId = freshApp()
    const { target } = await patchedPair(appId)
    expect((await put({ appId, on: true })).body).toEqual({ appId, ios: true, android: true, cleared: 0 })
    expect(await storedPatches(target.id)).not.toBeNull()
  })

  it('is one batch: when the releases cannot be cleared, the switch and the audit row are not written', async () => {
    const appId = freshApp()
    const { target } = await patchedPair(appId)
    const trigger = `patches_refused_${appId.replaceAll('-', '_')}`
    // The pool shares storage between tests, so the trigger is dropped in `finally`.
    await exec(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE OF patches ON releases WHEN OLD.app_id = '${appId}' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    )
    try {
      expect((await put({ appId, on: false })).status).toBe(500)
    } finally {
      await exec(`DROP TRIGGER ${trigger}`)
    }
    expect(await (await get(appId)).json()).toMatchObject({ ios: true, android: true })
    expect(await auditRows(appId)).toEqual([])
    expect(await storedPatches(target.id)).not.toBeNull()
  })

  it('leaves the project’s name and its other switches as they are, and they leave this one', async () => {
    const appId = freshApp()
    await publish({ appId })
    const project = () =>
      env.DB.prepare('SELECT * FROM project_settings WHERE app_id = ?').bind(appId).first<Record<string, unknown>>()
    const putProject = async (body: unknown) =>
      consoleCall(`/v1/dash/projects/${appId}`, {
        method: 'PUT',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    await put({ appId, on: false })
    // A row the switch made keeps the defaults: feedback off and error reports on.
    expect(await project()).toMatchObject({ name: null, feedback_enabled: 0, error_reports: 1 })
    expect((await putProject({ name: 'Shop', errorReports: false })).status).toBe(200)
    expect(await project()).toMatchObject({ patches_off_ios: 1, patches_off_android: 1 })
    await put({ appId, platform: 'ios', on: true })
    expect(await project()).toMatchObject({
      name: 'Shop',
      error_reports: 0,
      patches_off_ios: 0,
      patches_off_android: 1,
    })
  })

  it('refuses a bad body, an app with no release and a viewer', async () => {
    const appId = freshApp()
    await publish({ appId })
    for (const body of [
      {},
      { appId },
      { appId, on: 'false' },
      { appId, on: false, platform: 'web' },
      { appId, on: false, platform: null },
      { appId: 'Not A Slug', on: false },
      [],
    ]) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(400)
    }
    expect((await put({ appId: freshApp(), on: false })).status).toBe(404)
    expect((await get('')).status).toBe(400)
    expect((await consoleCall(`/v1/dash/patches?appId=${appId}`)).status).toBe(401)

    const viewer = await seedMember('viewer')
    expect((await get(appId, { cookie: viewer.cookie })).status).toBe(200)
    const body = { appId, on: false }
    expect((await browserCall('/v1/dash/patches', { method: 'PUT', body, cookie: viewer.cookie })).status).toBe(403)
    const releaser = await seedMember('releaser')
    expect((await browserCall('/v1/dash/patches', { method: 'PUT', body, cookie: releaser.cookie })).status).toBe(200)
    expect((await auditRows(appId)).map((r) => r.actor)).toEqual([`user:${releaser.userId}`])
  })

  it('is refused while the server is moving', async () => {
    const appId = freshApp()
    await publish({ appId })
    const moving = await consoleCall(
      '/v1/dash/patches',
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ appId, on: false }),
      },
      { TORQ_MOVING: '1' },
    )
    expect(moving.status).toBe(503)
    expect(await (await get(appId)).json()).toMatchObject({ ios: true, android: true })
  })
})

describe('a release’s patches in the console’s answers', () => {
  it('are in none of them', async () => {
    const appId = freshApp()
    const { base, target, offer } = await patchedPair(appId)
    const q = `appId=${appId}&platform=ios&channel=production`
    const paths = [
      '/v1/dash/projects',
      `/v1/dash/releases?${q}`,
      `/v1/dash/releases/${target.id}`,
      `/v1/dash/compare?a=${base.id}&b=${target.id}`,
    ]
    const answers: string[] = []
    for (const path of paths) {
      const response = await consoleCall(path, { headers: adminHeaders })
      expect(response.status, path).toBe(200)
      answers.push(await response.text())
    }
    const changed = await consoleCall(`/v1/dash/releases/${target.id}`, {
      method: 'PATCH',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    })
    expect(changed.status).toBe(200)
    answers.push(await changed.text())
    answers.push(await (await admin(`/v1/admin/releases?${q}`)).text())
    for (const answer of answers) {
      expect(answer).not.toContain(offer.sha256)
      expect(answer).not.toContain(offer.base)
      expect(answer).not.toContain('"patches"')
    }
  })
})
