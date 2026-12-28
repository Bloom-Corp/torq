// A TQP1 decoder with every rule of docs/designs/patch-updates.md, sections 1 and 7. Publish checks each patch with it
// before uploading, and the test vectors state what a device's decoder must answer.
import { createInflateRaw } from 'node:zlib'

/** The patch broke a rule of the format. A device reports it as `patch:format`. */
export class PatchFormatError extends Error {
  constructor(why: string) {
    super(`patch: ${why}`)
  }
}

/** The inflated bytes of a patch, handed out in the amounts the decoder asks for. */
function reader(deflated: Uint8Array) {
  const inflate = createInflateRaw()
  inflate.end(deflated)
  const chunks = inflate[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>
  let chunk: Uint8Array = new Uint8Array(0)
  return {
    async read(into: Uint8Array): Promise<void> {
      for (let done = 0; done < into.length;) {
        if (chunk.length === 0) {
          let next: IteratorResult<Uint8Array>
          try {
            next = await chunks.next()
          } catch {
            throw new PatchFormatError('the stream cannot be inflated')
          }
          if (next.done === true) throw new PatchFormatError('the stream ends early')
          chunk = next.value
        }
        const part = chunk.subarray(0, into.length - done)
        into.set(part, done)
        done += part.length
        chunk = chunk.subarray(part.length)
      }
    },
    close: () => inflate.destroy(),
  }
}

/**
 * The bundle a patch gives from `base`. `size` is the signed size of the target, never the one the patch names. The
 * result is only bytes of that length: the caller compares its SHA-256. Nothing after the last step is read.
 */
export async function applyPatch(base: Uint8Array, patch: Uint8Array, size: number): Promise<Uint8Array<ArrayBuffer>> {
  const head = new DataView(patch.buffer, patch.byteOffset, patch.byteLength)
  if (patch.length < 8 || head.getUint32(0, true) !== 0x31505154) throw new PatchFormatError('not a TQP1 file')
  if (head.getUint32(4, true) !== size) throw new PatchFormatError('it is made for another size')
  const target = new Uint8Array(size)
  const stream = reader(patch.subarray(8))
  const header = new Uint8Array(12)
  const words = new DataView(header.buffer)
  const maxSteps = Math.floor(size / 16) + 1024
  try {
    for (let written = 0, at = 0, steps = 1; written < size; steps++) {
      await stream.read(header)
      at += words.getInt32(0, true)
      const add = words.getUint32(4, true)
      const copy = words.getUint32(8, true)
      // Every step writes something, stays inside the signed size, and has its place inside the base.
      if (steps > maxSteps) throw new PatchFormatError('too many steps')
      if (add + copy === 0 || add + copy > size - written) throw new PatchFormatError('a step has a wrong length')
      if (at < 0 || at + add > base.length) throw new PatchFormatError('a step reads outside the base')
      const added = target.subarray(written, written + add)
      await stream.read(added)
      for (let i = 0; i < add; i++) added[i] = (added[i] as number) + (base[at + i] as number)
      at += add
      written += add
      await stream.read(target.subarray(written, written + copy))
      written += copy
    }
    return target
  } finally {
    stream.close()
  }
}
