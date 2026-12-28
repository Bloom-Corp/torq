// The TQP1 encoder and decoder, and the banner that keeps patches small (docs/designs/patch-updates.md).
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { inflateRawSync } from 'node:zlib'
import { bannerLine } from '../src/bundle/build'
import { applyPatch, PatchFormatError } from '../src/patch/apply'
import { checkedPatch, encodePatch, suffixArray } from '../src/patch/diff'
import { diffInChild, PATCH_WAIT, worthKeeping } from '../src/patch/make'

const VECTORS = join(import.meta.dir, '../../torq-native-core/tests/vectors')

interface Vectors {
  bases: Record<string, { base64: string; repeat?: number }>
  cases: { name: string; base: string; size: number; sha256: string; patch: string; expect: string }[]
}
const vectors = (await Bun.file(join(VECTORS, 'patches.json')).json()) as Vectors

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const baseOf = (name: string) => {
  const { base64, repeat = 1 } = vectors.bases[name] as Vectors['bases'][string]
  return new Uint8Array(Buffer.concat(Array.from({ length: repeat }, () => Buffer.from(base64, 'base64'))))
}

/** What the decoder does with a patch, in the words of the vectors. */
async function verdict(base: Uint8Array, patch: Uint8Array, size: number, sha256: string): Promise<string> {
  try {
    return sha(await applyPatch(base, patch, size)) === sha256 ? 'patch' : 'patch:hash'
  } catch (error) {
    if (error instanceof PatchFormatError) return 'patch:format'
    throw error
  }
}

/** Numbers in 0..n that are the same on every run. */
function random(seed: number) {
  let x = seed
  return (n: number) => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) % n
  }
}

describe('the vectors', () => {
  test.each(vectors.cases.map((c) => [c.name, c] as const))('%s', async (_name, item) => {
    const patch = new Uint8Array(Buffer.from(item.patch, 'base64'))
    expect(await verdict(baseOf(item.base), patch, item.size, item.sha256)).toBe(item.expect)
  })

  test('the first is the worked example of the design', () => {
    const [first] = vectors.cases
    expect(Buffer.from(first?.patch ?? '', 'base64').toString('hex')).toBe(
      '5451503117000000e3606060e006622606106064' + '80021d85b7ffffffe7804b4040660900',
    )
  })

  test('the committed file is what the generator makes', async () => {
    const child = Bun.spawn([process.execPath, join(VECTORS, 'generate-patches.ts'), '--check'], { stderr: 'pipe' })
    expect([await child.exited, await new Response(child.stderr).text()]).toEqual([0, ''])
  })

  test('the worked example cut at any byte is refused', async () => {
    const [example] = vectors.cases
    if (!example) throw new Error('no vectors')
    const patch = new Uint8Array(Buffer.from(example.patch, 'base64'))
    for (let length = 0; length < patch.length - 2; length++) {
      const cut = await verdict(baseOf(example.base), patch.subarray(0, length), example.size, example.sha256)
      expect([length, cut]).toEqual([length, 'patch:format'])
    }
  })
})

describe('the encoder', () => {
  test('sorts suffixes as a plain sort does, also of repetitive bytes', () => {
    const below = random(11)
    for (const alphabet of [1, 2, 3, 256]) {
      for (let run = 0; run < 40; run++) {
        const data = Buffer.from(Array.from({ length: below(200) }, () => below(alphabet)))
        const starts = Array.from({ length: data.length + 1 }, (_, i) => i)
        starts.sort((a, b) => Buffer.compare(data.subarray(a), data.subarray(b)))
        expect([...suffixArray(data)]).toEqual(starts)
      }
    }
  })

  test('its patches give the target back, for random edits of random and repetitive bytes', async () => {
    const below = random(5)
    for (let run = 0; run < 150; run++) {
      const alphabet = [2, 4, 256][run % 3] as number
      const block = (length: number) => Array.from({ length }, () => below(alphabet))
      const base = block(below(3000))
      const target = [...base]
      for (let edit = 0; edit < below(8); edit++) {
        const at = below(target.length + 1)
        const kind = below(4)
        if (kind === 0) target.splice(at, 0, ...block(below(200)))
        if (kind === 1) target.splice(at, below(200))
        if (kind === 2) for (let i = at; i < at + 100 && i < target.length; i += 7) target[i] = below(256)
        if (kind === 3) target.push(...target.splice(at, below(500)))
      }
      const [from, to] = [new Uint8Array(base), new Uint8Array(target)]
      const patch = encodePatch(from, to)
      expect([run, sha(await applyPatch(from, patch, to.length))]).toEqual([run, sha(to)])
    }
  })

  test('a step that adds nothing has no seek, and every step writes something', () => {
    const below = random(9)
    const base = new Uint8Array(Array.from({ length: 2000 }, () => below(256)))
    const target = new Uint8Array([...base.subarray(500, 900), 1, 2, 3, ...base.subarray(0, 400)])
    const stream = inflateRawSync(encodePatch(base, target).subarray(8))
    const words = new DataView(stream.buffer, stream.byteOffset, stream.byteLength)
    for (let at = 0; at < stream.length;) {
      const [seek, add, copy] = [words.getInt32(at, true), words.getUint32(at + 4, true), words.getUint32(at + 8, true)]
      expect(add + copy).toBeGreaterThan(0)
      if (add === 0) expect(seek).toBe(0)
      at += 12 + add + copy
    }
  })

  test('randomly damaged patches never give other bytes', async () => {
    const below = random(1)
    const base = new Uint8Array(Array.from({ length: 1500 }, () => below(256)))
    const target = new Uint8Array([...base.subarray(0, 700), 9, 9, 9, ...base.subarray(800)])
    const good = encodePatch(base, target)
    const seen = new Set<string>()
    for (let run = 0; run < 3000; run++) {
      const patch = good.slice()
      for (let i = 0; i <= below(3); i++) patch[below(patch.length)] = below(256)
      // "patch" means the signed bytes, which some damage leaves intact. Anything else is refused or fails the hash.
      seen.add(await verdict(base, patch, target.length, sha(target)))
    }
    expect(seen.has('patch:format')).toBe(true)
    expect(seen.has('patch:hash')).toBe(true)
  })

  test('a diff that does not end is ended with its time, and leaves no child', async () => {
    const work = await mkdtemp(join(tmpdir(), 'torq-patch-test-'))
    // A named pipe nobody writes to: the child waits for its base for ever.
    const base = join(work, 'base')
    expect(Bun.spawnSync(['mkfifo', base]).exitCode).toBe(0)
    await writeFile(join(work, 'target'), 'x')
    const files = { base, target: join(work, 'target'), out: join(work, 'out') }
    const started = performance.now()
    await expect(diffInChild(files, work, AbortSignal.timeout(300))).rejects.toThrow()
    expect(performance.now() - started).toBeLessThan(5000)
    expect(Bun.spawnSync(['pgrep', '-f', work]).exitCode).toBe(1)
  })

  test('the child gives a patch and what it cost, and fails on a base it cannot read', async () => {
    const work = await mkdtemp(join(tmpdir(), 'torq-patch-test-'))
    const files = { base: join(work, 'base'), target: join(work, 'target'), out: join(work, 'out') }
    await writeFile(files.base, 'release v12 is live'.repeat(50))
    await writeFile(files.target, 'v13 is live, release it'.repeat(50))
    const cost = await diffInChild(files, work, AbortSignal.timeout(30_000))
    expect(cost.maxRssKb).toBeGreaterThan(1000)
    const patch = await Bun.file(files.out).bytes()
    const target = await applyPatch(await Bun.file(files.base).bytes(), patch, 23 * 50)
    expect(new TextDecoder().decode(target)).toBe('v13 is live, release it'.repeat(50))
    const missing = { ...files, base: join(work, 'no-such-file') }
    await expect(diffInChild(missing, work, AbortSignal.timeout(30_000))).rejects.toThrow('the diff failed')
  })

  test('no patch comes out that does not give the target', async () => {
    const [base, target] = [new TextEncoder().encode('one two three'), new TextEncoder().encode('three two one')]
    expect(await applyPatch(base, await checkedPatch(base, target), target.length)).toEqual(target)
    // An encoder with a bug: its patch is well formed and gives other bytes.
    const broken = () => encodePatch(base, new TextEncoder().encode('three two ONE'))
    await expect(checkedPatch(base, target, broken)).rejects.toThrow('the patch does not give the target')
  })

  test('the child checks its patch before it writes one', async () => {
    const work = await mkdtemp(join(tmpdir(), 'torq-patch-test-'))
    const files = { base: join(work, 'base'), target: join(work, 'target'), out: join(work, 'out') }
    await writeFile(files.base, 'one two three')
    await writeFile(files.target, 'three two one')
    // The real child.ts, with a decoder that gives other bytes, as it would for a patch that is wrong.
    const script = join(work, 'script.ts')
    await writeFile(
      script,
      `Bun.plugin({
        name: 'other-bytes',
        setup(build) {
          build.onLoad({ filter: /patch\\/apply\\.ts$/ }, () => ({
            contents: 'export const applyPatch = async (_base, _patch, size) => new Uint8Array(size)',
            loader: 'ts',
          }))
        },
      })
      await import(${JSON.stringify(join(import.meta.dir, '../src/patch/child.ts'))})`,
    )
    const run = diffInChild(files, work, AbortSignal.timeout(30_000), script)
    await expect(run).rejects.toThrow('the patch does not give the target')
    expect(await Bun.file(files.out).exists()).toBe(false)
  })

  test('a patch is kept at half of the gzip size or less, when it saves 32 KB or more', () => {
    expect([worthKeeping(50_000, 100_000), worthKeeping(50_001, 100_000)]).toEqual([true, false])
    expect([worthKeeping(60_000 - 32_768, 60_000), worthKeeping(60_001 - 32_768, 60_000)]).toEqual([true, false])
  })
})

// The child process of a diff, with a script in place of child.ts that shows what a child is given.
describe('the diff child', () => {
  /** A folder with a script, and the arguments of `diffInChild` for it. */
  async function scripted(code: string) {
    const work = await mkdtemp(join(tmpdir(), 'torq-patch-test-'))
    const script = join(work, 'script.ts')
    await writeFile(script, code)
    const files = { base: join(work, 'base'), target: join(work, 'target'), out: join(work, 'out') }
    return {
      work,
      script,
      files,
      run: (signal = AbortSignal.timeout(30_000)) => diffInChild(files, work, signal, script),
    }
  }
  const answer = `process.stdout.write('{"diffMs":1,"maxRssKb":1}')`
  /** Kills itself the first `times` times it runs. */
  const dies = (times: number) => `
    import { appendFileSync, readFileSync } from 'node:fs'
    appendFileSync('runs', 'x')
    if (readFileSync('runs', 'utf8').length <= ${times}) process.kill(process.pid, 'SIGKILL')
    ${answer}`

  test("gets none of Torq's secrets, and runs in the work folder", async () => {
    const secrets = ['TORQ_ADMIN_TOKEN', 'TORQ_PRIVATE_KEY']
    const before = secrets.map((name) => process.env[name])
    for (const name of secrets) process.env[name] = 'a-secret'
    try {
      const child = await scripted(`
        await Bun.write('seen', JSON.stringify({ names: Object.keys(process.env), cwd: process.cwd() }))
        ${answer}`)
      await child.run()
      const seen = (await Bun.file(join(child.work, 'seen')).json()) as { names: string[]; cwd: string }
      expect(seen.names.filter((name) => name.startsWith('TORQ_'))).toEqual([])
      expect(seen.names).toContain('PATH')
      expect(seen.cwd).toBe(realpathSync(child.work))
    } finally {
      secrets.forEach((name, i) => {
        if (before[i] === undefined) delete process.env[name]
        else process.env[name] = before[i]
      })
    }
  })

  test('that a signal killed is started once more, and only once', async () => {
    const once = await scripted(dies(1))
    expect(await once.run()).toEqual({ diffMs: 1, maxRssKb: 1 })
    const twice = await scripted(dies(2))
    await expect(twice.run()).rejects.toThrow('the diff failed (exit 137)')
    expect(await Bun.file(join(twice.work, 'runs')).text()).toBe('xx')
  })

  test('is killed also when it ignores a polite signal, at the end of its own time', async () => {
    const child = await scripted(`process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`)
    const usual = PATCH_WAIT.diffMs
    PATCH_WAIT.diffMs = 500
    try {
      await expect(child.run()).rejects.toThrow('the diff took over 0.5 s')
    } finally {
      PATCH_WAIT.diffMs = usual
    }
    expect(Bun.spawnSync(['pgrep', '-f', child.work]).exitCode).toBe(1)
  })
})

describe('the banner', () => {
  const id = '0193a5c0-1234-7abc-8def-000000000001'

  test('is one line, in the form of the design', () => {
    expect(bannerLine(id)).toBe(`globalThis.__torqUpdateId="\\u0001${id}\\u0002".slice(1,-1);\n`)
    expect(bannerLine(id).split('\n')).toHaveLength(2)
  })

  test('gives the app the release id and nothing around it', () => {
    // A context's `globalThis` is the object it is made from.
    const scope: { __torqUpdateId?: string } = {}
    runInNewContext(bannerLine(id), scope)
    expect(scope.__torqUpdateId).toBe(id)
  })
})
