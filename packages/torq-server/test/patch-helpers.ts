// What the patch tests share (launch.test.ts, admin.test.ts, console-patches.test.ts).
import type { LaunchRequest, PatchOffer } from 'torq-protocol'
import { launch, publish, uuidv7, type PublishOptions, type Target } from './helpers'
import { env } from './target'

/** An offer whose hashes no other test uses, so a search of an answer for them finds only this release's. */
export function patchOffer(): PatchOffer {
  const hex = () => `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, '')
  return { sha256: hex(), base: hex(), size: 18_808 }
}

export const patchesField = (entries: Record<string, unknown>): string => JSON.stringify(entries)

export async function storedPatches(id: string): Promise<string | null> {
  return env.DB.prepare('SELECT patches FROM releases WHERE id = ?').bind(id).first<string | null>('patches')
}

/** A base release and a newer one with a patch from it. */
export async function patchedPair(appId: string, options: Partial<PublishOptions> = {}) {
  const base = await publish({ appId, ...options })
  const offer = patchOffer()
  const target = await publish({ appId, ...options, id: uuidv7(), patches: patchesField({ [base.id]: offer }) })
  return { base, target, offer }
}

export async function offered(target: Target, overrides: Partial<LaunchRequest>) {
  const { status, body } = await launch(target, overrides)
  return { status, action: body.action, patch: body.patch }
}
