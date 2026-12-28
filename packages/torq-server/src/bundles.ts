// A bundle's bytes, or its gzip copy (`gzip-copy.ts`). The bundle stays the source of truth: the copy is sent only
// while the bundle is there. Nothing is compressed or checked here.
import { HEX64 } from 'torq-protocol'
import type { Env } from './env'
import { gzipKey } from './gzip-copy'
import { errorResponse } from './http'

/** Whether an `Accept-Encoding` header allows gzip. No header, or `q=0`, does not. */
export function acceptsGzip(header: string | null): boolean {
  let gzip: number | undefined
  let any: number | undefined
  for (const part of (header ?? '').toLowerCase().split(',')) {
    const [name, ...parameters] = part.split(';').map((value) => value.trim())
    const q = parameters.find((parameter) => parameter.startsWith('q='))
    const weight = q === undefined ? 1 : Number(q.slice(2))
    if (name === 'gzip' || name === 'x-gzip') gzip = weight
    else if (name === '*') any = weight
  }
  return (gzip ?? any ?? 0) > 0
}

/** The gzip copy to send, or null when the bundle itself should go: no copy, an unreadable one, or one no smaller. */
async function gzipCopy(env: Env, sha256: string): Promise<R2ObjectBody | null> {
  const copy = await env.BUNDLES.get(gzipKey(sha256)).catch(() => null)
  if (!copy) return null
  const bundle = await env.BUNDLES.head(sha256)
  if (bundle && copy.size < bundle.size) return copy
  await copy.body.cancel()
  return null
}

export async function handleBundle(env: Env, request: Request, sha256: string): Promise<Response> {
  if (!HEX64.test(sha256)) return errorResponse('not_found', 'no such bundle')
  // Cloudflare rewrites `Accept-Encoding` before the Worker sees it and keeps the client's own here.
  const asked = (request as { cf?: { clientAcceptEncoding?: string } }).cf?.clientAcceptEncoding
  const copy = acceptsGzip(asked ?? request.headers.get('accept-encoding')) ? await gzipCopy(env, sha256) : null
  const object = copy ?? (await env.BUNDLES.get(sha256))
  if (!object) return errorResponse('not_found', 'no such bundle')
  return new Response(object.body, {
    // The stored copy is already encoded: `manual` sends its bytes as they are.
    ...(copy ? { encodeBody: 'manual' as const } : {}),
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(object.size),
      ...(copy ? { 'content-encoding': 'gzip' } : {}),
      // Both answers are public and immutable, so a cache must keep them apart.
      vary: 'Accept-Encoding',
      'cache-control': 'public, max-age=31536000, immutable',
      // A bundle is bytes to download, never a page: keep a browser from sniffing, rendering or running it.
      'x-content-type-options': 'nosniff',
      'content-disposition': `attachment; filename="${sha256}.hbc"`,
      'content-security-policy': 'sandbox',
    },
  })
}
