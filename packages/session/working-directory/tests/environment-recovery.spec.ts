import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-environment-recovery-')))
  const origin = join(root, 'origin')
  const moved = join(root, 'moved')
  const independent = join(root, 'independent')
  await mkdir(origin)
  await mkdir(independent)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeRuntimeContext: false } })
  await ctx.use(LocalFileSystem, { cwd: root })
  await ctx.use(WorkingDirectory, {})
  await ctx.use(Storage)
  const pool = new MemoryMediaPool()
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  await ctx.use(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.use(WorkspaceRegistry)
  const harness = await mountAgentLoopTestHarness(ctx)
  const workspace = await ctx.workspaceRegistry.create(origin)
  const agent = await harness.create(brandString<SessionId>('environment-owner'), {}, { cwd: origin })
  await workspace.attachSession(agent.session.id)
  return { ctx, root, origin, moved, independent, agent, harness, workspace }
}

describe('working-directory recovery onto a followed environment', () => {
  it('recovers a Session whose original project moved and whose environment now names the new directory', async () => {
    const f = await fixture()
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await expect(f.ctx.workingDirectory.ensure(f.agent)).resolves.toBe(f.moved)
    expect(f.ctx.workingDirectory.get(f.agent.session)).toBe(f.moved)
  })

  it('refuses to keep a reused former project directory after the environment moved', async () => {
    const f = await fixture()
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await mkdir(f.origin)
    await expect(f.ctx.workingDirectory.ensure(f.agent)).resolves.toBe(f.moved)
    expect(f.ctx.workingDirectory.get(f.agent.session)).toBe(f.moved)
  })

  it('keeps an independent checkout after the environment moves', async () => {
    const f = await fixture()
    await f.ctx.workingDirectory.set(f.agent, f.independent)
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await expect(f.ctx.workingDirectory.ensure(f.agent)).resolves.toBe(f.independent)
  })

  it('recovers an unattached descendant through its accounted parent', async () => {
    const f = await fixture()
    const { agent: child } = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('environment-child'),
      meta: { cwd: f.origin, parentSession: f.agent.session.id, origin: 'subagent' },
    })
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await expect(f.ctx.workingDirectory.ensure(child)).resolves.toBe(f.moved)
  })

  it('keeps a Session whose original project is still an environment directory', async () => {
    const f = await fixture()
    await expect(f.ctx.workingDirectory.ensure(f.agent)).resolves.toBe(f.origin)
  })

  it('recovers to the environment when an independent checkout and the original project are both gone', async () => {
    const f = await fixture()
    await f.ctx.workingDirectory.set(f.agent, f.independent)
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await rm(f.independent, { recursive: true })
    await expect(f.ctx.workingDirectory.ensure(f.agent)).resolves.toBe(f.moved)
  })

  it('does not recover when the followed environment main directory is gone', async () => {
    const f = await fixture()
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await mkdir(f.origin)
    await rm(f.moved, { recursive: true })
    await expect(f.ctx.workingDirectory.ensure(f.agent)).resolves.toBe(f.origin)
  })

  it('walks a live nested parent when the intermediate Session is unattached', async () => {
    const f = await fixture()
    const { agent: child } = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('environment-child'),
      meta: { cwd: f.origin, parentSession: f.agent.session.id, origin: 'subagent' },
    })
    const { agent: grandchild } = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('environment-grandchild'),
      meta: { cwd: f.origin, parentSession: child.session.id, origin: 'subagent' },
    })
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await expect(f.ctx.workingDirectory.ensure(grandchild)).resolves.toBe(f.moved)
  })

  it('leaves a Session in place when no workspace accounts it or an ancestor', async () => {
    const f = await fixture()
    const orphan = await f.harness.create(brandString<SessionId>('environment-orphan'), {}, { cwd: f.origin })
    await expect(f.ctx.workingDirectory.ensure(orphan)).resolves.toBe(f.origin)
  })

  it('treats a file at the environment path as unavailable', async () => {
    const f = await fixture()
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await rm(f.moved, { recursive: true })
    await writeFile(f.moved, '')
    await expect(f.ctx.workingDirectory.ensure(f.agent)).rejects.toMatchObject({
      name: 'WorkingDirectoryError',
      code: 'WORKING_DIRECTORY_UNAVAILABLE',
    })
  })

  it('recovers a finished descendant after its parent Session is no longer live', async () => {
    const f = await fixture()
    const child = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('environment-finished-child'),
      meta: { cwd: f.origin, parentSession: f.agent.session.id, origin: 'subagent' },
    })
    const childId = child.agent.session.id
    await f.ctx.sessions.flush(child.agent.session)
    await child.dispose()
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await mkdir(f.origin)
    const resumed = await f.ctx.agents.resume({ resumeSessionId: childId })
    await expect(f.ctx.workingDirectory.ensure(resumed.agent)).resolves.toBe(f.moved)
  })

  it('keeps a finished descendant that works in an independent checkout', async () => {
    const f = await fixture()
    const child = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('environment-independent-child'),
      meta: { cwd: f.origin, parentSession: f.agent.session.id, origin: 'subagent' },
    })
    const childId = child.agent.session.id
    await f.ctx.workingDirectory.set(child.agent, f.independent)
    await f.ctx.sessions.flush(child.agent.session)
    await child.dispose()
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    const resumed = await f.ctx.agents.resume({ resumeSessionId: childId })
    await expect(f.ctx.workingDirectory.ensure(resumed.agent)).resolves.toBe(f.independent)
  })

  it('recovers a nested descendant after the intermediate Session is no longer live', async () => {
    const f = await fixture()
    const child = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('environment-cold-child'),
      meta: { cwd: f.origin, parentSession: f.agent.session.id, origin: 'subagent' },
    })
    const grandchild = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('environment-cold-grandchild'),
      meta: { cwd: f.origin, parentSession: child.agent.session.id, origin: 'subagent' },
    })
    const grandchildId = grandchild.agent.session.id
    await f.ctx.sessions.flush(grandchild.agent.session)
    await f.ctx.sessions.flush(child.agent.session)
    await grandchild.dispose()
    await child.dispose()
    await rename(f.origin, f.moved)
    await f.ctx.workspaceRegistry.environments.setResources(f.workspace.defaultEnvironmentId, [
      { kind: 'dir', path: f.moved },
    ])
    await mkdir(f.origin)
    const resumed = await f.ctx.agents.resume({ resumeSessionId: grandchildId })
    await expect(f.ctx.workingDirectory.ensure(resumed.agent)).resolves.toBe(f.moved)
  })

  it('does not recover a Session whose original directory was deleted and whose environment still names it', async () => {
    const f = await fixture()
    await rm(f.origin, { recursive: true })
    await expect(f.ctx.workingDirectory.ensure(f.agent)).rejects.toMatchObject({
      name: 'WorkingDirectoryError',
      code: 'WORKING_DIRECTORY_UNAVAILABLE',
    })
  })
})
