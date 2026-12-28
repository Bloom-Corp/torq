// Runs in a child `bun` process started by make.ts, so publish can end a diff that takes too long, and so its memory
// is given back. It makes one patch, checks that it gives the target, and writes it.
// Usage: bun child.ts '{"base":"<file>","target":"<file>","out":"<file>"}'
import { readFile, writeFile } from 'node:fs/promises'
import { checkedPatch } from './diff'

const input = JSON.parse(process.argv[2] ?? '') as { base: string; target: string; out: string }
const base = await readFile(input.base)
const target = await readFile(input.target)
const started = performance.now()
const patch = await checkedPatch(base, target)
const diffMs = Math.round(performance.now() - started)
await writeFile(input.out, patch)
// `maxRSS` is in kilobytes.
process.stdout.write(JSON.stringify({ diffMs, maxRssKb: process.resourceUsage().maxRSS }))
