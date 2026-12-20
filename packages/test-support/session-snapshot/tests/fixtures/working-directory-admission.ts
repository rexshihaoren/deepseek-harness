/** Loader fixture relocating an accounted Session's Workspace after initial prompt assembly. */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-workspace'

/** Loader identity for the admission timing scene. */
export const name = 'working-directory-admission'
/** Registry owning the explicit relocation. */
export const inject = ['workspaceRegistry']

/**
 * Relocate to a seeded subdirectory, leaving the original root available at first request admission.
 * @param ctx - fixture context owning the pre-step listener.
 */
export function apply(ctx: Context): void {
  ctx.once('agent/pre-step', async ({ agent }, admit) => {
    const original = agent.session.header.cwd
    assert(original !== undefined, 'admission Session has no original directory')
    const workspace = await ctx.workspaceRegistry.create(original)
    await workspace.attachSession(agent.session.id)
    const selected = join(workspace.path, 'selected')
    await ctx.workspaceRegistry.relocate(workspace.id, selected)

    ctx.once('llm/stream', (request, stream) => {
      const current = `Current working directory: ${JSON.stringify(selected)}.`
      const old = `Current working directory: ${JSON.stringify(original)}.`
      const snapshots = request.messages.filter(message => message.role === 'user' && message.source?.kind === 'runtime-context')
      assert.equal(snapshots.length, 1)
      const text = snapshots.flatMap(message => message.content).flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      assert(text.includes(current), 'first admitted request omits the relocated directory')
      assert(!text.includes(old), 'first admitted request retains the previous directory')
      return stream()
    })
    return admit()
  })
}
