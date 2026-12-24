/**
 * Web client entry of the xl-build plugin: the run board panel and the
 * workflow topology surfaces.
 */
import type { Context } from '@deepseek-ai/cordis'
import xlBuildRemote from 'dsh-xl-build/remote'
import { apply as mountClient } from './mount.ts'

export { inject } from './mount.ts'

/**
 * Mount the xl-build client UI.
 * @param ctx - browser services.
 * @returns disposer withdrawing every registered surface.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(xlBuildRemote)
  try {
    const disposeClient = await mountClient(ctx)
    return async () => {
      await disposeClient()
      await disposeRemote()
    }
  } catch (error: unknown) {
    await disposeRemote()
    throw error
  }
}
