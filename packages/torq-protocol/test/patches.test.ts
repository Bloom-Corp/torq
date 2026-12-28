import { describe, expect, it } from 'bun:test'
import { PATCH_REASONS, isPatchOffer, parseReleasePatches, patchKey } from '../src/patches'

const ID = '0197d4a2-0000-7000-8000-000000000001'
const offer = { base: 'b'.repeat(64), sha256: 'a'.repeat(64), size: 18_808 }
const parse = (value: unknown) => parseReleasePatches(JSON.stringify(value))

describe('parseReleasePatches', () => {
  it('takes release ids and store builds, up to eight entries', () => {
    const two = { [ID]: offer, 'build:2.1/45': offer }
    expect(parse(two)).toEqual(two)
    expect(parse({})).toEqual({})
    const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`build:1.0/${i}`, offer]))
    expect(parse(eight)).toEqual(eight)
    expect(parse({ ...eight, [ID]: offer })).toBeNull()
  })

  it('refuses text that is not an object', () => {
    for (const text of ['', 'x', '{', 'null', '1', '"a"', 'true', '[]', `[${JSON.stringify(offer)}]`]) {
      expect(parseReleasePatches(text), text).toBeNull()
    }
  })

  it('refuses a key that could not be a device, or could leave the JSON path', () => {
    const keys = ['', 'v12', ID.toUpperCase(), `${ID}x`, 'build:', `build:${'9'.repeat(65)}`, '__proto__']
    for (const key of [...keys, 'build:1"0', 'build:1\\0', 'build:1\n0', 'build:1\u00000']) {
      expect(parseReleasePatches(`{${JSON.stringify(key)}:${JSON.stringify(offer)}}`), JSON.stringify(key)).toBeNull()
    }
    expect(parse({ [`build:${'9'.repeat(64)}`]: offer })).not.toBeNull()
    expect(parse({ 'build:1.0[0].*$#': offer })).not.toBeNull()
  })

  it('refuses an entry with a wrong, missing or extra field', () => {
    const bad = [
      null,
      5,
      'x',
      [offer],
      {},
      { base: offer.base, sha256: offer.sha256 },
      { ...offer, url: 'https://elsewhere.example' },
      { ...offer, base: offer.base.toUpperCase() },
      { ...offer, sha256: 'a'.repeat(63) },
      { ...offer, size: 8 },
      { ...offer, size: 8 * 1024 * 1024 + 1 },
      { ...offer, size: 9.5 },
      { ...offer, size: '9' },
    ]
    for (const entry of bad) expect(parse({ [ID]: entry }), JSON.stringify(entry)).toBeNull()
    expect(isPatchOffer({ ...offer, size: 9 })).toBe(true)
    expect(isPatchOffer({ ...offer, size: 8 * 1024 * 1024 })).toBe(true)
  })

  it('reads a repeated key as its last value, which is what the server then writes', () => {
    const last = { ...offer, size: 10 }
    expect(parseReleasePatches(`{"${ID}":${JSON.stringify(offer)},"${ID}":${JSON.stringify(last)}}`)).toEqual({
      [ID]: last,
    })
  })
})

describe('patchKey', () => {
  it('is the release the device holds, else its store build', () => {
    expect(patchKey(ID, '2.1/45')).toBe(ID)
    expect(patchKey(null, '2.1/45')).toBe('build:2.1/45')
    for (const version of ['1"', '1\\', '1\u0000', '1\t']) expect(patchKey(null, version)).toBeNull()
  })
})

it('names a success and ten ways to fall back', () => {
  expect(PATCH_REASONS).toHaveLength(11)
  expect(PATCH_REASONS.filter((r) => r.startsWith('patch:'))).toHaveLength(10)
})
