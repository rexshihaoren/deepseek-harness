import { startTestActivation } from './local-activation.ts'
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Fork from '@deepseek-ai/dsh-subagent-fork-in-process'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-child-relocate-')))
  const origin = join(root, 'origin')
  const first = join(origin, 'first')
  const moved = join(root, 'moved')
  const independent = join(root, 'independent')
  await mkdir(first, { recursive: true })
  await mkdir(independent)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(Storage)
  const pool = new MemoryMediaPool()
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Fork, { providerName: 'fork' })
  const adapter = new MockAdapter([
    textResponse('parent'),
    textResponse('child'),
    textResponse('continued'),
    textResponse('fresh'),
    textResponse('independent'),
    textResponse('nested'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  const workspace = await ctx.workspaceRegistry.create(origin)
  const { agent: parent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('relocate-parent'),
    meta: { cwd: origin },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  await workspace.attachSession(parent.id)
  return { ctx, parent, origin, first, moved, independent, adapter, workspace, root }
}

async function expectRefusedFollowUp(
  ctx: Context,
  childId: SessionId,
  recorded: string,
  adapter: MockAdapter,
  requestsBefore: number,
) {
  await vi.waitFor(async () => {
    using observed = await ctx.sessionQuery.observeSession(childId)
    expect(observed.events.findLast(event => event.type === 'turn/end')?.data).toMatchObject({
      turn: 2,
      reason: { kind: 'error' },
    })
  })
  expect(adapter.requests).toHaveLength(requestsBefore)
  using observed = await ctx.sessionQuery.observeSession(childId)
  await expect(ctx.workingDirectory.resolveDirectory(observed.header, recorded))
    .rejects.toMatchObject({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })
}

describe('subagent working directories after workspace relocation', () => {
  it.each(['spawn', 'fork'] as const)(
    'refuses to resume an old %s child from a replaced workspace root and starts a fresh child in the relocated directory',
    async (provider) => {
      const { ctx, parent, origin, moved, adapter, workspace } = await fixture()
      const signal = new AbortController().signal
      const started = await ctx.subagents.startActivation({
        delivery: 'caller', provider, label: 'earlier', parent,
        prompt: [{ type: 'text', text: 'child' }], signal,
      })
      await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
      const requestsBefore = adapter.requests.length

      await rename(origin, moved)
      await ctx.workspaceRegistry.relocate(workspace.id, moved)
      await mkdir(join(origin, 'first'), { recursive: true })

      await Promise.allSettled([
        ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], { signal }),
      ])
      await expectRefusedFollowUp(ctx, started.childId, origin, adapter, requestsBefore)

      const replacement = await startTestActivation(ctx, provider, {
        parent, signal, label: 'replacement', prompt: [{ type: 'text', text: 'new' }],
      })
      await replacement.result
      expect(ctx.workingDirectory.get(replacement.localAgent.session)).toBe(await realpath(moved))
      await replacement.dispose()
    },
  )

  it('refuses an old child whose recorded directory is a recreated subdirectory of the former root', async () => {
    const { ctx, parent, origin, first, moved, adapter, workspace } = await fixture()
    const signal = new AbortController().signal
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'subdirectory child', parent, cwd: 'first',
      prompt: [{ type: 'text', text: 'child' }], signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    const requestsBefore = adapter.requests.length

    await rename(origin, moved)
    await ctx.workspaceRegistry.relocate(workspace.id, moved)
    await mkdir(first, { recursive: true })

    await Promise.allSettled([
      ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], { signal }),
    ])
    await expectRefusedFollowUp(ctx, started.childId, first, adapter, requestsBefore)
  })

  it('keeps an independent child checkout resumable after the workspace moves', async () => {
    const { ctx, parent, origin, moved, independent, adapter, workspace } = await fixture()
    const signal = new AbortController().signal
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'independent child', parent, cwd: independent,
      prompt: [{ type: 'text', text: 'child' }], signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    const requestsBefore = adapter.requests.length

    await rename(origin, moved)
    await ctx.workspaceRegistry.relocate(workspace.id, moved)

    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], { signal })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    expect(adapter.requests.length).toBeGreaterThan(requestsBefore)
    using observed = await ctx.sessionQuery.observeSession(started.childId)
    const last = observed.events.findLast(event => event.type === 'workspace-root/change')
    expect(last?.data).toMatchObject({ cwd: await realpath(independent) })
  })

  it('refuses a nested descendant that inherits the former root through its parent lineage', async () => {
    const { ctx, parent, origin, moved, workspace } = await fixture()
    const signal = new AbortController().signal
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'earlier', parent,
      prompt: [{ type: 'text', text: 'child' }], signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    const { agent: grandchild } = await ctx.agents.create({
      sessionId: brandString<SessionId>('relocate-grandchild'),
      meta: { cwd: origin, parentSession: started.childId, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    await rename(origin, moved)
    await ctx.workspaceRegistry.relocate(workspace.id, moved)
    await mkdir(origin)

    await expect(ctx.workingDirectory.resolveDirectory(grandchild.session.header, origin))
      .rejects.toMatchObject({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })
  })
})
