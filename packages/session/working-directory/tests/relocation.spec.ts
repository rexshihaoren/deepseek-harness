import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { FsError } from '@deepseek-ai/dsh-fs'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceRevision, SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import WorkingDirectory, { type Config as WorkingDirectoryConfig } from '@deepseek-ai/dsh-working-directory'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, vi } from 'vitest'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

async function fixture(options: {
  config?: (root: string) => WorkingDirectoryConfig
  mountWorkspace?: boolean
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-wd-relocate-')))
  const ctx = new Context()
  const stored: SessionHeader[] = []
  try {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeRuntimeContext: false } })
    await ctx.plugin(LocalFileSystem, { cwd: root })
    if (options.mountWorkspace !== false) {
      await ctx.plugin(Storage)
      const pool = new MemoryMediaPool()
      ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
      const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
      ctx.storage.mount('domain', facility)
      ctx.provide('storageDomain', facility)
      ctx.provide('sessionPersistence', {
        list: async (): Promise<SessionPersistenceSnapshot[]> =>
          stored.map(header => ({ header, revision: brandString<SessionPersistenceRevision>(`rev-${header.id}`) })),
        create: async (header: SessionHeader) => {
          stored.push(header)
          return {
            header,
            append: async () => {},
            flush: async () => {},
            close: async () => {},
          }
        },
        open: () => { throw new Error('event bodies must not be opened') },
        stat: () => { throw new Error('per-session stat must not be needed') },
      } as never)
      await ctx.plugin(WorkspaceRegistry)
    }
    await ctx.plugin(WorkingDirectory, options.config?.(root) ?? {})
    const harness = await mountAgentLoopTestHarness(ctx)
    return {
      ctx,
      root,
      harness,
      stored,
      async [Symbol.asyncDispose]() {
        await ctx.fiber.dispose()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

describe('working-directory relocation and recovery', () => {
  it('reanchors live ensure and cold resolveDirectory when an accounted workspace relocates, even if the old dir remains or reappears', async () => {
    await using f = await fixture()
    const oldDir = join(f.root, 'vault-old')
    const newDir = join(f.root, 'vault-new')
    await mkdir(oldDir)
    await mkdir(newDir)

    const ws = await f.ctx.workspaceRegistry.create(oldDir)
    const agent = await f.harness.create(brandString<SessionId>('s-reloc'), {}, { cwd: oldDir })
    f.stored.push(agent.session.header)
    await ws.attachSession(agent.session.id)

    await f.ctx.workspaceRegistry.relocate(ws.id, newDir)

    // Cold read follows newDir while oldDir still exists on disk and appends no events.
    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, oldDir)).resolves.toBe(newDir)
    expect(agent.session.snapshotEvents().filter(e => e.type === 'workspace-root/change')).toEqual([])

    // Live ensure reanchors to newDir and commits workspace-root/change with a change notice.
    await expect(f.ctx.workingDirectory.ensure(agent)).resolves.toBe(newDir)
    expect(f.ctx.workingDirectory.get(agent.session)).toBe(newDir)
    expect(f.harness.claim(agent, 'next-step', 1)).toEqual([expect.objectContaining({
      content: [{ type: 'text', text: `The working directory changed from ${JSON.stringify(oldDir)} to ${JSON.stringify(newDir)}.` }],
    })])

    // When oldDir is removed before ensure on a second session, recovery notice is emitted.
    const agent2 = await f.harness.create(brandString<SessionId>('s-reloc-missing'), {}, { cwd: oldDir })
    f.stored.push(agent2.session.header)
    // Account directly by recreating at newDir then relocating to another dir, then deleting newDir.
    const dir3 = join(f.root, 'vault-3')
    await mkdir(dir3)
    const ws2 = await f.ctx.workspaceRegistry.create(join(f.root, 'vault-tmp').replace('vault-tmp', 'vault-3'))
    const a2 = await f.harness.create(brandString<SessionId>('s-reloc-2'), {}, { cwd: dir3 })
    f.stored.push(a2.session.header)
    await ws2.attachSession(a2.session.id)
    const dir4 = join(f.root, 'vault-4')
    await mkdir(dir4)
    await rename(dir3, join(f.root, 'vault-3-gone'))
    await f.ctx.workspaceRegistry.relocate(ws2.id, dir4)
    await expect(f.ctx.workingDirectory.ensure(a2)).resolves.toBe(dir4)
    expect(f.harness.claim(a2, 'next-step', 1)).toEqual([expect.objectContaining({
      content: [{ type: 'text', text: `The working directory changed from ${JSON.stringify(dir3)} to ${JSON.stringify(dir4)}.` }],
    })])
  })

  it('follows relocation through a header symlink alias, keeps independent worktrees, and rejects a relocated root pointing back to a former root', async () => {
    await using f = await fixture()
    const realOld = join(f.root, 'real-old')
    const linkOld = join(f.root, 'link-old')
    const realNew = join(f.root, 'real-new')
    const worktree = join(f.root, 'independent-worktree')
    await mkdir(realOld)
    await symlink(realOld, linkOld, 'dir')
    await mkdir(realNew)
    await mkdir(worktree)

    const ws = await f.ctx.workspaceRegistry.create(realOld)
    const agent = await f.harness.create(brandString<SessionId>('s-alias'), {}, { cwd: linkOld })
    f.stored.push(agent.session.header)
    await ws.attachSession(agent.session.id)

    await f.ctx.workspaceRegistry.relocate(ws.id, realNew)

    // Header symlink spelling pointing at displaced root reanchors to realNew.
    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, linkOld)).resolves.toBe(realNew)

    // If the symlink spelling is repointed to realNew itself, it is no longer displaced.
    await rm(linkOld)
    await symlink(realNew, linkOld, 'dir')
    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, linkOld)).resolves.toBe(linkOld)
    await rm(linkOld)
    await symlink(realOld, linkOld, 'dir')

    // Independent worktree stays selected while it exists.
    await f.ctx.workingDirectory.set(agent, worktree)
    await expect(f.ctx.workingDirectory.ensure(agent)).resolves.toBe(worktree)
    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, worktree)).resolves.toBe(worktree)

    // If the worktree disappears, ensure recovers to the relocated Workspace root.
    await rm(worktree, { recursive: true })
    await expect(f.ctx.workingDirectory.ensure(agent)).resolves.toBe(realNew)

    // If the relocated root is replaced by a symlink back to the displaced former root, refuse instead of looping.
    await rm(realNew, { recursive: true })
    await symlink(realOld, realNew, 'dir')
    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, linkOld))
      .rejects.toMatchObject({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })
  })

  it('preserves selected execution host during relocation recovery', async () => {
    await using f = await fixture()
    const oldDir = join(f.root, 'host-old')
    const newDir = join(f.root, 'host-new')
    await mkdir(oldDir)
    await mkdir(newDir)

    const ws = await f.ctx.workspaceRegistry.create(oldDir)
    const agent = await f.harness.create(brandString<SessionId>('s-host'), {}, { cwd: oldDir })
    f.stored.push(agent.session.header)
    await ws.attachSession(agent.session.id)
    await f.ctx.workingDirectory.setHost(agent, { id: 'ssh-box', cwd: '/remote/work' })

    await f.ctx.workspaceRegistry.relocate(ws.id, newDir)
    await expect(f.ctx.workingDirectory.ensure(agent)).resolves.toBe(newDir)
    expect(f.ctx.workingDirectory.host(agent.session)).toEqual({ id: 'ssh-box', cwd: '/remote/work' })
    // No local notice queued when tool calls stay on the remote execution host.
    expect(f.harness.claim(agent, 'next-step', 1)).toEqual([])
  })

  it('queries working-directory/recover waterfall and passes through non-not-found filesystem faults', async () => {
    await using f = await fixture({ mountWorkspace: false })
    const gone = join(f.root, 'gone-origin')
    const fallback = join(f.root, 'fallback-dir')
    await mkdir(gone)
    await mkdir(fallback)

    const agent = await f.harness.create(brandString<SessionId>('s-recover'), {}, { cwd: gone })
    await rm(gone, { recursive: true })

    const dispose = f.ctx.on('working-directory/recover', async (_req, next) => [
      '',
      join(f.root, 'also-missing'),
      fallback,
      ...(await next()),
    ])
    await expect(f.ctx.workingDirectory.ensure(agent)).resolves.toBe(fallback)
    dispose()

    // Non-FS_NOT_FOUND FsError propagates instead of falling through.
    const denied = new FsError('denied', 'FS_PERMISSION_DENIED')
    const resolveSpy = vi.spyOn(f.ctx.fs, 'resolve').mockRejectedValueOnce(denied)
    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, fallback)).rejects.toBe(denied)
    resolveSpy.mockRestore()

    // FS_NOT_FOUND from fs.resolve advances cleanly to the next candidate.
    const notFound = new FsError('missing', 'FS_NOT_FOUND')
    const nfSpy = vi.spyOn(f.ctx.fs, 'resolve').mockRejectedValueOnce(notFound)
    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, join(f.root, 'nope'), new AbortController().signal))
      .resolves.toBe(join(f.root, 'nope'))
    nfSpy.mockRestore()

    // Cold resolveDirectory on a relocated workspace whose target is missing returns the relocated path.
    await using f2 = await fixture()
    const a = join(f2.root, 'miss-a')
    const b = join(f2.root, 'miss-b')
    await mkdir(a)
    await mkdir(b)
    const ws = await f2.ctx.workspaceRegistry.create(a)
    const ag = await f2.harness.create(brandString<SessionId>('s-miss-b'), {}, { cwd: a })
    f2.stored.push(ag.session.header)
    await ws.attachSession(ag.session.id)
    await f2.ctx.workspaceRegistry.relocate(ws.id, b)
    await rm(b, { recursive: true })
    await expect(f2.ctx.workingDirectory.resolveDirectory(ag.session.header, a)).resolves.toBe(b)

    // Cold resolveDirectory without relocation returns current when nothing exists,
    // and falls back to defaultDirectory when header has no cwd.
    const orphanHeader: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: brandString<SessionId>('orphan'),
      createdAt: 0,
      isSeeded: false,
      cwd: join(f2.root, 'never-existed'),
    }
    await expect(f2.ctx.workingDirectory.resolveDirectory(orphanHeader)).resolves.toBe(orphanHeader.cwd)
    const noCwdHeader: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: brandString<SessionId>('no-cwd'),
      createdAt: 0,
      isSeeded: false,
    }
    await expect(f2.ctx.workingDirectory.resolveDirectory(noCwdHeader)).resolves.toBe(f2.ctx.workingDirectory.defaultDirectory)
  })

  it('walks up ancestors and defaultDirectory when missingOriginalFallback is ancestor (deleted worktree workflow)', async () => {
    await using f = await fixture({
      mountWorkspace: false,
      config: root => ({ defaultDirectory: root, missingOriginalFallback: 'ancestor' }),
    })
    const parent = join(f.root, 'repo-wt')
    const nested = join(parent, 'deep', 'feature')
    await mkdir(nested, { recursive: true })

    const agent = await f.harness.create(brandString<SessionId>('s-worktree'), {}, { cwd: nested })
    await rm(join(parent, 'deep'), { recursive: true })

    await expect(f.ctx.workingDirectory.ensure(agent)).resolves.toBe(parent)
    expect(f.ctx.workingDirectory.get(agent.session)).toBe(parent)
    expect(f.harness.claim(agent, 'next-step', 1)).toEqual([expect.objectContaining({
      content: [{ type: 'text', text: `The working directory ${JSON.stringify(nested)} is unavailable. The working directory is now ${JSON.stringify(parent)}.` }],
    })])

    // When all ancestors fail to resolve (simulated via mocked stat), defaultDirectory is tried, else UNAVAILABLE.
    const statSpy = vi.spyOn(f.ctx.fs, 'stat').mockResolvedValue(undefined)
    await expect(f.ctx.workingDirectory.ensure(agent))
      .rejects.toMatchObject({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    statSpy.mockRestore()
  })

  it('reanchors an accounted Session whose recorded directory is a recreated subdirectory of a former root', async () => {
    await using f = await fixture()
    const oldDir = join(f.root, 'vault-old')
    const nested = join(oldDir, 'src')
    const newDir = join(f.root, 'vault-new')
    await mkdir(nested, { recursive: true })
    await mkdir(newDir)

    const ws = await f.ctx.workspaceRegistry.create(oldDir)
    const agent = await f.harness.create(brandString<SessionId>('s-nested'), {}, { cwd: oldDir })
    f.stored.push(agent.session.header)
    await ws.attachSession(agent.session.id)
    await f.ctx.workingDirectory.set(agent, nested)

    await f.ctx.workspaceRegistry.relocate(ws.id, newDir)
    await mkdir(nested, { recursive: true })

    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, nested)).resolves.toBe(newDir)
    await expect(f.ctx.workingDirectory.ensure(agent)).resolves.toBe(newDir)
  })

  it('refuses an unattached descendant whose directory is a reused former root or subdirectory, and keeps an independent checkout', async () => {
    await using f = await fixture()
    const oldDir = join(f.root, 'vault-old')
    const nested = join(oldDir, 'src')
    const newDir = join(f.root, 'vault-new')
    const independent = join(f.root, 'independent-checkout')
    await mkdir(nested, { recursive: true })
    await mkdir(newDir)
    await mkdir(independent)

    const ws = await f.ctx.workspaceRegistry.create(oldDir)
    const parent = await f.harness.create(brandString<SessionId>('s-parent'), {}, { cwd: oldDir })
    f.stored.push(parent.session.header)
    await ws.attachSession(parent.session.id)

    const { agent: child } = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('s-child'),
      meta: { cwd: oldDir, parentSession: parent.session.id, origin: 'subagent' },
    })
    await f.ctx.workingDirectory.set(child, nested)

    const { agent: outsider } = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('s-outsider'),
      meta: { cwd: oldDir, parentSession: parent.session.id, origin: 'subagent' },
    })
    await f.ctx.workingDirectory.set(outsider, independent)

    await f.ctx.workspaceRegistry.relocate(ws.id, newDir)
    await mkdir(nested, { recursive: true })

    await expect(f.ctx.workingDirectory.resolveDirectory(child.session.header, nested))
      .rejects.toMatchObject({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    await expect(f.ctx.workingDirectory.ensure(child))
      .rejects.toMatchObject({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    await expect(f.ctx.workingDirectory.resolveDirectory(outsider.session.header, independent)).resolves.toBe(independent)
    await expect(f.ctx.workingDirectory.ensure(outsider)).resolves.toBe(independent)

    await rm(independent, { recursive: true })
    await expect(f.ctx.workingDirectory.ensure(outsider))
      .rejects.toMatchObject({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })

    const { agent: orphan } = await f.ctx.agents.create({
      sessionId: brandString<SessionId>('s-orphan-child'),
      meta: { cwd: nested, parentSession: brandString<SessionId>('s-missing-parent'), origin: 'subagent' },
    })
    await expect(f.ctx.workingDirectory.resolveDirectory(orphan.session.header, nested)).resolves.toBe(nested)
  })

  it('uses un-relocated owning workspace from recover default when current and header cwd differ', async () => {
    await using f = await fixture()
    const wsDir = join(f.root, 'ws-owned')
    await mkdir(wsDir)
    const ws = await f.ctx.workspaceRegistry.create(wsDir)
    const agent = await f.harness.create(brandString<SessionId>('s-owned'), {}, { cwd: wsDir })
    f.stored.push(agent.session.header)
    await ws.attachSession(agent.session.id)
    // Remove wsDir so neither current nor project exists, exercising the non-relocated default recover lookup.
    await rm(wsDir, { recursive: true })
    await expect(f.ctx.workingDirectory.ensure(agent))
      .rejects.toMatchObject({ name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_UNAVAILABLE' })
  })
})
