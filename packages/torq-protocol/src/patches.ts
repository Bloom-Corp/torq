// Patch updates (docs/designs/patch-updates.md): what a release records about its patches, and what the launch answer
// offers. A patch is only a cheaper way to the signed bytes, so nothing here is signed or trusted.
import { HEX64, isRecord } from './guards'

/** The most releases publish makes patches from, and the most registered store builds. */
export const PATCH_BASES = 5
export const PATCH_BUILDS = 3
/** Bundles over this get no patches: a diff's time and memory grow with the size. */
export const PATCH_MAX_BUNDLE = 16 * 1024 * 1024

/** The `reason` of a `downloaded` event when a patch was tried for the release: `patch` worked, the others fell back. */
export const PATCH_REASONS = [
  'patch',
  'patch:base',
  'patch:network',
  'patch:server',
  'patch:transfer',
  'patch:format',
  'patch:hash',
  'patch:storage',
  'patch:time',
  'patch:died',
  'patch:error',
] as const
export type PatchReason = (typeof PATCH_REASONS)[number]

export interface PatchOffer {
  /** The SHA-256 of the patch, which `/v1/bundles/<sha256>` serves. */
  sha256: string
  /** The SHA-256 of the bundle the patch starts from. */
  base: string
  size: number
}

/** A release's patches, keyed by what a device says it holds (`patchKey`). */
export type ReleasePatches = Record<string, PatchOffer>

// A release id, or `build:` and a store build's version as a launch may send it (at most 64 characters).
const KEY = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|build:[^]{1,64})$/
// The server puts a key into a JSON path between quotes. A quote, a backslash or a control character would leave the
// path, so a key with one names nothing.
// oxlint-disable-next-line no-control-regex
const UNSAFE = /["\\\u0000-\u001f]/

/** The key a device's patch is stored under, or null when what it says it holds can't be one. */
export function patchKey(currentUpdateId: string | null, binaryVersion: string): string | null {
  const key = currentUpdateId ?? `build:${binaryVersion}`
  return UNSAFE.test(key) ? null : key
}

const isHash = (value: unknown): boolean => typeof value === 'string' && HEX64.test(value)

/** Exactly `sha256`, `base` and `size`, a whole number from 9 bytes to 8 MB. */
export function isPatchOffer(value: unknown): value is PatchOffer {
  if (!isRecord(value) || Object.keys(value).length !== 3) return false
  const { sha256, base, size } = value
  return (
    isHash(sha256) && isHash(base) && Number.isInteger(size) && (size as number) >= 9 && (size as number) <= 8388608
  )
}

/** The `patches` field of a new release: at most 8 entries, or null when anything about it is wrong. */
export function parseReleasePatches(text: string): ReleasePatches | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const entries = Object.entries(value)
  const good = ([key, offer]: [string, unknown]) => KEY.test(key) && !UNSAFE.test(key) && isPatchOffer(offer)
  return entries.length <= 8 && entries.every(good) ? (value as ReleasePatches) : null
}
