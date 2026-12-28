// The patches of a publish (docs/designs/patch-updates.md, sections 3 and 4): choose the releases to patch from, fetch
// and check their bundles, diff each in a child process and upload what is worth keeping. A patch is only a cheaper way
// to the same bytes, so nothing here ever fails a publish, and all of it ends within `PATCH_WAIT.totalMs`.
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import {
  PATCH_BASES,
  PATCH_MAX_BUNDLE,
  parseManifest,
  sha256Hex,
  verifyManifest,
  type InsightsRow,
  type Platform,
  type Release,
  type ReleasePatches,
} from 'torq-protocol'
import { AdminApi, AssetsApi, ConsoleApi } from '../api'
import { readPublicKeys, type TorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { PATCHES_SCHEMA, readHealth, schemaOf } from '../health'
import { publicSpkiOfPrivatePem } from '../keys'
import { sizeText } from '../printable'
import { childEnv } from '../ship/env'
import { retryUpload } from '../upload-retry'

/**
 * The time for all the patch work of one publish, for one request of it and for one diff. A diff has its own limit
 * because bsdiff's search is quadratic on two files that end in the same long run: without it one base takes all.
 * Tests make the first two short.
 */
export const PATCH_WAIT = { totalMs: 60_000, requestMs: 20_000, diffMs: 20_000 }

/** A patch is kept when it is at most half of the bundle's gzip size and at least this much smaller than it. */
const MIN_SAVING = 32 * 1024
/** Whether a patch saves enough against the full bundle's gzip copy to be stored. */
export const worthKeeping = (patch: number, gzip: number): boolean => patch <= gzip / 2 && gzip - patch >= MIN_SAVING

/** The releases a base is chosen from. */
const NEWEST = 100

/** `patch-child.js` next to the bundled CLI, or `child.ts` when run from source. */
function childPath(): string {
  for (const relative of ['./patch-child.js', './child.ts', './patch/child.ts']) {
    const path = fileURLToPath(new URL(relative, import.meta.url))
    if (existsSync(path)) return path
  }
  throw new CliError('patch-child script not found; build torq-cli again')
}

/**
 * Makes and checks one patch in a child `bun` process in `work`, which `signal` or `PATCH_WAIT.diffMs` ends. Returns
 * what it measured. The child gets no `TORQ_*` variable, and `work` as its folder keeps Bun from loading the project's
 * `.env` and settings. A child that a signal from elsewhere killed is started once more: Bun 1.4.5 sometimes crashes
 * as it starts. A test passes another `script`.
 */
export async function diffInChild(
  files: { base: string; target: string; out: string },
  work: string,
  signal: AbortSignal,
  script = childPath(),
): Promise<{ diffMs: number; maxRssKb: number }> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(PATCH_WAIT.diffMs)])
  for (let attempt = 0; ; attempt++) {
    limit.throwIfAborted()
    const child = Bun.spawn([process.execPath, script, JSON.stringify(files)], {
      cwd: work,
      env: childEnv(process.env),
      stdout: 'pipe',
      stderr: 'pipe',
      signal: limit,
      killSignal: 'SIGKILL',
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    signal.throwIfAborted()
    if (limit.aborted) throw new CliError(`the diff took over ${PATCH_WAIT.diffMs / 1000} s`)
    if (exit === 0) return JSON.parse(stdout) as { diffMs: number; maxRssKb: number }
    if (child.signalCode !== null && attempt === 0) continue
    // One line: the error Bun printed, without its stack or a crash report's address.
    const why = /^error: (.*)$/m.exec(stderr)?.[1]
    throw new CliError(`the diff failed (exit ${exit}${why === undefined ? '' : `: ${why.slice(0, 200)}`})`)
  }
}

/** Active devices per release, yesterday and today (UTC). The embedded bundle's rows are left out. */
export function devicesByRelease(rows: InsightsRow[], now = Date.now()): Map<string, number> {
  const days = new Set([now, now - 86_400_000].map((at) => new Date(at).toISOString().slice(0, 10)))
  const devices = new Map<string, number>()
  for (const row of rows) {
    if (row.event !== 'active' || !days.has(row.day) || row.releaseId.startsWith('embedded:')) continue
    devices.set(row.releaseId, (devices.get(row.releaseId) ?? 0) + row.count)
  }
  return devices
}

/**
 * The releases to make patches from, at most `PATCH_BASES`, all on `frameworkId`: the newest enabled one at 100%, the
 * newest enabled one, then those with the most active devices, whatever their state. Without the counts, the newest.
 */
export function chooseBases(releases: Release[], frameworkId: string, devices: Map<string, number> | null): Release[] {
  const newest = releases.filter((r) => r.frameworkId === frameworkId).sort((a, b) => b.seq - a.seq)
  if (devices === null) return newest.slice(0, PATCH_BASES)
  const count = (r: Release) => devices.get(r.id) ?? 0
  const chosen = new Set(
    [
      newest.find((r) => r.enabled && r.rolloutPercent === 100),
      newest.find((r) => r.enabled),
      // The sort is stable, so equal counts stay newest first.
      ...newest.filter((r) => count(r) > 0).sort((a, b) => count(b) - count(a)),
    ].filter((r): r is Release => r !== undefined),
  )
  return [...chosen].slice(0, PATCH_BASES)
}

/** At most `size` bytes of a response's body, or an error. */
async function readCapped(response: Response, size: number): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(size)
  let length = 0
  for await (const chunk of response.body ?? []) {
    if (length + chunk.length > size) throw new CliError('the bundle is larger than its manifest says')
    bytes.set(chunk, length)
    length += chunk.length
  }
  if (length !== size) throw new CliError('the bundle is shorter than its manifest says')
  return bytes
}

export interface PatchTarget {
  platform: Platform
  frameworkId: string
  bundle: Uint8Array
}

/** A target with the size of its gzip copy, which a patch has to beat. */
type Sized = PatchTarget & { gzipBytes: number }

interface Input {
  root: string
  config: TorqConfig
  channel: string
  token: string
  /** The signing key, whose public half checks the bases' manifests. */
  privatePem: string
  targets: PatchTarget[]
  /** `--no-patches`. */
  off: boolean
}

/** One platform's work. */
interface Job {
  target: PatchTarget
  gzipBytes: number
  bases: Release[]
  devices: Map<string, number> | null
  /** The active devices on a release of this framework id, or one older than the list. */
  allDevices: number
  patches: ReleasePatches
  sizes: number[]
  covered: number
  tooLarge: number
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const nameOf = (release: Release): string => (typeof release.label === 'number' ? `v${release.label}` : release.id)

function summary(job: Job): string {
  const p = `${job.target.platform}: Patches:`
  if (job.bases.length === 0) return `${p} none, there is no earlier release on this framework id`
  const full = `${sizeText(job.gzipBytes)} with gzip`
  if (job.sizes.length === 0) {
    return job.tooLarge === 0
      ? `${p} none stored`
      : `${p} none stored, no patch was at most half of the full bundle (${full}) and ${sizeText(MIN_SAVING)} smaller`
  }
  const sizes = [...job.sizes].sort((a, b) => a - b)
  const smallest = sizeText(sizes[0] as number)
  const largest = sizeText(sizes[sizes.length - 1] as number)
  const range = sizes.length === 1 ? smallest : `${smallest} to ${largest}`
  let line = `${p} ${sizes.length} stored, ${range} (full bundle ${full})`
  if (job.devices === null) line += '; device counts could not be read, so the newest releases were the bases'
  else if (job.allDevices > 0) {
    const share = Math.floor((100 * job.covered) / job.allDevices)
    line += `, for ${share}% of the devices on an update yesterday and today`
  }
  return line
}

async function patchPlatforms(
  ctx: Context,
  input: Input,
  targets: Sized[],
  signal: AbortSignal,
  found: Map<Platform, ReleasePatches>,
): Promise<void> {
  const { config, channel, token } = input
  const server = config.server as string
  // Every request of the patch work has its own limit, inside the limit for all of it.
  const limited = ((url: string, init?: RequestInit) =>
    ctx.fetch(url, {
      ...init,
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(PATCH_WAIT.requestMs),
        ...(init?.signal ? [init.signal] : []),
      ]),
    })) as typeof fetch

  if (!config.console) return ctx.out('Patches: none, torq.json has no console; run `torq deploy`')
  let schema: number
  try {
    schema = schemaOf(await readHealth({ fetch: limited }, server))
  } catch (error) {
    return ctx.out(`Patches: none, the server's health check did not answer (${reasonOf(error)})`)
  }
  if (schema < PATCHES_SCHEMA) {
    return ctx.out('Patches: none, this server is older than patch updates; run `torq deploy` to upgrade it')
  }
  const on = await new ConsoleApi(config.console, token, limited).getPatches(config.appId)
  const wanted = targets.filter((target) => {
    if (on[target.platform]) return true
    ctx.out(`${target.platform}: Patches: off on this server (\`torq patches on\` turns them on)`)
    return false
  })
  if (wanted.length === 0) return

  const admin = new AdminApi(server, token, limited)
  const assets = new AssetsApi(config.console, token, limited)
  // The developer's own public keys: the signing key's, and those in `.torq/`, which a CI checkout may not have.
  const listed = await readPublicKeys(input.root).catch(() => [])
  const keys = [publicSpkiOfPrivatePem(input.privatePem), ...listed.map((line) => line.slice(line.indexOf(':') + 1))]

  const jobs: Job[] = []
  for (const target of wanted) {
    const { platform, frameworkId } = target
    const of = { appId: config.appId, platform, channel }
    try {
      const releases = await admin.listReleases({ ...of, limit: NEWEST })
      let devices: Map<string, number> | null = null
      try {
        devices = devicesByRelease(await admin.insights({ ...of, days: 2 }))
      } catch {
        // `chooseBases` takes the newest releases, and the summary says so.
      }
      const foreign = new Set(releases.filter((r) => r.frameworkId !== frameworkId).map((r) => r.id))
      let allDevices = 0
      for (const [id, count] of devices ?? []) if (!foreign.has(id)) allDevices += count
      jobs.push({
        target,
        gzipBytes: target.gzipBytes,
        bases: chooseBases(releases, frameworkId, devices),
        devices,
        allDevices,
        patches: {},
        sizes: [],
        covered: 0,
        tooLarge: 0,
      })
    } catch (error) {
      ctx.out(`${platform}: Patches: none, the releases could not be read (${reasonOf(error)})`)
    }
  }

  /** The bytes of a release's bundle, after the checks that make them the ones its developer signed. */
  const fetchBase = async (release: Release, target: PatchTarget) => {
    const manifest = parseManifest(release.manifest)
    if (
      manifest.id !== release.id ||
      manifest.appId !== config.appId ||
      manifest.platform !== target.platform ||
      manifest.frameworkId !== target.frameworkId
    ) {
      throw new CliError('its manifest is for something else')
    }
    let signed = false
    for (const key of keys) signed ||= await verifyManifest(release.manifest, release.signature, key)
    if (!signed) throw new CliError("its manifest is not signed with this project's keys")
    const { sha256, size } = manifest.bundle
    if (size > PATCH_MAX_BUNDLE) throw new CliError(`its bundle is over ${sizeText(PATCH_MAX_BUNDLE)}`)
    const response = await limited(`${server}/v1/bundles/${sha256}`)
    if (!response.ok) throw new CliError(`the server answered ${response.status} for its bundle`)
    const bytes = await readCapped(response, size)
    if ((await sha256Hex(bytes)) !== sha256) throw new CliError("its bundle does not have the manifest's SHA-256")
    return { id: manifest.id, sha256, bytes }
  }

  const work = await mkdtemp(join(tmpdir(), 'torq-patch-'))
  try {
    for (const job of jobs) await writeFile(join(work, job.target.platform), job.target.bundle)
    // One base at a time, one platform after the other, so that when the time runs out each platform has some.
    for (let turn = 0; turn < PATCH_BASES && !signal.aborted; turn++) {
      for (const job of jobs) {
        const release = job.bases[turn]
        if (release === undefined || signal.aborted) continue
        const { platform } = job.target
        try {
          const base = await fetchBase(release, job.target)
          const files = { base: join(work, 'base'), target: join(work, platform), out: join(work, 'patch') }
          await writeFile(files.base, base.bytes)
          await diffInChild(files, work, signal)
          const patch = new Uint8Array(await readFile(files.out))
          if (!worthKeeping(patch.length, job.gzipBytes)) {
            job.tooLarge++
            continue
          }
          const sha256 = await sha256Hex(patch)
          await retryUpload(() => assets.putFile(sha256, patch), { signal })
          job.patches[base.id] = { sha256, base: base.sha256, size: patch.length }
          job.sizes.push(patch.length)
          job.covered += job.devices?.get(base.id) ?? 0
          // Kept as soon as one is stored: an error later loses nothing.
          found.set(platform, job.patches)
        } catch (error) {
          if (!signal.aborted)
            ctx.out(`${platform}: note: no patch from ${nameOf(release)} (${reasonOf(error).slice(0, 300)})`)
        }
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  for (const job of jobs) ctx.out(summary(job))
}

/**
 * The patches of each platform about to be released, keyed by the release a device holds, stored on the server. It
 * prints what it did and never throws: a publish goes on with the patches it has, or with none.
 */
export async function makePatches(ctx: Context, input: Input): Promise<Map<Platform, ReleasePatches>> {
  const found = new Map<Platform, ReleasePatches>()
  if (input.off) {
    ctx.out('Patches: none (--no-patches)')
    return found
  }
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new Error('the time for patches ran out')), PATCH_WAIT.totalMs)
  try {
    const targets = input.targets.filter(({ platform, bundle }) => {
      if (bundle.length <= PATCH_MAX_BUNDLE) return true
      ctx.out(`${platform}: Patches: none, the bundle is over ${sizeText(PATCH_MAX_BUNDLE)}`)
      return false
    })
    // A bundle this small with gzip can save too little for any patch to be kept: nothing is asked of the server.
    const worth = targets
      .map((target) => ({ ...target, gzipBytes: gzipSync(target.bundle, { level: 9 }).length }))
      .filter((target) => target.gzipBytes > MIN_SAVING)
    if (worth.length > 0) await patchPlatforms(ctx, input, worth, deadline.signal, found)
  } catch (error) {
    ctx.out(`Patches: none (${reasonOf(error)})`)
  } finally {
    clearTimeout(timer)
    if (deadline.signal.aborted) {
      ctx.out(
        `Patches: stopped after ${PATCH_WAIT.totalMs / 1000} s; publishing goes on with the patches stored so far`,
      )
    }
  }
  return found
}
