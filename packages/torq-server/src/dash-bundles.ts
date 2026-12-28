// The console's upload of a bundle's gzip copy, at publish. It is checked here and never on a device's request, and the
// device Worker never imports this file.
import { HEX64 } from 'torq-protocol'
import { readCapped } from './body-cap'
import type { DashContext } from './dash'
import { gzipKey, isGzipOf } from './gzip-copy'
import { HttpError, badRequest, json } from './http'

/** `PUT /v1/dash/bundles/<sha256>/gzip`: the gzip copy of a published bundle. */
export async function putBundleGzip({ env, request }: DashContext, match: RegExpExecArray): Promise<Response> {
  const sha256 = match[1] ?? ''
  if (!HEX64.test(sha256)) throw badRequest('the sha256 must be 64 lowercase hex characters')
  // Only a release's bundle gets a copy, never an asset, and the size it must inflate to is the signed one.
  const release = await env.DB.prepare('SELECT bundle_size FROM releases WHERE bundle_sha256 = ? LIMIT 1')
    .bind(sha256)
    .first<{ bundle_size: number }>()
  if (!release) throw new HttpError('not_found', 'no release has this bundle')
  const key = gzipKey(sha256)
  if (await env.BUNDLES.head(key)) return json({ stored: false })
  // A copy that is not smaller than the bundle is refused before it is read.
  const gzip = await readCapped(request, release.bundle_size - 1, 'a gzip copy')
  // A wrong copy would make devices reject a good release, so nothing is stored unchecked.
  if (!(await isGzipOf(gzip, sha256, release.bundle_size))) {
    throw new HttpError('hash_mismatch', 'the body is not a gzip copy of the bundle')
  }
  await env.BUNDLES.put(key, gzip)
  return json({ stored: true })
}
