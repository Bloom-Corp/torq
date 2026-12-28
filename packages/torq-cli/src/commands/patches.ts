// `torq patches [on|off]`: the project's switch for patch updates, which lives on the server (patch-updates.md,
// section 12), so it covers CI, teammates and a publish that is already running.
import type { PatchesResponse, Platform } from 'torq-protocol'
import { ConsoleApi } from '../api'
import { platformOption, type ParsedCommand } from '../args'
import { readCredential, readTorqConfig } from '../config'
import type { Context } from '../context'
import { HttpError, CliError } from '../errors'
import { PATCHES_TOO_OLD } from '../health'
import { consoleUrl } from './console'

const NAMES: Record<Platform, string> = { ios: 'iOS', android: 'Android' }

export async function runPatches(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const choice = platformOption(parsed.values.platform, 'all')
  const { root, url } = await consoleUrl(ctx)
  const { appId } = await readTorqConfig(root)
  const api = new ConsoleApi(url, await readCredential(root, ctx), ctx.fetch)
  const print = (state: PatchesResponse) => {
    for (const platform of ['ios', 'android'] as const) {
      ctx.out(`${NAMES[platform]}: patches ${state[platform] ? 'on' : 'off'}`)
    }
  }
  try {
    if (parsed.subcommand === 'status') return print(await api.getPatches(appId))
    const on = parsed.subcommand === 'on'
    const state = await api.putPatches({ appId, on, ...(choice === 'all' ? {} : { platform: choice }) })
    print(state)
    if (!on) {
      const releases = state.cleared === 1 ? '1 release' : `${state.cleared} releases`
      ctx.out(`Took the patches from ${releases}. Devices are offered none from their next launch.`)
    }
  } catch (error) {
    // A console from before patches has no such route.
    if (
      error instanceof HttpError &&
      error.status === 404 &&
      (error.code === null || error.detail === 'no such route')
    ) {
      throw new CliError(PATCHES_TOO_OLD)
    }
    throw error
  }
}
