import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createR2 } from '../../torq-server/src/adapters/r2-disk'
import {
  diskKeyProblem,
  listStaged,
  realObjectStore,
  stageObjects,
  type ObjectStore,
} from '../src/commands/move-objects'

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const bytes = (text: string) => new TextEncoder().encode(text)
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])

/** A bucket in memory; `types` are what R2's stat would report. */
function bucket(
  objects: Record<string, Uint8Array>,
  types: Record<string, string> = {},
): ObjectStore & { gets: string[] } {
  const gets: string[] = []
  return {
    gets,
    list: async (prefix) => Object.keys(objects).filter((key) => key.startsWith(prefix)),
    get: async (key) => {
      gets.push(key)
      const found = objects[key]
      return found ? { bytes: found, contentType: types[key] ?? null } : null
    },
  }
}

/** Every file under a folder with its bytes, by relative path. */
async function tree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const name of await readdir(root, { recursive: true })) {
    try {
      out[name] = await readFile(join(root, name), 'utf8')
    } catch {
      // A folder.
    }
  }
  return out
}

const bundle = bytes('bundle bytes')
const map = bytes('gzip bytes')
const keys = {
  [sha(bundle)]: bundle,
  [`maps/rel-1/${sha(map)}`]: map,
  'feedback/7f3a9c4e-1111-4222-8333-444455556666': PNG,
}

test('staging writes the same folder as the disk adapter does for the same keys', async () => {
  const staged = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const result = await stageObjects(bucket(keys, { 'feedback/7f3a9c4e-1111-4222-8333-444455556666': '' }), staged)
  expect(result).toEqual({ downloaded: 3, present: 0, skipped: [], removed: 0 })

  const adapted = await mkdtemp(join(tmpdir(), 'torq-adapter-'))
  const r2 = createR2(adapted)
  await r2.put(sha(bundle), bundle)
  await r2.put(`maps/rel-1/${sha(map)}`, map, { httpMetadata: { contentType: 'application/gzip' } })
  await r2.put('feedback/7f3a9c4e-1111-4222-8333-444455556666', PNG, { httpMetadata: { contentType: 'image/png' } })
  expect(await tree(staged)).toEqual(await tree(adapted))
  expect(Object.keys(await tree(staged))).toContain(`maps/rel-1/${sha(map)}.meta.json`)
})

test('a second run downloads nothing that is already staged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  await stageObjects(bucket(keys), dir)
  const again = bucket(keys)
  expect(await stageObjects(again, dir)).toEqual({ downloaded: 0, present: 3, skipped: [], removed: 0 })
  expect(again.gets).toEqual([])
})

test('a bundle or map whose bytes do not match its name stops the command', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  await expect(stageObjects(bucket({ [sha(bundle)]: bytes('tampered') }), dir)).rejects.toThrow(
    /does not match its SHA-256/,
  )
  await expect(stageObjects(bucket({ [`maps/r/${sha(map)}`]: bytes('tampered') }), dir)).rejects.toThrow(
    /does not match its SHA-256/,
  )
  expect(await readdir(dir)).toEqual([])
})

test("a feedback key takes R2's type, then the bytes, and is skipped when neither knows it", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const result = await stageObjects(
    bucket(
      { 'feedback/a': bytes('not an image'), 'feedback/b': PNG, 'feedback/c': bytes('also not') },
      { 'feedback/c': 'image/webp' },
    ),
    dir,
  )
  expect(result.skipped.map((s) => s.key)).toEqual(['feedback/a'])
  expect(JSON.parse(await readFile(join(dir, 'feedback/b.meta.json'), 'utf8'))).toEqual({ contentType: 'image/png' })
  expect(JSON.parse(await readFile(join(dir, 'feedback/c.meta.json'), 'utf8'))).toEqual({ contentType: 'image/webp' })
})

test('keys the disk adapter would refuse are left out with the reason', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const result = await stageObjects(
    bucket({ '.hidden': bytes('x'), 'a\\b': bytes('x'), 'x.meta.json': bytes('x') }),
    dir,
  )
  expect(result.downloaded).toBe(0)
  expect(result.skipped.map((s) => s.key).sort()).toEqual(['.hidden', 'a\\b', 'x.meta.json'])
  expect(diskKeyProblem('a//b')).not.toBeNull()
  expect(diskKeyProblem('x'.repeat(1025))).not.toBeNull()
  expect(diskKeyProblem('maps/1/abc')).toBeNull()
})

test('an object deleted from R2 since the last run is removed from the folder with its sidecar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  await stageObjects(bucket(keys), dir)
  const files = await listStaged(dir)
  expect(files).toContain(`maps/rel-1/${sha(map)}.meta.json`)
  const { [`maps/rel-1/${sha(map)}`]: _gone, ...left } = keys
  const result = await stageObjects(bucket(left), dir)
  expect(result.removed).toBe(1)
  expect(await listStaged(dir)).toEqual([...files].filter((name) => !name.startsWith(`maps/rel-1/${sha(map)}`)))
  expect(result.present).toBe(2)
})

/** A bucket whose reads wait until the test lets them finish. */
function held(objects: Record<string, Uint8Array>) {
  const started: string[] = []
  const waiting = new Map<string, (error?: Error) => void>()
  const store: ObjectStore = {
    list: async () => Object.keys(objects),
    get: (key) => {
      started.push(key)
      return new Promise((done, fail) => {
        waiting.set(key, (error) => {
          waiting.delete(key)
          if (error) fail(error)
          else done({ bytes: objects[key] as Uint8Array, contentType: null })
        })
      })
    },
  }
  return { store, started, waiting }
}

/** Waits for `ready`, then a little longer, so a read that should not start has had the time to. */
async function settle(ready: () => boolean): Promise<void> {
  while (!ready()) await Bun.sleep(1)
  await Bun.sleep(20)
}

/** `count` bundles, each stored under its own SHA-256. */
const bundles = (count: number): Record<string, Uint8Array> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [sha(bytes(`bundle ${i}`)), bytes(`bundle ${i}`)]))

test('eight objects are read at a time, and every one is staged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const { store, started, waiting } = held(bundles(20))
  const staging = stageObjects(store, dir)
  await settle(() => waiting.size >= 8)
  expect(waiting.size).toBe(8)
  while (started.length < 20 || waiting.size > 0) {
    for (const finish of [...waiting.values()]) finish()
    await Bun.sleep(1)
  }
  expect(await staging).toEqual({ downloaded: 20, present: 0, skipped: [], removed: 0 })
  expect(await listStaged(dir)).toEqual(Object.keys(bundles(20)).sort())
})

test('after the first error no new key starts, the running ones finish, and a rerun copies the rest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const objects = bundles(20)
  const { store, started, waiting } = held(objects)
  let ended = false
  const staging = stageObjects(store, dir).then(
    () => null,
    (error: Error) => {
      ended = true
      return error.message
    },
  )
  await settle(() => waiting.size >= 8)
  const [first, ...others] = [...waiting.keys()]
  waiting.get(first as string)?.(new Error('the line dropped'))
  await settle(() => waiting.size === 7)
  expect(started.length).toBe(8)
  expect(ended).toBe(false)
  for (const key of others) waiting.get(key)?.()
  expect(await staging).toBe('the line dropped')
  expect(started.length).toBe(8)
  // Seven whole files and no temporary one.
  expect(Object.keys(await tree(dir)).sort()).toEqual([...others].sort())

  const again = bucket(objects)
  expect(await stageObjects(again, dir)).toEqual({ downloaded: 13, present: 7, skipped: [], removed: 0 })
  expect(again.gets.sort()).toEqual(
    Object.keys(objects)
      .filter((key) => !others.includes(key))
      .sort(),
  )
})

test('a corrupt object among many is never written, and the message names it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const objects = bundles(20)
  const bad = Object.keys(objects).sort()[10] as string
  await expect(stageObjects(bucket({ ...objects, [bad]: bytes('tampered') }), dir)).rejects.toThrow(
    `R2 object ${bad} does not match its SHA-256. Nothing was copied for it; check the bucket`,
  )
  const left = await readdir(dir)
  expect(left).not.toContain(bad)
  expect(left.filter((name) => name.startsWith('.tmp-'))).toEqual([])
})

test('the skipped list is in key order, whichever read finishes first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const { store, waiting } = held({
    'feedback/a': bytes('x'),
    'feedback/b': bytes('x'),
    'feedback/c': bytes('x'),
    // Skipped without a read, so it is noted before the feedback keys that sort ahead of it.
    'z\\z': bytes('x'),
  })
  const staging = stageObjects(store, dir)
  await settle(() => waiting.size === 3)
  for (const key of ['feedback/c', 'feedback/b', 'feedback/a']) {
    waiting.get(key)?.()
    await Bun.sleep(10)
  }
  expect((await staging).skipped.map((s) => s.key)).toEqual(['feedback/a', 'feedback/b', 'feedback/c', 'z\\z'])
})

test('progress is reported every 100 objects, and a listed object that is gone stops the run', async () => {
  const lines: string[] = []
  await stageObjects(bucket(bundles(205)), await mkdtemp(join(tmpdir(), 'torq-stage-')), (line) => lines.push(line))
  expect(lines).toEqual(['  100 objects copied', '  200 objects copied'])

  const gone: ObjectStore = { list: async () => ['feedback/a'], get: async () => null }
  await expect(stageObjects(gone, await mkdtemp(join(tmpdir(), 'torq-stage-')))).rejects.toThrow(
    'R2 object feedback/a was listed but could not be read',
  )
})

test('a write that fails leaves no temporary file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  // A folder that is not empty where the file goes, so the rename fails.
  await mkdir(join(dir, sha(bundle)))
  await writeFile(join(dir, sha(bundle), 'x'), 'x')
  await expect(stageObjects(bucket({ [sha(bundle)]: bundle }), dir)).rejects.toThrow()
  expect(await readdir(dir)).toEqual([sha(bundle)])
})

test('a file is written beside its name and renamed over it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const elsewhere = join(await mkdtemp(join(tmpdir(), 'torq-elsewhere-')), 'target')
  // A link to nothing where the file goes: a write straight to the name follows it, a rename replaces it.
  await symlink(elsewhere, join(dir, sha(bundle)))
  await stageObjects(bucket({ [sha(bundle)]: bundle }), dir)
  expect((await lstat(join(dir, sha(bundle)))).isFile()).toBe(true)
  expect(await readdir(dirname(elsewhere))).toEqual([])
  expect(await readdir(dir)).toEqual([sha(bundle)])
})

test('the bucket is asked for a type only for keys that do not say their own', async () => {
  const calls: string[] = []
  const Real = Bun.S3Client
  const fake = class {
    file(key: string) {
      return {
        stat: async () => {
          calls.push(`HEAD ${key}`)
          return { type: 'image/webp' }
        },
        arrayBuffer: async () => {
          calls.push(`GET ${key}`)
          if (key.endsWith('0')) throw Object.assign(new Error('The specified key does not exist.'), { name: '404' })
          if (key.endsWith('1')) throw new Error('Connection closed')
          return bytes('x').buffer
        },
      }
    }
  }
  Bun.S3Client = fake as unknown as typeof Bun.S3Client
  try {
    const store = realObjectStore({ accountId: 'a', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's' })
    const bundleKey = 'a'.repeat(64)
    const mapKey = `maps/rel-1/${'b'.repeat(64)}`
    expect((await store.get(bundleKey))?.contentType).toBeNull()
    expect((await store.get(mapKey))?.contentType).toBeNull()
    expect((await store.get(`gzip/${bundleKey}`))?.contentType).toBeNull()
    expect((await store.get('feedback/a'))?.contentType).toBe('image/webp')
    expect((await store.get('other/a'))?.contentType).toBe('image/webp')
    expect(calls).toEqual([
      `GET ${bundleKey}`,
      `GET ${mapKey}`,
      `GET gzip/${bundleKey}`,
      'HEAD feedback/a',
      'GET feedback/a',
      'HEAD other/a',
      'GET other/a',
    ])
    expect(await store.get(`${'c'.repeat(63)}0`)).toBeNull()
    await expect(store.get(`${'c'.repeat(63)}1`)).rejects.toThrow(
      `reading R2 object ${'c'.repeat(63)}1 failed: Connection closed`,
    )
  } finally {
    Bun.S3Client = Real
  }
})

test("a bundle's gzip copy is staged only when it inflates to the bundle", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const plain = bytes('bundle bytes '.repeat(100))
  const other = bytes('other bytes '.repeat(100))
  const good = Bun.gzipSync(plain)
  // Bun reads through an empty first member, which an iPhone would read alone.
  const joined = bytes('joined bytes '.repeat(100))
  const afterEmpty = Buffer.concat([Bun.gzipSync(new Uint8Array()), Bun.gzipSync(joined)])
  const result = await stageObjects(
    bucket({
      [sha(plain)]: plain,
      [`gzip/${sha(plain)}`]: good,
      [sha(other)]: other,
      [`gzip/${sha(other)}`]: good,
      [`gzip/${sha(map)}`]: good,
      [sha(joined)]: joined,
      [`gzip/${sha(joined)}`]: afterEmpty,
    }),
    dir,
  )
  expect(result.downloaded).toBe(4)
  expect(result.skipped.map(({ key }) => key).sort()).toEqual(
    [`gzip/${sha(joined)}`, `gzip/${sha(map)}`, `gzip/${sha(other)}`].sort(),
  )
  expect((await listStaged(dir)).sort()).toEqual([`gzip/${sha(plain)}`, sha(plain), sha(other), sha(joined)].sort())
  expect(new Uint8Array(await readFile(join(dir, 'gzip', sha(plain))))).toEqual(new Uint8Array(good))
})

test('pieces of a gzip copy that were never joined are left behind, without a word', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const plain = bytes('bundle bytes '.repeat(100))
  const piece = `gzip-pieces/${sha(plain)}/524288/0-0000abcd`
  const result = await stageObjects(bucket({ [sha(plain)]: plain, [piece]: bytes('a piece') }), dir)
  expect(result).toEqual({ downloaded: 1, present: 0, skipped: [], removed: 0 })
  expect(await listStaged(dir)).toEqual([sha(plain)])
})

test('no gzip copy is read before every bundle is staged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const plain = bytes('bundle bytes '.repeat(100))
  const copy = `gzip/${sha(plain)}`
  const { store, started, waiting } = held({ [sha(plain)]: plain, [copy]: Bun.gzipSync(plain), 'other/a': bytes('x') })
  const staging = stageObjects(store, dir)
  await settle(() => waiting.size === 2)
  waiting.get('other/a')?.()
  await settle(() => waiting.size === 1)
  expect(started).not.toContain(copy)
  waiting.get(sha(plain))?.()
  await settle(() => waiting.has(copy))
  waiting.get(copy)?.()
  expect(await staging).toEqual({ downloaded: 3, present: 0, skipped: [], removed: 0 })
})

test("a release's patch is a root key like a bundle, and is staged and checked like one", async () => {
  const patch = bytes('TQP1 patch bytes')
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const objects = { [sha(bundle)]: bundle, [sha(patch)]: patch }
  expect(await stageObjects(bucket(objects), dir)).toEqual({ downloaded: 2, present: 0, skipped: [], removed: 0 })
  expect((await tree(dir))[sha(patch)]).toBe('TQP1 patch bytes')
})
