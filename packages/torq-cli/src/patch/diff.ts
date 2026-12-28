// The TQP1 encoder (docs/designs/patch-updates.md, section 1): bsdiff's method, in one raw deflate stream.
//
// The suffix sort, the search and the way a match is grown follow bsdiff.c closely:
//
// Copyright 2003-2005 Colin Percival
// All rights reserved
//
// Redistribution and use in source and binary forms, with or without modification, are permitted providing that the
// following conditions are met:
// 1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following
//    disclaimer.
// 2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
//    disclaimer in the documentation and/or other materials provided with the distribution.
//
// THIS SOFTWARE IS PROVIDED BY THE AUTHOR ``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED
// TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL
// THE AUTHOR BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING,
// BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
// NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF
// SUCH DAMAGE.
import { deflateRawSync } from 'node:zlib'
import { applyPatch } from './apply'

const MAGIC = 'TQP1'

/** One step of a patch: rebuild `add` bytes from `base[from]` and `target[to]`, then take `copy` bytes of the target. */
export interface Step {
  from: number
  to: number
  add: number
  copy: number
}

/** The sort by one group's ranks, made once per bundle: it is called for every group, millions of times. */
function groupSorter(I: Int32Array, V: Int32Array): (start: number, length: number, h: number) => void {
  // A stack in place of recursion, as pairs of a start and a length. A negative length marks "these are the equal
  // ones: give them their rank", which has to run after the smaller ones are sorted and before the larger ones.
  const stack: number[] = []
  let step = 0
  const swap = (a: number, b: number) => {
    const held = I[a] as number
    I[a] = I[b] as number
    I[b] = held
  }
  const key = (i: number) => V[(I[i] as number) + step] as number
  return (start, length, h) => {
    step = h
    stack.push(start, length)
    while (stack.length > 0) {
      const len = stack.pop() as number
      const from = stack.pop() as number
      if (len < 0) {
        const last = from - len - 1
        for (let i = from; i <= last; i++) V[I[i] as number] = last
        if (len === -1) I[from] = -1
        continue
      }
      if (len < 16) {
        for (let k = from, j = 0; k < from + len; k += j) {
          j = 1
          let smallest = key(k)
          for (let i = 1; k + i < from + len; i++) {
            const value = key(k + i)
            if (value < smallest) {
              smallest = value
              j = 0
            }
            if (value === smallest) {
              swap(k + j, k + i)
              j++
            }
          }
          for (let i = 0; i < j; i++) V[I[k + i] as number] = k + j - 1
          if (j === 1) I[k] = -1
        }
        continue
      }
      const pivot = key(from + (len >> 1))
      let jj = from
      let kk = 0
      for (let i = from; i < from + len; i++) {
        const value = key(i)
        if (value < pivot) jj++
        else if (value === pivot) kk++
      }
      kk += jj
      let i = from
      let j = 0
      let k = 0
      while (i < jj) {
        const value = key(i)
        if (value < pivot) i++
        else if (value === pivot) swap(i, jj + j++)
        else swap(i, kk + k++)
      }
      while (jj + j < kk) {
        if (key(jj + j) === pivot) j++
        else swap(jj + j, kk + k++)
      }
      // Pushed in the reverse of the order they run in.
      if (from + len > kk) stack.push(kk, from + len - kk)
      stack.push(jj, jj - kk)
      if (jj > from) stack.push(from, jj - from)
    }
  }
}

/** The suffixes of `data` in order, the empty one first (bsdiff's `qsufsort`). It takes 8 bytes of memory per byte. */
export function suffixArray(data: Uint8Array): Int32Array {
  const size = data.length
  const I = new Int32Array(size + 1)
  const V = new Int32Array(size + 1)
  const buckets = new Int32Array(256)
  for (const byte of data) buckets[byte] = (buckets[byte] as number) + 1
  for (let c = 1; c < 256; c++) buckets[c] = (buckets[c] as number) + (buckets[c - 1] as number)
  buckets.copyWithin(1, 0, 255)
  buckets[0] = 0
  for (let i = 0; i < size; i++) {
    const byte = data[i] as number
    const at = (buckets[byte] as number) + 1
    buckets[byte] = at
    I[at] = i
  }
  I[0] = size
  for (let i = 0; i < size; i++) V[i] = buckets[data[i] as number] as number
  for (let c = 0; c < 256; c++) {
    const before = c === 0 ? 0 : (buckets[c - 1] as number)
    if ((buckets[c] as number) === before + 1) I[buckets[c] as number] = -1
  }
  I[0] = -1
  const sortGroup = groupSorter(I, V)
  for (let h = 1; I[0] !== -(size + 1); h += h) {
    let sorted = 0
    let i = 0
    while (i < size + 1) {
      const entry = I[i] as number
      if (entry < 0) {
        sorted -= entry
        i -= entry
      } else {
        if (sorted > 0) I[i - sorted] = -sorted
        const length = (V[entry] as number) + 1 - i
        sortGroup(i, length, h)
        i += length
        sorted = 0
      }
    }
    if (sorted > 0) I[i - sorted] = -sorted
  }
  for (let i = 0; i < size + 1; i++) I[V[i] as number] = i
  return I
}

/** bsdiff's main loop: the runs of `base` that `target` is made from, each with the new bytes that follow it. */
export function diffSteps(base: Uint8Array, target: Uint8Array): Step[] {
  const I = suffixArray(base)
  const baseSize = base.length
  const size = target.length
  const steps: Step[] = []

  const matchLength = (from: number, to: number): number => {
    const most = Math.min(baseSize - from, size - to)
    let n = 0
    while (n < most && base[from + n] === target[to + n]) n++
    return n
  }
  const isBefore = (from: number, to: number): boolean => {
    const most = Math.min(baseSize - from, size - to)
    for (let n = 0; n < most; n++) {
      const difference = (base[from + n] as number) - (target[to + n] as number)
      if (difference !== 0) return difference < 0
    }
    return false
  }
  // Where in `base` the longest match of `target[to...]` starts, and its length.
  let position = 0
  const search = (to: number): number => {
    let low = 0
    let high = baseSize
    while (high - low >= 2) {
      const middle = low + ((high - low) >> 1)
      if (isBefore(I[middle] as number, to)) low = middle
      else high = middle
    }
    const lower = matchLength(I[low] as number, to)
    const upper = matchLength(I[high] as number, to)
    position = I[lower > upper ? low : high] as number
    return Math.max(lower, upper)
  }

  let scan = 0
  let length = 0
  let lastScan = 0
  let lastPosition = 0
  let lastOffset = 0
  while (scan < size) {
    // How many bytes of the match the current alignment already gets right.
    let oldScore = 0
    scan += length
    for (let counted = scan; scan < size; scan++) {
      length = search(scan)
      for (; counted < scan + length; counted++) {
        // In bounds first: one read past an array's end makes every read in this loop several times slower.
        if (counted + lastOffset < baseSize && base[counted + lastOffset] === target[counted]) oldScore++
      }
      // Leave the current alignment only for a match that is better by more than 8 bytes.
      if ((length === oldScore && length !== 0) || length > oldScore + 8) break
      if (scan + lastOffset < baseSize && base[scan + lastOffset] === target[scan]) oldScore--
    }
    if (length === oldScore && scan !== size) continue

    // Grow the last region forwards, and the new one backwards, while at least half of the bytes agree.
    let forward = 0
    for (let i = 0, same = 0, best = 0; lastScan + i < scan && lastPosition + i < baseSize;) {
      if (base[lastPosition + i] === target[lastScan + i]) same++
      i++
      if (same * 2 - i > best * 2 - forward) {
        best = same
        forward = i
      }
    }
    let backward = 0
    if (scan < size) {
      for (let i = 1, same = 0, best = 0; scan >= lastScan + i && position >= i; i++) {
        if (base[position - i] === target[scan - i]) same++
        if (same * 2 - i > best * 2 - backward) {
          best = same
          backward = i
        }
      }
    }
    // Where the two overlap, split them at the point that keeps the most equal bytes.
    const overlap = lastScan + forward - (scan - backward)
    if (overlap > 0) {
      let score = 0
      let best = 0
      let keep = 0
      for (let i = 0; i < overlap; i++) {
        if (target[lastScan + forward - overlap + i] === base[lastPosition + forward - overlap + i]) score++
        if (target[scan - backward + i] === base[position - backward + i]) score--
        if (score > best) {
          best = score
          keep = i + 1
        }
      }
      forward += keep - overlap
      backward -= keep
    }
    steps.push({ from: lastPosition, to: lastScan, add: forward, copy: scan - backward - (lastScan + forward) })
    lastScan = scan - backward
    lastPosition = position - backward
    lastOffset = position - scan
  }
  return steps
}

/** The inflated stream of a patch: each step's `seek`, `add` and `copy`, its differences and its new bytes. */
export function stepStream(base: Uint8Array, target: Uint8Array, steps: readonly Step[]): Uint8Array {
  // A step that writes nothing is not allowed. Its move is in the next step's `seek`, which is counted from `at`.
  const writing = steps.filter((step) => step.add + step.copy > 0)
  const stream = new Uint8Array(writing.reduce((total, step) => total + 12 + step.add + step.copy, 0))
  const words = new DataView(stream.buffer)
  let out = 0
  let at = 0
  for (const { from, to, add, copy } of writing) {
    // Without bytes to add there is nothing to read, so the place in the base stays.
    words.setInt32(out, add > 0 ? from - at : 0, true)
    words.setUint32(out + 4, add, true)
    words.setUint32(out + 8, copy, true)
    out += 12
    if (add > 0) at = from + add
    for (let i = 0; i < add; i++) stream[out + i] = (target[to + i] as number) - (base[from + i] as number)
    out += add
    stream.set(target.subarray(to + add, to + add + copy), out)
    out += copy
  }
  return stream
}

/** A TQP1 file: the magic, the target's size, and the deflated step stream. */
export function packPatch(size: number, deflated: Uint8Array): Uint8Array<ArrayBuffer> {
  const patch = new Uint8Array(8 + deflated.length)
  patch.set(new TextEncoder().encode(MAGIC))
  new DataView(patch.buffer).setUint32(4, size, true)
  patch.set(deflated, 8)
  return patch
}

/**
 * The patch that turns `base` into `target`. A target shuffled out of very short pieces of the base can take more
 * steps than a decoder accepts (`size / 16 + 1024`); `checkedPatch` refuses such a patch. Real bundles use a few
 * thousand.
 */
export function encodePatch(base: Uint8Array, target: Uint8Array): Uint8Array<ArrayBuffer> {
  const stream = stepStream(base, target, diffSteps(base, target))
  return packPatch(target.length, deflateRawSync(stream, { level: 9 }))
}

/** The patch from `encode`, after a decoder has rebuilt the target from it: publish uploads no other. */
export async function checkedPatch(
  base: Uint8Array,
  target: Uint8Array,
  encode: typeof encodePatch = encodePatch,
): Promise<Uint8Array<ArrayBuffer>> {
  const patch = encode(base, target)
  const built = await applyPatch(base, patch, target.length)
  if (Buffer.compare(built, target) !== 0) throw new Error('the patch does not give the target')
  return patch
}
