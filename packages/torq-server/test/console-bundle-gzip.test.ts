// The gzip copy of a bundle: what the server takes, and which bytes each client gets.
import { Buffer } from 'node:buffer'
import { constants, crc32, deflateRawSync } from 'node:zlib'
import { sha256Hex } from 'torq-protocol'
import { describe, expect, it, vi } from 'vitest'
import { acceptsGzip, handleBundle } from '../src/bundles'
import { joinBundleGzip } from '../src/dash-bundles'
import { gzipKey } from '../src/gzip-copy'
import {
  GZIP_MAX_BYTES,
  GZIP_PIECE_BYTES,
  crc32Combine,
  deflatePiece,
  gzipPieceKey,
  gzipProbe,
  isPiece,
} from '../src/gzip-pieces'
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

/** Bytes that gzip shrinks, different for each test: `length` of them, or one short piece. */
async function bundle(length?: number): Promise<{ bytes: Uint8Array; sha256: string }> {
  const line = () => `${crypto.randomUUID()} `.repeat(length === undefined ? 200 : 4)
  let text = line()
  while (length !== undefined && text.length < length) text += line()
  const bytes = new TextEncoder().encode(text.slice(0, length))
  await publish({ appId: freshApp(), bytes })
  return { bytes, sha256: await sha256Hex(bytes) }
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` })

const putPiece = (sha256: string, index: number | string, body: Uint8Array, token = TOKEN): Promise<Response> =>
  consoleCall(`/v1/dash/bundles/${sha256}/gzip/${index}`, {
    method: 'PUT',
    headers: auth(token),
    body: body as Uint8Array<ArrayBuffer>,
  })

const join = (sha256: string, pieces: unknown, token = TOKEN): Promise<Response> =>
  consoleCall(`/v1/dash/bundles/${sha256}/gzip`, {
    method: 'POST',
    headers: { ...auth(token), 'content-type': 'application/json' },
    body: typeof pieces === 'string' ? pieces : JSON.stringify({ pieces }),
  })

/** The bundle cut as the CLI cuts it, each part deflated, with what the join request says of it. */
function cut(bytes: Uint8Array): { part: Uint8Array; body: Uint8Array<ArrayBuffer>; named: [number, number] }[] {
  return Array.from({ length: Math.ceil(bytes.length / GZIP_PIECE_BYTES) }, (_, index) => {
    const part = bytes.subarray(index * GZIP_PIECE_BYTES, (index + 1) * GZIP_PIECE_BYTES)
    const body = deflatePiece(part)
    return { part, body, named: [body.length, crc32(part)] }
  })
}

async function upload(bytes: Uint8Array, sha256: string): Promise<void> {
  const pieces = cut(bytes)
  for (const [index, piece] of pieces.entries()) expect((await putPiece(sha256, index, piece.body)).status).toBe(200)
  const joined = await join(
    sha256,
    pieces.map((piece) => piece.named),
  )
  expect(await joined.json()).toEqual({ stored: true })
}

const answerOf = async (response: Response): Promise<[number, string]> => [
  response.status,
  ((await response.json()) as { error: string }).error,
]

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

describe('a gzip copy uploaded in pieces', () => {
  it('is joined from pieces sent twice and out of order, and a client that accepts gzip gets it', async () => {
    const { bytes, sha256 } = await bundle(2 * GZIP_PIECE_BYTES + 1000)
    const pieces = cut(bytes)
    expect(pieces).toHaveLength(3)
    for (const index of [2, 0, 1, 2, 0]) {
      expect(await (await putPiece(sha256, index, (pieces[index] as (typeof pieces)[number]).body)).json()).toEqual({
        stored: true,
      })
    }
    // No piece is served, by its key or by any part of it.
    const key = gzipPieceKey(sha256, 0, pieces[0]?.named[1] as number)
    expect(await env.BUNDLES.head(key)).not.toBeNull()
    for (const path of [key, encodeURIComponent(key)]) expect((await call(`/v1/bundles/${path}`)).status).toBe(404)
    await expectRaw(await get(sha256, 'gzip'), bytes)

    const named = pieces.map((piece) => piece.named)
    expect(await (await join(sha256, named)).json()).toEqual({ stored: true })
    const copy = await get(sha256, 'br, gzip')
    expect(copy.headers.get('content-encoding')).toBe('gzip')
    expect(copy.headers.get('content-length')).toBe(String(named.reduce((sum, [length]) => sum + length, 20)))
    expect(copy.headers.get('vary')).toBe('Accept-Encoding')
    expect(copy.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(copy.headers.get('content-security-policy')).toBe('sandbox')
    expect(await gunzip(copy)).toEqual(bytes)
    await expectRaw(await get(sha256), bytes)
    await expectRaw(await get(sha256, 'identity'), bytes)
    await expectRaw(await get(sha256, 'gzip;q=0, br'), bytes)

    // The pieces are gone, and a second publish of these bytes is told so at once.
    expect(await env.BUNDLES.head(key)).toBeNull()
    expect(await (await putPiece(sha256, 0, pieces[0]?.body as Uint8Array)).json()).toEqual({ stored: false })
    expect(await (await join(sha256, named)).json()).toEqual({ stored: false })
  })

  it('refuses a piece that is not its part of the bundle, deflated and ready to be joined', async () => {
    const { bytes, sha256 } = await bundle(GZIP_PIECE_BYTES + 1000)
    const [, second] = cut(bytes) as [ReturnType<typeof cut>[number], ReturnType<typeof cut>[number]]
    const other = second.part.slice()
    other[0] = (other[0] as number) ^ 1
    const damaged = second.body.slice()
    damaged[damaged.length >> 1] = (damaged[damaged.length >> 1] as number) ^ 0xff
    const wrong: Record<string, Uint8Array> = {
      'other bytes of the same size': deflatePiece(other),
      'another part of the same length': deflatePiece(bytes.subarray(0, second.part.length)),
      'half the part': deflatePiece(second.part.subarray(0, 500)),
      'the part and more': deflatePiece(concat(second.part, second.part.subarray(0, 1))),
      'the part twice': concat(second.body, second.body),
      'a finished stream': new Uint8Array(deflateRawSync(second.part)),
      'a gzip member': await gzip(second.part),
      'trailing bytes': concat(second.body, new Uint8Array([1, 2, 3, 4])),
      'cut short': second.body.slice(0, -1),
      'a damaged byte': damaged,
      nothing: new Uint8Array(0),
    }
    for (const [name, body] of Object.entries(wrong)) {
      expect([name, ...(await answerOf(await putPiece(sha256, 1, body)))]).toEqual([name, 400, 'hash_mismatch'])
    }
    expect((await putPiece(sha256, 1, new Uint8Array(3000))).status).toBe(413)
    for (const index of [2, 39, 40, -1, '01', '1.0', 'x', 100]) {
      expect([index, (await putPiece(sha256, index, second.body)).status]).toEqual([index, 400])
    }
    expect(await env.BUNDLES.head(gzipPieceKey(sha256, 1, second.named[1]))).toBeNull()
  })

  it('joins only checked pieces of this bundle, each in its place', async () => {
    const { bytes, sha256 } = await bundle(2 * GZIP_PIECE_BYTES + 1000)
    const [a, b, c] = cut(bytes) as { body: Uint8Array; named: [number, number] }[] as [
      { body: Uint8Array; named: [number, number] },
      { body: Uint8Array; named: [number, number] },
      { body: Uint8Array; named: [number, number] },
    ]
    await putPiece(sha256, 0, a.body)
    await putPiece(sha256, 2, c.body)
    const named = [a.named, b.named, c.named]
    expect(await answerOf(await join(sha256, named))).toEqual([409, 'conflict'])
    await putPiece(sha256, 1, b.body)

    const another = await bundle(2 * GZIP_PIECE_BYTES + 1000)
    const theirs = cut(another.bytes)
    for (const [index, piece] of theirs.entries()) await putPiece(another.sha256, index, piece.body)
    const wrong: Record<string, [unknown, number, string]> = {
      'two pieces swapped': [[b.named, a.named, c.named], 409, 'conflict'],
      'a piece of another bundle': [[a.named, theirs[1]?.named, c.named], 409, 'conflict'],
      'a wrong CRC': [[a.named, [b.named[0], (b.named[1] ^ 1) >>> 0], c.named], 409, 'conflict'],
      'a wrong length': [[a.named, [b.named[0] + 1, b.named[1]], c.named], 409, 'conflict'],
      'a piece short': [[a.named, b.named], 400, 'invalid_request'],
      'a piece too many': [[...named, c.named], 400, 'invalid_request'],
      'no list': [undefined, 400, 'invalid_request'],
      'an empty piece': [[a.named, [0, b.named[1]], c.named], 400, 'invalid_request'],
      'not numbers': [[a.named, ['9', b.named[1]], c.named], 400, 'invalid_request'],
      'not JSON': ['{', 400, 'invalid_request'],
      'too much to read': [' '.repeat(5000), 413, 'payload_too_large'],
    }
    for (const [name, [pieces, status, error]] of Object.entries(wrong)) {
      expect([name, ...(await answerOf(await join(sha256, pieces)))]).toEqual([name, status, error])
      expect([name, await env.BUNDLES.head(gzipKey(sha256))]).toEqual([name, null])
    }
    expect(await (await join(sha256, named)).json()).toEqual({ stored: true })
    expect(await gunzip(await get(sha256, 'gzip'))).toEqual(bytes)
  })

  it('answers a join that lost to another one as stored before', async () => {
    const { bytes, sha256 } = await bundle()
    await upload(bytes, sha256)
    // As if the other join stored the copy and deleted the pieces after this one looked for the copy.
    let looks = 0
    const BUNDLES = {
      head: async (key: string) => (looks++ === 0 ? null : env.BUNDLES.head(key)),
      get: (key: string) => env.BUNDLES.get(key),
      put: (key: string, value: ReadableStream<Uint8Array>) => env.BUNDLES.put(key, value),
    } as unknown as R2Bucket
    const [piece] = cut(bytes) as [ReturnType<typeof cut>[number]]
    const request = new Request('https://torq.test/', {
      method: 'POST',
      body: JSON.stringify({ pieces: [piece.named] }),
    })
    const context = { env: { ...env, BUNDLES }, request } as unknown as Parameters<typeof joinBundleGzip>[0]
    const answer = await joinBundleGzip(context, ['', sha256] as unknown as RegExpExecArray)
    expect(await answer.json()).toEqual({ stored: false })
  })

  it('stores no copy when a stored piece ends early without an error', async () => {
    const { bytes, sha256 } = await bundle()
    const [piece] = cut(bytes) as [ReturnType<typeof cut>[number]]
    expect((await putPiece(sha256, 0, piece.body)).status).toBe(200)
    const BUNDLES = {
      head: (key: string) => env.BUNDLES.head(key),
      get: async () => ({ size: piece.body.length, body: new Blob([piece.body.subarray(0, -9)]).stream() }),
      put: (key: string, value: ReadableStream<Uint8Array>) => env.BUNDLES.put(key, value),
      delete: () => Promise.resolve(),
    } as unknown as R2Bucket
    const request = new Request('https://torq.test/', {
      method: 'POST',
      body: JSON.stringify({ pieces: [piece.named] }),
    })
    const context = { env: { ...env, BUNDLES }, request } as unknown as Parameters<typeof joinBundleGzip>[0]
    await expect(joinBundleGzip(context, ['', sha256] as unknown as RegExpExecArray)).rejects.toThrow()
    expect(await env.BUNDLES.head(gzipKey(sha256))).toBeNull()
  })

  it('takes only a release bundle that gzip shrinks and that fits, from a caller who may publish', async () => {
    const { bytes, sha256 } = await bundle()
    const [piece] = cut(bytes) as [ReturnType<typeof cut>[number]]
    const asset = new TextEncoder().encode('an asset '.repeat(50))
    const assetHash = await sha256Hex(asset)
    await env.BUNDLES.put(assetHash, asset)
    expect((await putPiece(assetHash, 0, deflatePiece(asset))).status).toBe(404)
    expect((await join(assetHash, [piece.named])).status).toBe(404)
    expect((await putPiece('xyz', 0, piece.body)).status).toBe(400)
    expect((await putPiece(sha256, 0, piece.body, 'wrong')).status).toBe(401)
    expect((await join(sha256, [piece.named], 'wrong')).status).toBe(401)
    expect((await consoleCall(`/v1/dash/bundles/${sha256}/gzip`)).status).toBe(405)

    const random = crypto.getRandomValues(new Uint8Array(4000))
    await publish({ appId: freshApp(), bytes: random })
    const hash = await sha256Hex(random)
    const [stored] = cut(random) as [ReturnType<typeof cut>[number]]
    expect((await putPiece(hash, 0, stored.body)).status).toBe(200)
    expect((await join(hash, [stored.named])).status).toBe(413)
    expect(await env.BUNDLES.head(gzipKey(hash))).toBeNull()

    await env.DB.prepare('UPDATE releases SET bundle_size = ? WHERE bundle_sha256 = ?')
      .bind(GZIP_MAX_BYTES + 1, sha256)
      .run()
    expect((await putPiece(sha256, 0, piece.body)).status).toBe(413)
    expect((await join(sha256, [piece.named])).status).toBe(413)
  })
})

/** Bytes written as deflate reads them: `bits` puts a number lowest bit first, `code` a Huffman code highest first. */
function deflateBits(write: (bits: (value: number, length: number) => void, code: typeof bits) => void): Uint8Array {
  const out: number[] = []
  let at = 0
  const bit = (value: number) => {
    if (at % 8 === 0) out.push(0)
    out[out.length - 1] = (out[out.length - 1] as number) | (value << (at % 8))
    at += 1
  }
  const bits = (value: number, length: number) => {
    for (let i = 0; i < length; i++) bit((value >> i) & 1)
  }
  write(bits, (value, length) => {
    for (let i = length - 1; i >= 0; i--) bit((value >> i) & 1)
  })
  return new Uint8Array(out)
}

describe('isPiece', () => {
  // The bytes of a stored block's header that the probe starts with.
  const header = [1, 32, 0, 0xdf, 0xff]
  const text = new TextEncoder().encode('a piece of bytecode '.repeat(100))

  it('ends a piece with random bytes that no decoder can copy unread', () => {
    // A stored block starts with a length and its complement. After the probe's own header there must be no such pair,
    // whatever the random source gives.
    for (const byte of [0x00, 0x7f, 0xff, 0x42, 0xf5]) {
      const random = vi
        .spyOn(crypto, 'getRandomValues')
        .mockImplementation(((array: Uint8Array) =>
          array.map((_, index) => (array[index] = index % 4 < 2 ? byte : ~byte))) as never)
      const probe = gzipProbe()
      random.mockRestore()
      expect(probe.length).toBe(37)
      for (let at = 2; at + 3 < probe.length; at++) {
        const pair = [
          (probe[at] as number) ^ (probe[at + 2] as number),
          (probe[at + 1] as number) ^ (probe[at + 3] as number),
        ]
        expect([byte, at, pair]).not.toEqual([byte, at, [0xff, 0xff]])
      }
    }
  })

  it('takes what deflatePiece makes, of any length, whatever comes before it', () => {
    for (const part of [text, text.subarray(0, 1), crypto.getRandomValues(new Uint8Array(65_536))]) {
      expect([part.length, isPiece(deflatePiece(part), part)]).toEqual([part.length, true])
    }
  })

  it('refuses a stored block that would take what follows the piece as its own bytes', () => {
    // The bundle ends as the probe begins, so only the piece alone shows that bytes are missing.
    const ends = header.map((_, from) => header.slice(from))
    for (const tail of [...ends, [0, 0, 0xff, 0xff, ...header]]) {
      const part = concat(text, new Uint8Array(tail))
      // As much of the tail as is not the probe's to give stays in the piece's stored block.
      const inside = Math.max(0, tail.length - header.length)
      const length = inside + header.length + 32
      const stored = [length, 0, ~length & 0xff, 0xff, ...tail.slice(0, inside)]
      for (const final of [0, 1]) {
        const before = deflatePiece(part.subarray(0, part.length - tail.length))
        const piece = concat(before, new Uint8Array([final, ...stored]))
        expect([tail, final, isPiece(piece, part)]).toEqual([tail, final, false])
        // The same part, deflated as the CLI does it, is taken.
        expect(isPiece(deflatePiece(part), part)).toBe(true)
      }
      // A stored block whose lengths the probe's own bytes would finish.
      for (let cut = 0; cut <= 4; cut++) {
        const half = concat(deflatePiece(part), new Uint8Array([1, ...header.slice(1, 1 + cut)]))
        expect([cut, isPiece(half, part)]).toEqual([cut, false])
      }
    }
  })

  it('refuses a piece that ends the stream, stops inside a block or stops between two bytes', () => {
    const a = new TextEncoder().encode('A')
    // One fixed-Huffman block holding `A`: not final, then its end-of-block code.
    const block = (final: number, end: boolean) =>
      deflateBits((bits, code) => {
        bits(final, 1)
        bits(1, 2)
        code(0x30 + 0x41, 8)
        if (end) code(0, 7)
      })
    const flushed = (last: number) =>
      deflateBits((bits, code) => {
        bits(0, 1)
        bits(1, 2)
        code(0x30 + 0x41, 8)
        code(0, 7)
        bits(last, 1)
        bits(0, 2)
        bits(0, (8 - (21 % 8)) % 8)
        for (const byte of [0, 0, 0xff, 0xff]) bits(byte, 8)
      })
    // The same block, ended by an empty stored block, is a piece.
    expect(isPiece(flushed(0), a)).toBe(true)
    const wrong = {
      'a final empty block': flushed(1),
      'a final block': block(1, true),
      'no end of block': block(0, false),
      'no empty stored block': block(0, true),
      'a stored block with half its lengths': flushed(0).slice(0, -2),
      'a stored block with no lengths': flushed(0).slice(0, -4),
      // zlib's partial flush ends with an empty fixed block, between two bytes as often as not.
      'a partial flush': new Uint8Array(deflateRawSync(a, { finishFlush: constants.Z_PARTIAL_FLUSH })),
    }
    for (const [name, piece] of Object.entries(wrong)) expect([name, isPiece(piece, a)]).toEqual([name, false])
  })

  it('refuses a reference to bytes before the piece', () => {
    const piece = new Uint8Array(
      deflateRawSync(text, { dictionary: Buffer.from(text), finishFlush: constants.Z_SYNC_FLUSH }),
    )
    expect(isPiece(piece, text)).toBe(false)
  })
})

describe('crc32Combine', () => {
  it('gives the CRC-32 of two runs of bytes joined', () => {
    for (const [first, second] of [
      [0, 0],
      [0, 10],
      [10, 0],
      [1, 1],
      [1000, GZIP_PIECE_BYTES],
    ] as const) {
      const bytes = new Uint8Array(first + second).map((_, index) => (index * 7 + second) % 251)
      expect(crc32Combine(crc32(bytes.subarray(0, first)), crc32(bytes.subarray(first)), second)).toBe(crc32(bytes))
    }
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
    await upload(bytes, sha256)
    const BUNDLES = {
      get: (key: string) => (key === gzipKey(sha256) ? Promise.reject(new Error('unreadable')) : env.BUNDLES.get(key)),
      head: (key: string) => env.BUNDLES.head(key),
    } as unknown as R2Bucket
    const request = new Request('https://torq.test/', { headers: { 'accept-encoding': 'gzip' } })
    await expectRaw(await handleBundle({ ...env, BUNDLES }, request, sha256), bytes)
  })

  it("reads the client's own header, which Cloudflare keeps in `cf.clientAcceptEncoding`", async () => {
    const { bytes, sha256 } = await bundle()
    await upload(bytes, sha256)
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
