// The console's upload of a bundle's gzip copy, at publish: one request for each piece, then one that joins them. It is
// checked here and never on a device's request, and the device Worker never imports this file.
import { Buffer } from 'node:buffer'
import { crc32 } from 'node:zlib'
import { HEX64 } from 'torq-protocol'
import { readCapped } from './body-cap'
import type { DashContext } from './dash'
import { gzipKey } from './gzip-copy'
import {
  GZIP_FRAME_BYTES,
  GZIP_MAX_BYTES,
  GZIP_PIECE_BYTES,
  crc32Combine,
  gzipFrame,
  gzipPieceKey,
  isPiece,
  pieceBodyMax,
} from './gzip-pieces'
import { HttpError, badRequest, json } from './http'

/** The signed size of a release's bundle. Only a release's bundle gets a copy, never an asset. */
async function bundleSize({ env }: DashContext, sha256: string): Promise<number> {
  if (!HEX64.test(sha256)) throw badRequest('the sha256 must be 64 lowercase hex characters')
  const release = await env.DB.prepare('SELECT bundle_size FROM releases WHERE bundle_sha256 = ? LIMIT 1')
    .bind(sha256)
    .first<{ bundle_size: number }>()
  if (!release) throw new HttpError('not_found', 'no release has this bundle')
  if (release.bundle_size > GZIP_MAX_BYTES) {
    throw new HttpError('payload_too_large', `a bundle over ${GZIP_MAX_BYTES} bytes has no gzip copy`)
  }
  return release.bundle_size
}

/** `PUT /v1/dash/bundles/<sha256>/gzip/<index>`: one deflated piece of a published bundle. */
export async function putBundleGzipPiece(context: DashContext, match: RegExpExecArray): Promise<Response> {
  const { env, request } = context
  const sha256 = match[1] ?? ''
  const size = await bundleSize(context, sha256)
  if (await env.BUNDLES.head(gzipKey(sha256))) return json({ stored: false })
  const index = Number(match[2])
  const offset = index * GZIP_PIECE_BYTES
  if (!/^(0|[1-9]\d?)$/.test(match[2] ?? '') || offset >= size) throw badRequest('the bundle has no such piece')
  const length = Math.min(GZIP_PIECE_BYTES, size - offset)
  const piece = await readCapped(request, pieceBodyMax(length), 'a gzip piece')
  // The stored bundle was checked against its SHA-256 when it was stored (`createRelease`), so it is the truth here.
  const object = await env.BUNDLES.get(sha256, { range: { offset, length } })
  if (!object) throw new HttpError('not_found', 'the bundle is not stored')
  const part = Buffer.from(await new Response(object.body).arrayBuffer())
  // A wrong piece would make devices reject a good release, so nothing is stored unchecked.
  if (part.length !== length || !isPiece(piece, part)) {
    throw new HttpError('hash_mismatch', 'the body is not a deflated piece of the bundle')
  }
  await env.BUNDLES.put(gzipPieceKey(sha256, index, crc32(part)), piece)
  return json({ stored: true })
}

/** The `[bytes, crc32]` of each piece, in order, as the join request names them. */
async function readPieces(request: Request, size: number): Promise<[number, number][]> {
  const count = Math.ceil(size / GZIP_PIECE_BYTES)
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder().decode(await readCapped(request, 4096, 'a list of pieces')))
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw badRequest('body is not valid JSON')
  }
  const pieces = (body as { pieces?: unknown } | null)?.pieces
  const valid = (piece: unknown): boolean =>
    Array.isArray(piece) &&
    Number.isInteger(piece[0]) &&
    piece[0] > 0 &&
    piece[0] <= pieceBodyMax(GZIP_PIECE_BYTES) &&
    Number.isInteger(piece[1]) &&
    piece[1] >= 0 &&
    piece[1] <= 0xffffffff
  if (!Array.isArray(pieces) || pieces.length !== count || !pieces.every(valid)) {
    throw badRequest(`pieces must be ${count} pairs of a piece's bytes and CRC-32`)
  }
  return pieces as [number, number][]
}

/** `POST /v1/dash/bundles/<sha256>/gzip`: joins the checked pieces into the gzip copy of the bundle. */
export async function joinBundleGzip(context: DashContext, match: RegExpExecArray): Promise<Response> {
  const { env, request } = context
  const sha256 = match[1] ?? ''
  const size = await bundleSize(context, sha256)
  const key = gzipKey(sha256)
  if (await env.BUNDLES.head(key)) return json({ stored: false })
  const pieces = await readPieces(request, size)
  const total = pieces.reduce((sum, [bytes]) => sum + bytes, GZIP_FRAME_BYTES)
  if (total >= size) throw new HttpError('payload_too_large', 'the gzip copy is not smaller than the bundle')
  let crc = 0
  for (const [index, [, part]] of pieces.entries()) {
    crc = crc32Combine(crc, part, Math.min(GZIP_PIECE_BYTES, size - index * GZIP_PIECE_BYTES))
  }
  const keys = pieces.map(([, part], index) => gzipPieceKey(sha256, index, part))
  try {
    await putJoined(
      env.BUNDLES,
      key,
      keys,
      pieces.map(([bytes]) => bytes),
      total,
      gzipFrame(crc, size),
    )
  } catch (error) {
    // Another join of the same bundle may have finished first and deleted the pieces.
    if (await env.BUNDLES.head(key)) return json({ stored: false })
    throw error
  }
  // A leftover piece is never served, and the next upload of these bytes writes over it.
  await env.BUNDLES.delete(keys).catch(() => undefined)
  return json({ stored: true })
}

/**
 * Streams the header, each piece and the end into one `put`, so the copy appears whole or not at all. The pieces are read
 * one at a time and never held together. A missing piece, or one of another length, stops the put.
 */
async function putJoined(
  bucket: R2Bucket,
  key: string,
  pieces: string[],
  lengths: number[],
  total: number,
  { header, end }: { header: Uint8Array; end: Uint8Array },
): Promise<void> {
  // R2 takes a stream only with a known length. Bun has no such stream, so there the bytes are counted: a piece that
  // ends early must fail the put, never leave a copy with a gap.
  let copied = 0
  const { readable, writable } =
    typeof FixedLengthStream === 'undefined'
      ? new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            copied += chunk.byteLength
            controller.enqueue(chunk)
          },
          flush() {
            if (copied !== total) throw new Error(`the gzip copy has ${copied} of ${total} bytes`)
          },
        })
      : new FixedLengthStream(total)
  const write = async (bytes: Uint8Array): Promise<void> => {
    const writer = writable.getWriter()
    await writer.write(bytes)
    writer.releaseLock()
  }
  const join = async (): Promise<void> => {
    await write(header)
    for (const [index, piece] of pieces.entries()) {
      const object = await bucket.get(piece)
      if (!object || object.size !== lengths[index]) {
        await object?.body.cancel()
        throw new HttpError('conflict', `piece ${index} is not stored; upload it again`)
      }
      await object.body.pipeTo(writable, { preventClose: true })
    }
    await write(end)
    await writable.close()
  }
  const [joined, stored] = await Promise.allSettled([
    join().catch(async (error: unknown) => {
      await writable.abort(error).catch(() => undefined)
      throw error
    }),
    // A put that fails before it reads would leave the writer waiting.
    bucket.put(key, readable).catch(async (error: unknown) => {
      await readable.cancel(error).catch(() => undefined)
      throw error
    }),
  ])
  // The join's own refusal of a piece says why. Any other failure of it follows from a put that failed first.
  if (joined.status === 'rejected' && (joined.reason instanceof HttpError || stored.status === 'fulfilled')) {
    throw joined.reason
  }
  if (stored.status === 'rejected') throw stored.reason
}
