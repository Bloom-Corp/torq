// Generates patches.json, the contract of the TQP1 patch format (docs/designs/patch-updates.md, sections 1 and 7) that
// every decoder is tested against: the CLI's now, Swift's and Kotlin's with the SDKs that apply patches.
// Run: bun packages/torq-native-core/tests/vectors/generate-patches.ts        (writes patches.json)
//      bun packages/torq-native-core/tests/vectors/generate-patches.ts --check (fails when it holds something else)
//
// `bases` are the bundles held: the bytes of `base64`, `repeat` times over (once without it). Each case:
//   name, base:  what it shows, and the key of the base it is applied to
//   size, sha256: the SIGNED size and SHA-256 of the target, which a device takes from the manifest
//   patch:       the file, base64
//   expect:      "patch": it rebuilds `size` bytes with `sha256`
//                "patch:format": the decoder refuses it
//                "patch:hash": the decoder runs to the end, and the bytes do not have `sha256`
// A decoder never accepts other bytes, whatever it is given.
import { createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync, constants } from 'node:zlib'
import { encodePatch, packPatch } from '../../../torq-cli/src/patch/diff'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')
const join = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts))

/** Bytes that look random and are the same on every run (xorshift32). */
function noise(length: number, seed: number): Uint8Array {
  let x = seed
  return Uint8Array.from({ length }, () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return x & 255
  })
}

/** One step of the inflated stream, written by hand: `seek`, `add`, `copy`, then whatever bytes follow. */
function step(seek: number, add: number, copy: number, ...data: Uint8Array[]): Uint8Array {
  const head = new Uint8Array(12)
  const words = new DataView(head.buffer)
  words.setInt32(0, seek, true)
  words.setUint32(4, add, true)
  words.setUint32(8, copy, true)
  return join(head, ...data)
}

const file = (size: number, stream: Uint8Array): Uint8Array => packPatch(size, deflateRawSync(stream, { level: 9 }))

const bases: Record<string, { data: Uint8Array; repeat: number }> = {}
const whole = (name: string) => {
  const { data, repeat } = bases[name] as { data: Uint8Array; repeat: number }
  return join(...Array.from({ length: repeat }, () => data))
}
const cases: {
  name: string
  base: string
  size: number
  sha256: string
  patch: string
  expect: 'patch' | 'patch:format' | 'patch:hash'
}[] = []

/** `target` is what the developer signed. */
function add(name: string, base: string, target: Uint8Array, patch: Uint8Array, expect: (typeof cases)[number]['expect']) {
  const text = Buffer.from(patch).toString('base64')
  cases.push({ name, base, size: target.length, sha256: sha256(target), patch: text, expect })
}

// ---- The worked example of section 1, byte for byte. Always the first case.
bases.example = { data: bytes('release v12 is live'), repeat: 1 }
const exampleTarget = bytes('v13 is live, release it')
const example = Buffer.from(
  '54 51 50 31 17 00 00 00 e3 60 60 60 e0 06 62 26 06 10 60 64 80 02 1d 85 b7 ff ff ff e7 80 4b 40 40 66 09 00'.replaceAll(' ', ''),
  'hex',
)
add('worked-example', 'example', exampleTarget, example, 'patch')

// ---- Patches from the CLI's encoder.
const base = noise(4096, 1)
bases.noise = { data: base, repeat: 1 }
const edited = join(base.subarray(0, 900), bytes('a new line of code'), base.subarray(900, 2500), base.subarray(2600))
for (let i = 1000; i < 2000; i += 40) edited[i] = (edited[i] as number) + 3
add('edits', 'noise', edited, encodePatch(base, edited), 'patch')
const moved = join(base.subarray(3000), noise(100, 2), base.subarray(0, 3000))
add('moved-blocks-seek-backwards', 'noise', moved, encodePatch(base, moved), 'patch')
const fresh = noise(3000, 3)
add('nothing-in-common', 'noise', fresh, encodePatch(base, fresh), 'patch')
add('same-as-base', 'noise', base, encodePatch(base, base), 'patch')
add('empty-target', 'noise', new Uint8Array(0), encodePatch(base, new Uint8Array(0)), 'patch')

// A step longer than a decoder's buffer: the base has a period of 251 bytes, so a wrong place in it shows.
bases.long = { data: noise(251, 4), repeat: 280 }
const long = whole('long')
const longTarget = join(long.subarray(7), long.subarray(0, 30_000), noise(70, 5))
for (let i = 0; i < longTarget.length; i += 5000) longTarget[i] = (longTarget[i] as number) ^ 1
add('longer-than-a-buffer', 'long', longTarget, encodePatch(long, longTarget), 'patch')

// The same for new bytes: a `copy` of 70,000.
const copied = join(...Array.from({ length: 280 }, () => noise(250, 10))).subarray(0, 70_000)
const longCopy = join(step(0, 0, copied.length, copied), step(5, 40, 0, new Uint8Array(40)))
const longCopyTarget = join(copied, long.subarray(5, 45))
add('a-copy-longer-than-a-buffer', 'long', longCopyTarget, file(longCopyTarget.length, longCopy), 'patch')

// ---- Hand-written steps a decoder must accept.
const small = noise(64, 6)
bases.small = { data: small, repeat: 1 }
add('add-0-at-the-end-of-the-base', 'small', bytes('new'), file(3, step(64, 0, 3, bytes('new'))), 'patch')
add('add-up-to-the-end-of-the-base', 'small', small.subarray(56), file(8, step(56, 8, 0, new Uint8Array(8))), 'patch')
add(
  'differences-wrap-at-256',
  'small',
  small.map((byte) => byte + 200),
  file(64, step(0, 64, 0, new Uint8Array(64).fill(200))),
  'patch',
)

// The second step's header lies across the first 64 KB of the inflated stream, where a decoder refills its buffer.
const atEdge = 65_536 - 6 - 12
const tail = noise(20, 9)
const edge = join(step(0, atEdge, 0, new Uint8Array(atEdge)), step(0, 0, tail.length, tail))
const edgeTarget = join(long.subarray(0, atEdge), tail)
add('a-step-header-across-64-kb', 'long', edgeTarget, file(edgeTarget.length, edge), 'patch')

// The most steps a target may take is size / 16 + 1024, rounded down: for 2,055 bytes, 1,152.
const many = noise(2055, 7)
const inSteps = (count: number) =>
  join(
    ...Array.from({ length: count - 1 }, (_, i) => step(0, 0, 1, many.subarray(i, i + 1))),
    step(0, 0, many.length - count + 1, many.subarray(count - 1)),
  )
add('the-most-steps', 'small', many, file(many.length, inSteps(1152)), 'patch')
add('one-step-too-many', 'small', many, file(many.length, inSteps(1153)), 'patch:format')

// ---- What follows the last step is not read.
const target = small.slice(0, 40)
const good = step(0, 40, 0, new Uint8Array(40))
add('bytes-after-the-stream', 'small', target, join(file(40, good), bytes('x')), 'patch')
add('bytes-after-the-last-step', 'small', target, file(40, join(good, new Uint8Array(1 << 20))), 'patch')

// ---- The header.
const goodFile = file(40, good)
add('empty-file', 'small', target, new Uint8Array(0), 'patch:format')
add('shorter-than-the-header', 'small', target, goodFile.subarray(0, 6), 'patch:format')
add('wrong-magic', 'small', target, join(bytes('TQP2'), goodFile.subarray(4)), 'patch:format')
add('size-field-larger-than-signed', 'small', target, file(41, good), 'patch:format')
add('size-field-smaller-than-signed', 'small', target, file(39, good), 'patch:format')

// ---- A stream that ends early or cannot be inflated.
add('header-only', 'small', target, goodFile.subarray(0, 8), 'patch:format')
add('empty-stream', 'small', target, file(40, new Uint8Array(0)), 'patch:format')
add('not-deflate', 'small', target, packPatch(40, new Uint8Array([7, 1, 2, 3, 4, 5])), 'patch:format')
const cut = encodePatch(base, edited)
add('compressed-stream-cut-in-half', 'noise', edited, cut.subarray(0, cut.length >> 1), 'patch:format')
add('ends-inside-a-step-header', 'small', target, file(40, good.subarray(0, 7)), 'patch:format')
add('ends-inside-the-differences', 'small', target, file(40, good.subarray(0, 30)), 'patch:format')
add('ends-one-byte-early', 'small', target, file(40, step(0, 0, 40, target.subarray(1))), 'patch:format')

// ---- Steps that write nothing, or too much, and numbers that would wrap.
add('a-step-that-writes-nothing', 'small', target, file(40, join(step(0, 0, 0), good)), 'patch:format')
add('a-bomb-of-empty-steps', 'small', target, file(40, new Uint8Array(12 << 17)), 'patch:format')
add('more-output-than-signed', 'small', target, file(40, step(0, 0, 41, new Uint8Array(1 << 20))), 'patch:format')
const second = join(step(0, 30, 0, new Uint8Array(30)), step(0, 0, 11, new Uint8Array(11)))
add('a-later-step-past-the-signed-size', 'small', target, file(40, second), 'patch:format')
const huge = new Uint8Array(64)
add('counts-that-wrap-32-bits', 'small', target, file(40, step(0, 0xffffffff, 2, huge)), 'patch:format')
add('two-largest-counts', 'small', target, file(40, step(0, 0xffffffff, 0xffffffff, huge)), 'patch:format')
// Here the bytes are there for a wrong reading to run to the end: counts read as signed make these 40 bytes of
// output, and so does a sum in 32 bits.
const shifted = join(new Uint8Array(1), target)
add('add-negative-as-signed', 'small', target, file(40, step(0, 0xffffffff, 41, shifted)), 'patch:format')
const zeros = new Uint8Array(1 << 20)
add('copy-negative-as-signed', 'small', target, file(40, step(0, 41, 0xffffffff, zeros)), 'patch:format')

// ---- Reads outside the base. The place is checked at every step, also when nothing is added.
const pad = new Uint8Array(40)
add('starts-past-the-base', 'small', target, file(40, step(65, 0, 40, pad)), 'patch:format')
add('starts-before-the-base', 'small', target, file(40, step(-1, 40, 0, pad)), 'patch:format')
add('runs-over-the-end-of-the-base', 'small', target, file(40, step(25, 40, 0, pad)), 'patch:format')
add('the-smallest-seek', 'small', target, file(40, step(-(2 ** 31), 1, 39, pad)), 'patch:format')
add('the-largest-seek', 'small', target, file(40, step(2 ** 31 - 1, 1, 39, pad)), 'patch:format')
const back = join(step(0, 20, 0, new Uint8Array(20)), step(-21, 20, 0, new Uint8Array(20)))
add('a-later-seek-before-the-base', 'small', target, file(40, back), 'patch:format')
bases.short = { data: small.subarray(0, 39), repeat: 1 }
add('a-base-that-is-too-short', 'short', target, goodFile, 'patch:format')

// ---- Well formed, and not the signed bytes.
add('wrong-differences', 'small', target, file(40, step(0, 40, 0, new Uint8Array(40).fill(1))), 'patch:hash')
add('wrong-new-bytes', 'small', target, file(40, step(0, 0, 40, pad)), 'patch:hash')
bases.other = { data: noise(64, 8), repeat: 1 }
add('another-base', 'other', target, goodFile, 'patch:hash')

const json = {
  format: 'TQP1',
  bases: Object.fromEntries(
    Object.entries(bases).map(([name, { data, repeat }]) => [
      name,
      { base64: Buffer.from(data).toString('base64'), ...(repeat > 1 ? { repeat } : {}) },
    ]),
  ),
  cases,
}

/** A case with its stream inflated: two zlib builds may compress the same bytes differently. */
const meaning = (text: string) => {
  const parsed = JSON.parse(text) as typeof json
  for (const item of parsed.cases) {
    const patch = Buffer.from(item.patch, 'base64')
    if (item.name === 'worked-example' || patch.length <= 8) continue
    try {
      const stream = inflateRawSync(patch.subarray(8), { finishFlush: constants.Z_SYNC_FLUSH })
      item.patch = `${patch.subarray(0, 8).toString('hex')}:${sha256(stream)}`
    } catch {
      // Not deflate: compared as it is.
    }
  }
  return JSON.stringify(parsed)
}

const out = new URL('./patches.json', import.meta.url)
const written = `${JSON.stringify(json, null, 2)}\n`
if (process.argv.includes('--check')) {
  if (meaning(await Bun.file(out).text()) !== meaning(written)) {
    console.error('patches.json is not what generate-patches.ts makes; run it again')
    process.exit(1)
  }
} else {
  await Bun.write(out, written)
  console.log(`wrote patches.json: ${cases.length} cases, ${written.length} bytes`)
}
