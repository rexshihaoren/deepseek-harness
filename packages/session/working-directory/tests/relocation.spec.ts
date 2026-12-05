import { mkdir, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { fixture } from './fixture.ts'

type Fixture = Awaited<ReturnType<typeof fixture>>

function account(f: Fixture, workspace: Pick<Workspace, 'path' | 'previousPaths' | 'sessionIds'>) {
  f.ctx.provide('workspaceRegistry', { list: () => [workspace] } as never)
}

describe('directory selection after Workspace relocation', () => {
  it.each([
    { header: 'first', recorded: 'first' },
    { header: 'first', recorded: 'middle' },
    { header: 'current', recorded: 'first' },
    { header: 'current', recorded: 'alias' },
    { header: 'alias', recorded: undefined },
    { header: 'retargeted', recorded: undefined },
  ] as const)('selects the current root for header=$header and recorded=$recorded without rewriting history on a read', async ({ header, recorded }) => {
    await using f = await fixture()
    const first = join(f.root, 'first')
    const middle = join(f.root, 'middle')
    const current = join(f.root, 'current')
    const alias = join(f.root, 'first-link')
    const retargeted = join(f.root, 'retargeted-header')
    for (const root of [first, middle, current]) await mkdir(root)
    await symlink(first, alias, 'junction')
    const elsewhere = join(f.root, 'elsewhere')
    await mkdir(elsewhere)
    await symlink(elsewhere, retargeted, 'junction')
    const paths = { first, middle, current, alias, retargeted }
    const agent = await f.harness.create(brandString<SessionId>('relocated'), {}, { cwd: paths[header] })
    if (recorded !== undefined) agent.session.append('workspace-root/change', { cwd: paths[recorded] })
    account(f, { path: current, previousPaths: [first, middle], sessionIds: [agent.session.id] })
    const before = agent.session.snapshotEvents()
    const prior = paths[recorded ?? header]

    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header, recorded === undefined ? null : paths[recorded]))
      .resolves.toBe(current)
    expect(agent.session.snapshotEvents()).toEqual(before)
    expect(f.ctx.workingDirectory.get(agent.session)).toBe(prior)

    const prompt = await f.ctx.systemPrompt.assemble({ agent, scope: agent })
    expect(renderContextSnapshot(prompt)).toContain(`Current working directory: ${JSON.stringify(current)}.`)
    expect(f.ctx.workingDirectory.get(agent.session)).toBe(current)
    await expect(f.ctx.workingDirectory.ensure(agent)).resolves.toBe(current)
    expect(agent.session.header.cwd).toBe(paths[header])
    expect(agent.session.snapshotEvents().slice(before.length).filter(event => event.type === 'workspace-root/change').map(event => event.data))
      .toEqual([{ cwd: current }])
    expect(f.harness.claim(agent, 'next-step', 1)).toEqual([expect.objectContaining({
      content: [{ type: 'text', text: `The working directory changed from ${JSON.stringify(prior)} to ${JSON.stringify(current)}.` }],
    })])
  })

  it('keeps an independent worktree below the former root until it disappears', async () => {
    await using f = await fixture()
    const current = join(f.root, 'current-project')
    const override = join(f.root, '.worktrees', 'topic')
    await mkdir(current)
    await mkdir(override, { recursive: true })
    const { session } = f.agent
    session.append('workspace-root/change', { cwd: override })
    account(f, { path: current, previousPaths: [f.root], sessionIds: [session.id] })
    const before = session.snapshotEvents()
    const directories = f.ctx.workingDirectory
    await expect(directories.resolveDirectory(session.header, override)).resolves.toBe(override)
    await expect(directories.ensure(f.agent)).resolves.toBe(override)
    expect(session.snapshotEvents()).toEqual(before)

    await rm(override, { recursive: true })
    await expect(directories.resolveDirectory(session.header, override)).resolves.toBe(current)
    expect(session.snapshotEvents()).toEqual(before)
    await expect(directories.ensure(f.agent)).resolves.toBe(current)
    expect(directories.get(session)).toBe(current)
  })

  it('never restores a former project or its alias when the relocated root disappears', async () => {
    await using f = await fixture()
    const former = join(f.root, 'former')
    const current = join(f.root, 'absent')
    const alias = join(f.root, 'link-to-former-root')
    await mkdir(former)
    await symlink(former, alias, 'junction')
    const agent = await f.harness.create(brandString<SessionId>('missing-root'), {}, { cwd: former })
    const { session } = agent
    const before = session.snapshotEvents()
    account(f, { path: current, previousPaths: [former], sessionIds: [session.id] })
    f.ctx.on('working-directory/recover', async (_request, next) => [former, alias, ...await next()])

    await expect(f.ctx.workingDirectory.resolveDirectory(session.header)).resolves.toBe(current)
    await expect(f.ctx.workingDirectory.ensure(agent)).rejects.toMatchObject({ code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    expect(session.snapshotEvents()).toEqual(before)
    expect(f.harness.claim(agent, 'next-step', 1)).toEqual([])

    const stray = await f.harness.create(brandString<SessionId>('unrelated'), {}, { cwd: former })
    await expect(f.ctx.workingDirectory.resolveDirectory(stray.session.header)).resolves.toBe(former)
    await expect(f.ctx.workingDirectory.ensure(stray)).resolves.toBe(former)
  })

  it('refuses a relocated root replaced by a link back to its former project', async () => {
    await using f = await fixture()
    const former = join(f.root, 'former')
    const current = join(f.root, 'current')
    await mkdir(former)
    await symlink(former, current, 'junction')
    const agent = await f.harness.create(brandString<SessionId>('redirected-root'), {}, { cwd: current })
    account(f, { path: current, previousPaths: [former], sessionIds: [agent.session.id] })
    const before = agent.session.snapshotEvents()
    await expect(f.ctx.workingDirectory.resolveDirectory(agent.session.header)).rejects.toMatchObject({ code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    await expect(f.ctx.workingDirectory.ensure(agent)).rejects.toMatchObject({ code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    expect(agent.session.snapshotEvents()).toEqual(before)
  })
})

describe.each(['ensure', 'resolveDirectory'] as const)('%s directory probes', (entry) => {
  function choose(f: Fixture, signal?: AbortSignal) {
    const directories = f.ctx.workingDirectory
    return entry === 'ensure'
      ? directories.ensure(f.agent, signal)
      : directories.resolveDirectory(f.agent.session.header, directories.get(f.agent.session), signal)
  }

  it.each(['resolve', 'stat'] as const)('advances on typed absence from %s but propagates operational failures unchanged', async (method) => {
    await using f = await fixture()
    const override = join(f.root, 'worktree')
    await mkdir(override)
    f.agent.session.append('workspace-root/change', { cwd: override })
    const before = f.agent.session.snapshotEvents()
    const denied = new FsError('directory probe denied', 'FS_PERMISSION_DENIED')
    const probe = vi.spyOn(f.ctx.fs, method)
    probe.mockRejectedValueOnce(denied)
    await expect(choose(f)).rejects.toBe(denied)
    expect(probe).toHaveBeenCalledOnce()
    expect(f.agent.session.snapshotEvents()).toEqual(before)

    probe.mockRejectedValueOnce(new FsError('directory disappeared', 'FS_NOT_FOUND'))
    await expect(choose(f)).resolves.toBe(f.root)
    if (entry === 'resolveDirectory') expect(f.agent.session.snapshotEvents()).toEqual(before)
  })

  it('propagates cancellation when a recovery listener returns no candidates', async () => {
    await using f = await fixture()
    const controller = new AbortController()
    const reason = new Error('stop recovering')
    await rm(f.root, { recursive: true })
    f.ctx.on('working-directory/recover', async (_request, next) => {
      const candidates = await next()
      controller.abort(reason)
      return candidates
    })
    const before = f.agent.session.snapshotEvents()
    await expect(choose(f, controller.signal)).rejects.toBe(reason)
    expect(f.agent.session.snapshotEvents()).toEqual(before)
  })
})
