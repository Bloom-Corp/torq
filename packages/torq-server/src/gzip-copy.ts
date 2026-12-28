// The gzip copy of a bundle, stored beside it. The console Worker joins one at publish (`dash-bundles.ts`, from the
// pieces of `gzip-pieces.ts`), `torq move` checks the staged ones, and the device Worker sends them (`bundles.ts`).
import { sha256Hex } from 'torq-protocol'

/** Where the gzip copies are stored. A key under it is not 64 hex characters, so the bundle route never takes it. */
export const GZIP_PREFIX = 'gzip/'
export const gzipKey = (sha256: string): string => `${GZIP_PREFIX}${sha256}`
/** Where checked pieces wait to be joined. Nothing serves them, and `torq move` leaves them behind. */
export const GZIP_PIECES_PREFIX = 'gzip-pieces/'

/**
 * True when a gzip member follows an empty one: the empty trailer's eight zero bytes, then the next member's `1f 8b`.
 * Random bytes hold that about once in 2^80 places, and a false match only means no copy.
 */
function followsEmptyMember(gzip: Uint8Array): boolean {
  for (let at = gzip.indexOf(0x1f, 8); at >= 0; at = gzip.indexOf(0x1f, at + 1)) {
    if (gzip[at + 1] === 0x8b && gzip.subarray(at - 8, at).every((byte) => byte === 0)) return true
  }
  return false
}

/** True when `gzip` inflates to exactly `size` bytes with this SHA-256. */
export async function isGzipOf(gzip: Uint8Array, sha256: string, size: number): Promise<boolean> {
  // A client may read only the first member of files joined end to end. The last four bytes are the last member's
  // length, so with the size checked below any other member is empty, and an empty one in front is looked for here.
  if (gzip.length < 18) return false
  if (new DataView(gzip.buffer, gzip.byteOffset).getUint32(gzip.length - 4, true) !== size) return false
  if (followsEmptyMember(gzip)) return false
  const inflated = new Uint8Array(size)
  let length = 0
  try {
    const stream = new Blob([gzip as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'))
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (length + value.byteLength > size) {
        await reader.cancel()
        return false
      }
      inflated.set(value, length)
      length += value.byteLength
    }
  } catch {
    return false
  }
  return length === size && (await sha256Hex(inflated)) === sha256
}
