// A bundle's gzip copy, made of pieces. The CLI deflates each piece of the bundle on its own, the console checks each one
// in a request of its own and then joins them (`dash-bundles.ts`), so that each request fits the Workers free plan's
// 10 ms of CPU. It imports `node:zlib`, so the device Worker must never import it.
import { Buffer } from 'node:buffer'
import { constants, deflateRawSync, inflateRawSync } from 'node:zlib'
import { GZIP_PIECES_PREFIX } from './gzip-copy'

/** The bytes of the bundle in each piece; the last one has the rest. */
export const GZIP_PIECE_BYTES = 512 * 1024
/**
 * The most pieces a copy has, so the largest bundle with one is 20 MiB. Joining reads each piece from R2, and the free
 * plan allows 50 subrequests a request.
 */
export const GZIP_MAX_PIECES = 40
export const GZIP_MAX_BYTES = GZIP_MAX_PIECES * GZIP_PIECE_BYTES

/** The most bytes a deflated piece of `length` bytes takes: deflate stores what it cannot shrink, with a little more. */
export const pieceBodyMax = (length: number): number => length + (length >> 10) + 64

/** Where a checked piece waits. The CRC-32 of its part of the bundle is in the key, so the join can't name another. */
export const gzipPieceKey = (sha256: string, index: number, crc: number): string =>
  `${GZIP_PIECES_PREFIX}${sha256}/${GZIP_PIECE_BYTES}/${index}-${crc.toString(16).padStart(8, '0')}`

/** Raw deflate from a fresh state, ended on a byte boundary with no final block, so that pieces can be joined. */
export const deflatePiece = (part: Uint8Array): Uint8Array<ArrayBuffer> =>
  new Uint8Array(deflateRawSync(part, { level: 9, finishFlush: constants.Z_SYNC_FLUSH }))

/**
 * A final stored block, not compressed, of 32 bytes that a piece could not know. Each has its top bit set, so no four of
 * them are a stored block's length and its complement: a piece can't get a decoder to copy them without reading them.
 */
export function gzipProbe(): Buffer {
  const bytes = crypto.getRandomValues(new Uint8Array(32)).map((byte) => byte | 0x80)
  return Buffer.from([1, 32, 0, 0xdf, 0xff, ...bytes])
}

/**
 * True when `piece` can stand for `part` anywhere in a joined stream (docs/designs/torq.md, the gzip copy). The piece is
 * inflated with the probe after it. It must give `part`, then the probe's bytes, and a stream that ends. So it does not
 * end the stream itself, and it leaves the decoder between two blocks, on a byte boundary. A reference to bytes before the
 * piece is an error, so what comes before it changes nothing.
 */
export function isPiece(piece: Uint8Array, part: Uint8Array): boolean {
  const probe = gzipProbe()
  // One output chunk, so nothing is copied together at the end. The limit stops a piece that inflates to far more; it is
  // over one chunk because some versions of workerd count the chunks they have room for, not the bytes they give.
  const chunkSize = part.length + 64
  const limits = { chunkSize, maxOutputLength: 2 * chunkSize }
  try {
    // One stored block can pass the check below: a final one that says it is longer than what the piece holds of it, and
    // takes the probe's header as the end of the part. That header ends in 0xff, so only for such a part is the piece
    // inflated alone too, and must then give all of it.
    if (part[part.length - 1] === 0xff) {
      const alone = inflateRawSync(piece, { finishFlush: constants.Z_SYNC_FLUSH, ...limits })
      if (!alone.equals(part)) return false
    }
    const inflated = inflateRawSync(Buffer.concat([piece, probe]), limits)
    return (
      inflated.length === part.length + 32 &&
      inflated.subarray(0, part.length).equals(part) &&
      inflated.subarray(part.length).equals(probe.subarray(5))
    )
  } catch {
    return false
  }
}

/** The product of two polynomials modulo CRC-32's, both bit-reversed, as zlib's `multmodp` does it. */
function multiply(a: number, b: number): number {
  let product = 0
  for (let mask = 0x80000000; mask !== 0; mask >>>= 1) {
    if (a & mask) product ^= b
    b = b & 1 ? (b >>> 1) ^ 0xedb88320 : b >>> 1
  }
  return product >>> 0
}

/** The CRC-32 of two runs of bytes joined, from each one's CRC and the second one's length. */
export function crc32Combine(first: number, second: number, secondLength: number): number {
  // x^0, then x^(8 * secondLength) by repeated squaring of x^8.
  let shift = 0x80000000
  for (let power = 0x00800000, left = secondLength; left > 0; left = Math.floor(left / 2)) {
    if (left % 2 === 1) shift = multiply(power, shift)
    power = multiply(power, power)
  }
  return (multiply(shift, first) ^ second) >>> 0
}

const HEADER = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff])

/** What the server puts around the pieces: the gzip header, and a final empty block with the trailer. */
export function gzipFrame(crc: number, size: number): { header: Uint8Array; end: Uint8Array } {
  const end = new Uint8Array([3, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  const view = new DataView(end.buffer)
  view.setUint32(2, crc, true)
  view.setUint32(6, size, true)
  return { header: HEADER, end }
}

/** Bytes a joined copy has beside its pieces. */
export const GZIP_FRAME_BYTES = 20
