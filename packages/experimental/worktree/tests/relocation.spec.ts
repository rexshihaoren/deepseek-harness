import { mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { announcedAgent, git, harness, repository } from './harness.ts'

describe('worktree checkout recovery after Workspace relocation', () => {
  it('returns to the relocated Workspace root on exit and restores relocated checkouts', async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'dsh-wt-reloc-')))
    const oldRepo = await repository(parent)
    const newRepo = join(parent, 'moved-repo')
    const ctx = await harness(oldRepo, { directory: '.dsh-worktrees' })
    try {
      const agent = await announcedAgent(ctx, oldRepo, 'wt-reloc-session')
      const created = await ctx.worktrees.create(agent, { name: 'topic' })
      expect(created.repositoryRoot).toBe(oldRepo)
      expect(ctx.workingDirectory.get(agent.session)).toBe(created.path)

      // Move the repository (including its .dsh-worktrees checkout) to newRepo.
      await rename(oldRepo, newRepo)
      await git(newRepo, 'worktree', 'repair')
      const movedCheckout = join(newRepo, '.dsh-worktrees', 'topic')

      ctx.provide('workspaceRegistry', {
        list: () => [{
          id: 'ws-moved',
          path: newRepo,
          previousPaths: [oldRepo],
          sessionIds: [agent.session.id],
        }],
        archivedSessionIds: [],
      } as never)

      // Enter the relocated checkout path and exit: recordedWorktree rebases path & repositoryRoot,
      // returning the Session to newRepo rather than the stale oldRepo.
      await ctx.workingDirectory.set(agent, movedCheckout)
      const exited = await ctx.worktrees.exit(agent)
      expect(exited.repositoryRoot).toBe(newRepo)
      expect(exited.path).toBe(movedCheckout)
      expect(ctx.workingDirectory.get(agent.session)).toBe(newRepo)

      // Remove the relocated checkout directory and restore using the original pre-relocation record.
      await rm(movedCheckout, { recursive: true, force: true })
      const restored = await ctx.worktrees.restore(agent, created)
      expect(restored.path).toBe(movedCheckout)

      // A restore request with an out-of-tree path still keeps that path and fails pool validation.
      await expect(ctx.worktrees.restore(agent, {
        ...created,
        path: join(parent, 'outside-pool'),
      })).rejects.toMatchObject({ code: 'WORKTREE_INVALID_ARGUMENT' })
    } finally {
      await ctx.fiber.dispose()
      await rm(parent, { recursive: true, force: true })
    }
  })
})
