// The patch step of `torq publish` (docs/designs/patch-updates.md, sections 3 and 4) against a server held in memory:
// which releases it patches from, what it stores, and that no failure and no silent server ever fails or holds a publish.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  generateKeyPair,
  parseManifest,
  signManifest,
  type InsightsRow,
  type Release,
  type ReleasePatches,
} from 'torq-protocol'
import type { BuildDeps } from '../src/bundle/build'
import { publishOptions, runPublish } from '../src/commands/publish'
import { parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { applyPatch } from '../src/patch/apply'
import { chooseBases, devicesByRelease, PATCH_WAIT } from '../src/patch/make'
import { UPLOAD_WAIT } from '../src/upload-retry'
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from './helpers'

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** What makes a route fail: never answer, answer half and stop, a status, or bytes that are not the object's. */
type Fault = 'hang' | 'stall' | 'cut' | 'corrupt' | 'longer' | 500 | 403 | 404
type Step = 'health' | 'switch' | 'releases' | 'insights' | 'bundle' | 'upload'

let server: ReturnType<typeof Bun.serve>
let root: string
let privatePem: string
let faults: Partial<Record<Step, Fault>> = {}
let schema = 27
let off = { ios: false, android: false }
let active: InsightsRow[] = []
const releases: (Release & { patches?: ReleasePatches })[] = []
const objects = new Map<string, Uint8Array>()
/** Every request, in order, as a short word. */
let requests: string[] = []
let bundleBytes = 200_000
let bodySeed = 7

/** Bytes gzip cannot shrink, the same for every release with one `bodySeed`, as an app's code mostly is. */
const body = (length: number) => {
  let x = bodySeed
  return Uint8Array.from({ length }, () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return x & 255
  })
}

const deps: BuildDeps = {
  resolve: async () => ({ cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.3.0' }),
  split: async () => ({ app: sampleAppCode(), fonts: [] }),
  // The "bytecode" is the banner, which differs for every release, and a large body that does not.
  compile: async (_nitro, code) => ({
    bytecode: new Uint8Array([...new TextEncoder().encode(code.split('\n')[0]), ...body(bundleBytes)]),
  }),
}

async function answer(fault: Fault | undefined, ok: () => Response | Promise<Response>): Promise<Response> {
  if (fault === 'hang') return new Promise<Response>(() => {})
  if (typeof fault === 'number') return Response.json({ error: 'broken', message: 'broken' }, { status: fault })
  const response = await ok()
  if (fault === undefined) return response
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (fault === 'corrupt') return new Response(bytes.map((b, i) => (i === 100 ? b ^ 1 : b)))
  if (fault === 'longer') return new Response(new Uint8Array([...bytes, 0]))
  // Half of the answer, then silence ('stall') or a broken connection ('cut').
  const half = bytes.subarray(0, bytes.length >> 1)
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(half)
        if (fault === 'cut') {
          await Bun.sleep(20)
          controller.error(new Error('cut'))
        }
      },
    }),
    { headers: { 'content-type': 'application/json' } },
  )
}

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  if (path === '/v1/health') {
    requests.push('health')
    return answer(faults.health, () => Response.json({ ok: true, version: 'x', schema }))
  }
  if (path === '/v1/dash/patches' && request.method === 'PUT') {
    const change = (await request.json()) as { platform?: 'ios' | 'android'; on: boolean }
    requests.push(`set ${change.platform ?? 'both'} ${change.on ? 'on' : 'off'}`)
    for (const platform of change.platform ? [change.platform] : (['ios', 'android'] as const)) {
      off[platform] = !change.on
    }
    return Response.json({ appId: 'myapp', ios: !off.ios, android: !off.android, cleared: change.on ? 0 : 3 })
  }
  if (path === '/v1/dash/patches') {
    requests.push('switch')
    return answer(faults.switch, () => Response.json({ appId: 'myapp', ios: !off.ios, android: !off.android }))
  }
  if (path === '/v1/admin/binaries') {
    return Response.json({ binaries: [{ frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-01' }] })
  }
  if (path === '/v1/dash/binaries') {
    const framework = { frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-01', registeredAt: null, source: 'reported' }
    return Response.json({ frameworks: [{ ...framework, signedAnswers: false, versions: [] }] })
  }
  if (path === '/v1/admin/releases' && request.method === 'GET') {
    const mine = releases.filter((r) => r.platform === url.searchParams.get('platform'))
    // The same route answers the failed-bytes check, which publish makes before this step.
    if (url.searchParams.has('bundleSha256')) return Response.json({ releases: [] })
    requests.push('releases')
    return answer(faults.releases, () => Response.json({ releases: [...mine].sort((a, b) => b.seq - a.seq) }))
  }
  if (path === '/v1/admin/insights') {
    requests.push('insights')
    return answer(faults.insights, () => Response.json({ rows: active }))
  }
  if (path.startsWith('/v1/bundles/')) {
    requests.push('bundle')
    const bytes = objects.get(path.slice('/v1/bundles/'.length))
    return answer(faults.bundle, () => (bytes ? new Response(bytes) : new Response(null, { status: 404 })))
  }
  if (path.startsWith('/v1/dash/assets/') && request.method === 'PUT') {
    requests.push('upload')
    // A hung upload is a server that never reads the body.
    if (faults.upload === 'hang') return new Promise<Response>(() => {})
    const bytes = new Uint8Array(await request.arrayBuffer())
    const sha256 = path.slice('/v1/dash/assets/'.length)
    return answer(faults.upload, () => {
      if (sha(bytes) !== sha256) return Response.json({ error: 'hash_mismatch', message: 'no' }, { status: 400 })
      objects.set(sha256, bytes)
      return Response.json({ sha256, size: bytes.length, stored: true })
    })
  }
  if (path === '/v1/admin/releases' && request.method === 'POST') {
    const form = await request.formData()
    const text = form.get('manifest') as string
    const manifest = parseManifest(text)
    requests.push(`release ${manifest.platform}`)
    const bundle = new Uint8Array(await (form.get('bundle') as unknown as Blob).arrayBuffer())
    objects.set(manifest.bundle.sha256, bundle)
    const field = form.get('patches') as string | null
    const patches = field === null || off[manifest.platform] ? undefined : (JSON.parse(field) as ReleasePatches)
    const seq = releases.length + 1
    const release = {
      seq,
      id: manifest.id,
      label: seq,
      appId: manifest.appId,
      platform: manifest.platform,
      channel: manifest.channel,
      frameworkId: manifest.frameworkId,
      manifest: text,
      signature: form.get('signature') as string,
      bundleSha256: manifest.bundle.sha256,
      bundleSize: manifest.bundle.size,
      rolloutPercent: Number(form.get('rolloutPercent')),
      enabled: true,
      paused: false,
      message: null,
      createdAt: manifest.createdAt,
      updatedAt: null,
      patchCount: Object.keys(patches ?? {}).length,
      patches,
    }
    releases.push(release)
    return Response.json({ release })
  }
  return Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
}

const env = { TORQ_ADMIN_TOKEN: 'secret' }
const defaults = { ...PATCH_WAIT }
const delays = UPLOAD_WAIT.delaysMs

beforeAll(async () => {
  server = Bun.serve({ port: 0, idleTimeout: 0, fetch: route })
  root = await makeApp({ name: 'MyApp', ios: { project: 'ios/Native.xcodeproj' } })
  const keys = await generateKeyPair()
  privatePem = keys.privatePem
  await Bun.write(`${root}/.torq/private-key.pem`, keys.privatePem)
  await Bun.write(`${root}/.torq/public-key.txt`, `${keys.keyId}:${keys.publicSpkiBase64}\n`)
  const address = `http://localhost:${server.port}`
  const config = { appId: 'myapp', channel: 'production', server: address, console: address, workerName: 'torq' }
  await Bun.write(`${root}/torq.json`, JSON.stringify(config))
  UPLOAD_WAIT.delaysMs = [0, 0]
})
afterAll(() => {
  UPLOAD_WAIT.delaysMs = delays
  Object.assign(PATCH_WAIT, defaults)
  void server.stop(true)
})
beforeEach(() => {
  faults = {}
  schema = 27
  off = { ios: false, android: false }
  active = []
  releases.length = 0
  objects.clear()
  bundleBytes = 200_000
  bodySeed = 7
  Object.assign(PATCH_WAIT, defaults)
})

/** Publishes, and returns its exit code and lines. `requests` then holds only this publish's. */
async function publish(...flags: string[]) {
  const { ctx, lines } = makeContext(root, env)
  requests = []
  const options = publishOptions(parseCommand(['publish', '--source-map', 'none', ...flags]) as never)
  const code = await runPublish(ctx, options, deps)
  return { code, lines, text: lines.join('\n') }
}

/** Says devices run every release so far, so that each may be a base. */
const allRun = () => {
  const day = new Date().toISOString().slice(0, 10)
  active = releases.map((r) => ({ releaseId: r.id, day, event: 'active', reason: '', count: r.seq }))
}

const newest = (platform: string) => releases.filter((r) => r.platform === platform).pop() as (typeof releases)[number]
const published = (text: string) => text.split('\n').filter((line) => line.startsWith('Published ')).length

describe('publish makes patches', () => {
  test('from the release before, stored before any release is created, and they give the new bundle', async () => {
    const first = await publish()
    expect(first.text).toContain('ios: Patches: none, there is no earlier release on this framework id')
    expect(requests).not.toContain('upload')
    const before = { ios: newest('ios'), android: newest('android') }
    active = [
      { releaseId: before.ios.id, day: new Date().toISOString().slice(0, 10), event: 'active', reason: '', count: 9 },
      {
        releaseId: 'embedded:myapp:ios:production',
        day: new Date().toISOString().slice(0, 10),
        event: 'active',
        reason: '',
        count: 50,
      },
    ]

    const second = await publish()
    expect(second.code).toBe(0)
    expect(second.text).toMatch(/ios: Patches: 1 stored, \d+ B \(full bundle 1\d\d KB with gzip\), for 100% of the dev/)
    for (const platform of ['ios', 'android'] as const) {
      const release = newest(platform)
      const offer = release.patches?.[before[platform].id]
      expect(offer?.base).toBe(before[platform].bundleSha256)
      const patch = objects.get(offer?.sha256 ?? '') as Uint8Array
      expect([patch.length, sha(patch)]).toEqual([offer?.size as number, offer?.sha256 as string])
      const base = objects.get(before[platform].bundleSha256) as Uint8Array
      expect(sha(await applyPatch(base, patch, release.bundleSize))).toBe(release.bundleSha256)
    }
    // Both patches are up before the first release exists, and each platform takes its turn.
    const order = requests.filter((r) => r === 'upload' || r.startsWith('release '))
    expect(order).toEqual(['upload', 'upload', 'release ios', 'release android'])
  })

  test('from at most five releases, a turn a platform', async () => {
    for (let i = 0; i < 7; i++) await publish('--no-patches')
    allRun()
    await publish()
    expect(Object.keys(newest('ios').patches ?? {})).toHaveLength(5)
    expect(requests.filter((r) => r === 'upload')).toHaveLength(10)
  })

  test('not with --no-patches, which asks nothing more of the server', async () => {
    await publish()
    const second = await publish('--no-patches')
    expect(second.text).toContain('Patches: none (--no-patches)')
    expect(requests.filter((r) => !r.startsWith('release '))).toEqual([])
    expect(newest('ios').patches).toBeUndefined()
  })

  test('not for a bundle too small to gain: no request and no line', async () => {
    bundleBytes = 30_000
    await publish()
    const second = await publish()
    expect(second.text).not.toContain('Patches')
    expect(requests.filter((r) => !r.startsWith('release '))).toEqual([])
  })

  test('not for a bundle over 16 MB, in one line', async () => {
    bundleBytes = 16 * 1024 * 1024
    const result = await publish('--platform', 'ios')
    expect(result.text).toContain('ios: Patches: none, the bundle is over 16.0 MB')
    expect(requests).toEqual(['release ios'])
  })

  test('not on a server from before them, in one line', async () => {
    await publish()
    schema = 26
    const second = await publish()
    expect(second.lines.filter((line) => line.includes('Patches'))).toEqual([
      'Patches: none, this server is older than patch updates; run `torq deploy` to upgrade it',
    ])
    expect(requests.filter((r) => !r.startsWith('release '))).toEqual(['health'])
  })

  test('not for a platform that has them off', async () => {
    await publish()
    off = { ios: true, android: false }
    const second = await publish()
    expect(second.text).toContain('ios: Patches: off on this server')
    expect(newest('ios').patches).toBeUndefined()
    expect(Object.keys(newest('android').patches ?? {})).toHaveLength(1)
  })

  test('says when the server kept fewer than it sent', async () => {
    await publish()
    const { ctx, lines } = makeContext(root, env)
    // Off is set after publish asked, while it was making them.
    ctx.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes('/v1/dash/assets/')) off = { ios: true, android: true }
      return fetch(url, init)
    }) as typeof fetch
    await runPublish(ctx, publishOptions(parseCommand(['publish', '--platform', 'ios']) as never), deps)
    expect(lines.join('\n')).toContain('note: the server kept 0 of 1 patches')
  })

  test('takes the newest releases when the device counts cannot be read', async () => {
    await publish()
    faults = { insights: 500 }
    const second = await publish()
    expect(second.text).toContain('device counts could not be read, so the newest releases were the bases')
    expect(Object.keys(newest('ios').patches ?? {})).toHaveLength(1)
  })

  test('works from a checkout without .torq/public-key.txt, as CI has', async () => {
    await publish()
    const file = Bun.file(`${root}/.torq/public-key.txt`)
    const text = await file.text()
    await file.delete()
    try {
      await publish()
    } finally {
      await Bun.write(`${root}/.torq/public-key.txt`, text)
    }
    expect(Object.keys(newest('ios').patches ?? {})).toHaveLength(1)
  })

  test("skips a base that is not signed with this project's keys, and uses the others", async () => {
    await publish('--platform', 'ios', '--no-patches')
    await publish('--platform', 'ios', '--no-patches')
    const [bad, good] = releases as [Release, Release]
    bad.signature = good.signature
    allRun()
    const third = await publish('--platform', 'ios')
    expect(third.text).toContain("note: no patch from v1 (its manifest is not signed with this project's keys)")
    expect(Object.keys(newest('ios').patches ?? {})).toEqual([good.id])
  })

  test('uses a base signed with an older key of .torq/public-key.txt', async () => {
    await publish('--platform', 'ios', '--no-patches')
    const [release] = releases as [Release]
    const older = await generateKeyPair()
    release.signature = await signManifest(release.manifest, older.privatePem)
    const file = `${root}/.torq/public-key.txt`
    const text = await Bun.file(file).text()
    await Bun.write(file, `${text}${older.keyId}:${older.publicSpkiBase64}\n`)
    try {
      await publish('--platform', 'ios')
    } finally {
      await Bun.write(file, text)
    }
    expect(Object.keys(newest('ios').patches ?? {})).toEqual([release.id])
  })

  // Signed with the right key, and still not a base for this release.
  test.each([
    ['another id', { id: '0193a5c0-1234-7abc-8def-000000000009' }, 'its manifest is for something else'],
    ['another app', { appId: 'other' }, 'its manifest is for something else'],
    ['another platform', { platform: 'android' }, 'its manifest is for something else'],
    ['another framework id', { frameworkId: 'f'.repeat(64) }, 'its manifest is for something else'],
    ['a bundle over 16 MB', { size: 16 * 1024 * 1024 + 1 }, 'its bundle is over 16.0 MB'],
  ])('skips a base whose manifest names %s', async (_, change, why) => {
    await publish('--platform', 'ios', '--no-patches')
    const [release] = releases as [Release]
    const manifest = JSON.parse(release.manifest) as { id: string; frameworkId: string; bundle: { size: number } }
    const { size, ...rest } = change as { size?: number }
    Object.assign(manifest, rest)
    if (size !== undefined) manifest.bundle.size = size
    release.manifest = JSON.stringify(manifest)
    release.signature = await signManifest(release.manifest, privatePem)
    const second = await publish('--platform', 'ios')
    expect(second.text).toContain(`note: no patch from v1 (${why})`)
    expect(requests).not.toContain('bundle')
  })

  test('stores none that is not worth keeping, and says why', async () => {
    await publish('--platform', 'ios')
    bodySeed = 8
    const second = await publish('--platform', 'ios')
    expect(second.text).toContain('ios: Patches: none stored, no patch was at most half of the full bundle (')
    expect(requests).not.toContain('upload')
    expect(newest('ios').patches).toBeUndefined()
  })

  test('tries an upload again after a server error', async () => {
    await publish('--platform', 'ios')
    faults = { upload: 500 }
    const { ctx } = makeContext(root, env)
    ctx.fetch = (async (url: string, init?: RequestInit) => {
      const response = await fetch(url, init)
      if (url.includes('/v1/dash/assets/')) faults = {}
      return response
    }) as typeof fetch
    requests = []
    await runPublish(ctx, publishOptions(parseCommand(['publish', '--platform', 'ios']) as never), deps)
    expect(requests.filter((r) => r === 'upload')).toHaveLength(2)
    expect(Object.keys(newest('ios').patches ?? {})).toHaveLength(1)
  })

  test('counts no device of another framework id in the share it prints', async () => {
    await publish('--platform', 'ios')
    const [mine] = releases as [Release]
    releases.push({ ...mine, seq: 2, id: 'elsewhere', frameworkId: 'f'.repeat(64) })
    allRun()
    const second = await publish('--platform', 'ios')
    expect(second.text).toContain('for 100% of the devices')
  })

  test('leaves nothing in the temporary folder', async () => {
    await publish('--platform', 'ios')
    const before = process.env.TMPDIR
    const temp = await mkdtemp(join(tmpdir(), 'torq-patches-temp-'))
    process.env.TMPDIR = temp
    try {
      await publish('--platform', 'ios')
    } finally {
      if (before === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = before
    }
    expect(Object.keys(newest('ios').patches ?? {})).toHaveLength(1)
    expect((await readdir(temp)).filter((name) => name.startsWith('torq-patch-'))).toEqual([])
  })
})

// Every step of the patch work against a server that fails it: the publish exits 0, both releases are created, after
// any upload, and the step's own time limits bound what it adds.
describe('a publish never fails or hangs because of patches', () => {
  const broken: [Step, Fault][] = [
    ['health', 'hang'],
    ['health', 'stall'],
    ['health', 500],
    ['switch', 'hang'],
    ['switch', 'stall'],
    ['switch', 404],
    ['releases', 'hang'],
    ['releases', 'stall'],
    ['releases', 500],
    ['insights', 'hang'],
    ['insights', 'stall'],
    ['bundle', 'hang'],
    ['bundle', 'stall'],
    ['bundle', 'cut'],
    ['bundle', 'corrupt'],
    ['bundle', 'longer'],
    ['bundle', 404],
    ['upload', 'hang'],
    ['upload', 'stall'],
    ['upload', 500],
    ['upload', 403],
  ]

  test.each(broken)('%s: %s', async (step, fault) => {
    await publish()
    Object.assign(PATCH_WAIT, { totalMs: 8000, requestMs: 300 })
    faults = { [step]: fault }
    const started = performance.now()
    const result = await publish()
    const elapsed = performance.now() - started
    expect(result.code).toBe(0)
    expect(published(result.text)).toBe(2)
    expect(requests.slice(-2)).toEqual(['release ios', 'release android'])
    // Counts are only for choosing and reporting, so their failure still leaves a patch.
    const stored = Object.keys(newest('ios').patches ?? {}).length
    expect(stored).toBe(step === 'insights' ? 1 : 0)
    expect(result.text).toContain('Patches')
    // Two platforms, and an upload tried three times each, at 300 ms a request.
    expect(elapsed).toBeLessThan(5000)
  })

  test('when the whole time runs out, with the patches it has', async () => {
    await publish()
    await publish('--no-patches')
    allRun()
    // Long enough for two diffs on a busy machine.
    Object.assign(PATCH_WAIT, { totalMs: 5000, requestMs: 20_000 })
    let bundles = 0
    const { ctx, lines } = makeContext(root, env)
    // The first two bases answer; the third never does.
    ctx.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes('/v1/bundles/') && ++bundles > 2) faults = { bundle: 'hang' }
      return fetch(url, init)
    }) as typeof fetch
    requests = []
    const started = performance.now()
    await runPublish(ctx, publishOptions(parseCommand(['publish', '--source-map', 'none']) as never), deps)
    expect(performance.now() - started).toBeLessThan(8000)
    expect(lines.join('\n')).toContain('Patches: stopped after 5 s; publishing goes on with the patches stored so far')
    expect(Object.keys(newest('ios').patches ?? {})).toHaveLength(1)
    expect(Object.keys(newest('android').patches ?? {})).toHaveLength(1)
  }, 20_000)

  test('when the time runs out between two tries of an upload', async () => {
    await publish()
    Object.assign(PATCH_WAIT, { totalMs: 3000, requestMs: 3000 })
    UPLOAD_WAIT.delaysMs = [30_000, 30_000]
    faults = { upload: 500 }
    const started = performance.now()
    try {
      expect((await publish()).code).toBe(0)
    } finally {
      UPLOAD_WAIT.delaysMs = [0, 0]
    }
    expect(performance.now() - started).toBeLessThan(15_000)
    expect(requests.slice(-2)).toEqual(['release ios', 'release android'])
  }, 60_000)

  test('`torq publish` through the command line returns 0 while a server holds a connection open', async () => {
    await publish()
    Object.assign(PATCH_WAIT, { totalMs: 1000, requestMs: 1000 })
    faults = { bundle: 'hang' }
    const { ctx } = makeContext(root, env)
    expect(await runCli(['publish', '--source-map', 'none'], ctx, { ...realCliDeps, build: deps })).toBe(0)
  })
})

describe('torq patches', () => {
  const patches = async (...args: string[]) => {
    const { ctx, lines } = makeContext(root, env)
    const errors: string[] = []
    ctx.err = (line) => errors.push(line)
    requests = []
    const code = await runCli(['patches', ...args], ctx)
    return { code, lines, errors }
  }

  test('prints the switch of each platform', async () => {
    off = { ios: false, android: true }
    expect(await patches()).toEqual({ code: 0, lines: ['iOS: patches on', 'Android: patches off'], errors: [] })
  })

  test('turns them off for one platform or both, and on again', async () => {
    const one = await patches('off', '--platform', 'android')
    expect(requests).toEqual(['set android off'])
    expect(one.lines).toEqual([
      'iOS: patches on',
      'Android: patches off',
      'Took the patches from 3 releases. Devices are offered none from their next launch.',
    ])
    await patches('off')
    expect(requests).toEqual(['set both off'])
    expect((await patches('on')).lines).toEqual(['iOS: patches on', 'Android: patches on'])
  })

  test('says to deploy when the console has no such route', async () => {
    faults = { switch: 404 }
    const { ctx } = makeContext(root, env)
    ctx.fetch = (async () =>
      Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })) as unknown as typeof fetch
    const errors: string[] = []
    ctx.err = (line) => errors.push(line)
    expect(await runCli(['patches'], ctx)).toBe(1)
    expect(errors.join()).toContain('This server is too old for patches. Run `torq deploy`')
  })
})

describe('the choice of bases', () => {
  const release = (seq: number, over: Partial<Release> = {}) =>
    ({ seq, id: `r${seq}`, frameworkId: 'fw', enabled: true, rolloutPercent: 100, ...over }) as Release
  const ids = (list: Release[]) => list.map((r) => r.id)
  const eight = Array.from({ length: 8 }, (_, i) => release(i + 1))

  test('the newest at 100%, the newest, then those with the most devices, whatever their state', () => {
    const list = [
      ...eight,
      release(9, { rolloutPercent: 10 }),
      release(10, { enabled: false }),
      release(11, { frameworkId: 'other' }),
    ]
    const devices = new Map([
      ['r2', 100],
      ['r10', 50],
      ['r3', 10],
      ['r11', 900],
      ['r4', 5],
    ])
    expect(ids(chooseBases(list, 'fw', devices))).toEqual(['r8', 'r9', 'r2', 'r10', 'r3'])
  })

  test('takes no release twice, and none that no device runs beyond the first two', () => {
    expect(ids(chooseBases(eight, 'fw', new Map([['r8', 9]])))).toEqual(['r8'])
    expect(ids(chooseBases(eight, 'fw', new Map()))).toEqual(['r8'])
  })

  test('takes the newest five without the counts', () => {
    expect(ids(chooseBases(eight, 'fw', null))).toEqual(['r8', 'r7', 'r6', 'r5', 'r4'])
    expect(chooseBases(eight, 'none', null)).toEqual([])
  })

  test('counts yesterday and today, on releases only', () => {
    const now = Date.parse('2026-12-28T12:00:00Z')
    const row = (releaseId: string, day: string, event: string, count: number) =>
      ({ releaseId, day, event, reason: '', count }) as InsightsRow
    const rows = [
      row('a', '2026-12-28', 'active', 2),
      row('a', '2026-12-27', 'active', 3),
      row('a', '2026-12-26', 'active', 100),
      row('a', '2026-12-28', 'downloaded', 7),
      row('embedded:x:ios:production', '2026-12-28', 'active', 9),
    ]
    expect([...devicesByRelease(rows, now)]).toEqual([['a', 5]])
  })
})
