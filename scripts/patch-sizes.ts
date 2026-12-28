// Measures the patch `torq publish` would make between two bundles: its size, the time and memory of the diff, and
// whether publish would keep it (docs/designs/patch-updates.md, section 3).
// Usage: bun scripts/patch-sizes.ts <base.hbc> <target.hbc>
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { diffInChild, worthKeeping } from '../packages/torq-cli/src/patch/make'

const [base, target] = process.argv.slice(2)
if (base === undefined || target === undefined) {
  console.error('usage: bun scripts/patch-sizes.ts <base.hbc> <target.hbc>')
  process.exit(2)
}
const work = await mkdtemp(join(tmpdir(), 'torq-patch-sizes-'))
try {
  const files = { base: resolve(base), target: resolve(target), out: join(work, 'patch') }
  const bytes = await Bun.file(files.target).bytes()
  const gzip = gzipSync(bytes, { level: 9 }).length
  const started = performance.now()
  const { diffMs, maxRssKb } = await diffInChild(files, work, AbortSignal.timeout(600_000))
  const childMs = Math.round(performance.now() - started)
  const patch = Bun.file(files.out).size
  console.log(
    JSON.stringify({
      base: Bun.file(files.base).size,
      target: bytes.length,
      gzip,
      patch,
      kept: worthKeeping(patch, gzip),
      diffMs,
      childMs,
      maxMemoryMb: Math.round(maxRssKb / 1024),
    }),
  )
} finally {
  await rm(work, { recursive: true, force: true })
}
