// `GET` and `PUT /v1/dash/patches`: the project's off switch for patch updates (patch-updates.md, section 12). It lives
// on the server, so it also covers CI, teammates and a publish that is already running. Launches don't read it.
import { SLUG, type PatchesResponse, type PutPatchesResponse } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { readObject } from './dash-team'
import { HttpError, json } from './http'
import { actorOf } from './permissions'

const PLATFORMS = ['ios', 'android'] as const

const appIdOf = (value: unknown): string => {
  if (typeof value !== 'string' || !SLUG.test(value)) throw new HttpError('invalid_request', 'appId is required')
  return value
}

/** No `project_settings` row means patches are on. */
async function state(db: D1Database, appId: string): Promise<PatchesResponse> {
  const row = await db
    .prepare('SELECT patches_off_ios, patches_off_android FROM project_settings WHERE app_id = ?')
    .bind(appId)
    .first<{ patches_off_ios: number; patches_off_android: number }>()
  return { appId, ios: !row?.patches_off_ios, android: !row?.patches_off_android }
}

export async function getPatches({ env, url }: DashContext): Promise<Response> {
  return json(await state(env.DB, appIdOf(url.searchParams.get('appId'))))
}

export async function putPatches({ env, request, principal }: DashContext): Promise<Response> {
  const body = await readObject(request)
  const appId = appIdOf(body.appId)
  const { platform, on } = body
  if (typeof on !== 'boolean') throw new HttpError('invalid_request', 'on must be true or false')
  if (platform !== undefined && platform !== 'ios' && platform !== 'android') {
    throw new HttpError('invalid_request', 'platform must be ios or android')
  }
  const db = env.DB
  if (!(await db.prepare('SELECT 1 FROM releases WHERE app_id = ? LIMIT 1').bind(appId).first())) {
    throw new HttpError('not_found', 'no such project')
  }
  const platforms = platform === undefined ? PLATFORMS : [platform]
  const value = (p: (typeof PLATFORMS)[number]) => (!on && platforms.includes(p) ? 1 : 0)
  const set = platforms.map((p) => `patches_off_${p} = excluded.patches_off_${p}`).join(', ')
  const statements = [
    db
      .prepare(
        `INSERT INTO project_settings (app_id, patches_off_ios, patches_off_android) VALUES (?, ?, ?)
         ON CONFLICT (app_id) DO UPDATE SET ${set}`,
      )
      .bind(appId, value('ios'), value('android')),
    db
      .prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, NULL, ?)')
      .bind(
        requestNow(env, request).toISOString(),
        actorOf(principal),
        on ? 'patches.on' : 'patches.off',
        JSON.stringify({ appId, ...(platform === undefined ? {} : { platform }) }),
      ),
  ]
  // Turning them off also takes the patches from every release, so no launch answer names one from now on. The stored
  // files stay.
  if (!on) {
    statements.push(
      db
        .prepare(
          `UPDATE releases SET patches = NULL
           WHERE app_id = ? AND platform IN (SELECT value FROM json_each(?)) AND patches IS NOT NULL`,
        )
        .bind(appId, JSON.stringify(platforms)),
    )
  }
  const results = await db.batch(statements)
  const answer: PutPatchesResponse = { ...(await state(db, appId)), cleared: results[2]?.meta.changes ?? 0 }
  return json(answer)
}
