// The gzip copy of a bundle: what the server takes, and which bytes each client gets.
import { sha256Hex } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { acceptsGzip, handleBundle } from '../src/bundles'
import { gzipKey } from '../src/gzip-copy'
import { call, freshApp, publish, TOKEN } from './helpers'
import { consoleCall, env } from './target'

const gzip = async (bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> => {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

const gunzip = async (response: Response): Promise<Uint8Array> => {
  const stream = (response.body as ReadableStream<Uint8Array>).pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => new Uint8Array(parts.flatMap((part) => [...part]))

/** Bytes that gzip shrinks, different for each test. */
async function bundle(): Promise<{ bytes: Uint8Array; sha256: string }> {
  const bytes = new TextEncoder().encode(`${crypto.randomUUID()} `.repeat(200))
  await publish({ appId: freshApp(), bytes })
  return { bytes, sha256: await sha256Hex(bytes) }
}

const put = (sha256: string, body: Uint8Array, token = TOKEN): Promise<Response> =>
  consoleCall(`/v1/dash/bundles/${sha256}/gzip`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}` },
    body: body as Uint8Array<ArrayBuffer>,
  })

const get = (sha256: string, accept?: string): Promise<Response> =>
  call(`/v1/bundles/${sha256}`, accept === undefined ? {} : { headers: { 'accept-encoding': accept } })

/** The answer is the bundle itself, with no encoding. */
async function expectRaw(response: Response, bytes: Uint8Array): Promise<void> {
  expect(response.status).toBe(200)
  expect(response.headers.get('content-encoding')).toBeNull()
  expect(response.headers.get('content-length')).toBe(String(bytes.length))
  expect(response.headers.get('vary')).toBe('Accept-Encoding')
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
}

describe('PUT /v1/dash/bundles/<sha256>/gzip', () => {
  it('stores a copy, which a client that accepts gzip gets', async () => {
    const { bytes, sha256 } = await bundle()
    const copy = await gzip(bytes)
    const stored = await put(sha256, copy)
    expect(stored.status).toBe(200)
    expect(await stored.json()).toEqual({ stored: true })

    const response = await get(sha256, 'br, gzip')
    expect(response.headers.get('content-encoding')).toBe('gzip')
    expect(response.headers.get('content-length')).toBe(String(copy.length))
    expect(response.headers.get('vary')).toBe('Accept-Encoding')
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(response.headers.get('content-security-policy')).toBe('sandbox')
    expect(await gunzip(response)).toEqual(bytes)

    await expectRaw(await get(sha256), bytes)
    await expectRaw(await get(sha256, 'identity'), bytes)
    await expectRaw(await get(sha256, 'gzip;q=0, br'), bytes)
    expect(await (await put(sha256, copy)).json()).toEqual({ stored: false })
  })

  it('refuses a body that is not a copy of the bundle, and stores nothing', async () => {
    const { bytes, sha256 } = await bundle()
    const copy = await gzip(bytes)
    const other = bytes.slice()
    other[0] = (other[0] as number) ^ 1
    const corrupted = copy.slice()
    corrupted[Math.floor(copy.length / 2)] = (corrupted[Math.floor(copy.length / 2)] as number) ^ 0xff
    const wrong = {
      'other bytes of the same size': await gzip(other),
      'half the bundle': await gzip(bytes.subarray(0, bytes.length / 2)),
      'two members': concat(await gzip(bytes.subarray(0, 10)), await gzip(bytes.subarray(10))),
      // Bun's decoder reads through these: an iPhone reads the empty first member alone.
      'an empty member first': concat(await gzip(new Uint8Array()), copy),
      'two empty members first': concat(await gzip(new Uint8Array()), await gzip(new Uint8Array()), copy),
      'an empty member last': concat(copy, await gzip(new Uint8Array())),
      'more than the bundle': await gzip(concat(bytes, bytes)),
      'trailing bytes': concat(copy, new Uint8Array([1, 2, 3, 4])),
      'cut short': copy.slice(0, -5),
      'a flipped byte': corrupted,
      'not gzip': new Uint8Array(30),
    }
    for (const [name, body] of Object.entries(wrong)) {
      const response = await put(sha256, body)
      expect([name, response.status, ((await response.json()) as { error: string }).error]).toEqual([
        name,
        400,
        'hash_mismatch',
      ])
    }
    // Not smaller than the bundle: refused before it is read.
    expect((await put(sha256, new Uint8Array(bytes.length))).status).toBe(413)
    expect(await env.BUNDLES.head(gzipKey(sha256))).toBeNull()
    await expectRaw(await get(sha256, 'gzip'), bytes)
  })

  it('takes only a release bundle, from a caller who may publish', async () => {
    const { bytes, sha256 } = await bundle()
    const asset = new TextEncoder().encode('an asset '.repeat(50))
    const assetHash = await sha256Hex(asset)
    await env.BUNDLES.put(assetHash, asset)
    expect((await put(assetHash, await gzip(asset))).status).toBe(404)
    expect((await put('xyz', await gzip(bytes))).status).toBe(400)
    expect((await put(sha256, await gzip(bytes), 'wrong')).status).toBe(401)
    expect((await consoleCall(`/v1/dash/bundles/${sha256}/gzip`)).status).toBe(405)
  })
})

describe('GET /v1/bundles/<sha256> with a stored copy', () => {
  it('sends the bundle when the copy is no smaller, and 404 when the bundle is gone', async () => {
    const { bytes, sha256 } = await bundle()
    await env.BUNDLES.put(gzipKey(sha256), new Uint8Array(bytes.length))
    await expectRaw(await get(sha256, 'gzip'), bytes)
    await env.BUNDLES.put(gzipKey(sha256), await gzip(bytes))
    await env.BUNDLES.delete(sha256)
    expect((await get(sha256, 'gzip')).status).toBe(404)
  })

  it('sends the bundle when the copy cannot be read', async () => {
    const { bytes, sha256 } = await bundle()
    await put(sha256, await gzip(bytes))
    const BUNDLES = {
      get: (key: string) => (key === gzipKey(sha256) ? Promise.reject(new Error('unreadable')) : env.BUNDLES.get(key)),
      head: (key: string) => env.BUNDLES.head(key),
    } as unknown as R2Bucket
    const request = new Request('https://torq.test/', { headers: { 'accept-encoding': 'gzip' } })
    await expectRaw(await handleBundle({ ...env, BUNDLES }, request, sha256), bytes)
  })

  it("reads the client's own header, which Cloudflare keeps in `cf.clientAcceptEncoding`", async () => {
    const { bytes, sha256 } = await bundle()
    await put(sha256, await gzip(bytes))
    const request = new Request('https://torq.test/', { headers: { 'accept-encoding': 'br, gzip' } })
    Object.defineProperty(request, 'cf', { value: { clientAcceptEncoding: 'identity' } })
    await expectRaw(await handleBundle(env, request, sha256), bytes)
  })
})

describe('acceptsGzip', () => {
  it('allows gzip by name or by `*`, unless its q is 0', () => {
    for (const header of ['gzip', 'GZIP', 'br, gzip', 'gzip;q=0.5', 'deflate, x-gzip', '*', '*;q=0, gzip'])
      expect([header, acceptsGzip(header)]).toEqual([header, true])
    for (const header of [null, '', 'br', 'identity', 'gzip;q=0', 'gzip ; q=0.000', '*;q=0', 'gzip;q=0, *', 'gzipped'])
      expect([header, acceptsGzip(header)]).toEqual([header, false])
  })
})
