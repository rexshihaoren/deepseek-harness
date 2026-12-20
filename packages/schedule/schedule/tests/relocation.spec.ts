import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, vi } from 'vitest'
import { createAfterScheduleRecord } from '../src/domain.ts'
import type { ScheduleId } from '../src/types.ts'
import { ScheduleRuntime } from '../src/runtime.ts'
import type { ScheduleTask } from '../src/storage.ts'
import { agentFor, boundTask, harness } from './harness.ts'

describe('Schedule Workspace relocation tracking', () => {
  it('rewrites stored new and new_once task creation paths when a Workspace relocates', async () => {
    const h = await harness()
    try {
      const existing = await agentFor(h.ctx, 'sched-existing')
      const createdNew = await h.service.create({
        title: 'Nightly report',
        prompt: 'summarize changes',
        timing: { kind: 'after', after_seconds: 3600 },
        target: { kind: 'new', create: { cwd: '/old/vault' } },
      })
      const createdNoCwd = await h.service.create({
        title: 'Default report',
        prompt: 'no cwd',
        timing: { kind: 'after', after_seconds: 3600 },
        target: { kind: 'new', create: {} },
      })
      const createdOther = await h.service.create({
        title: 'Other project',
        prompt: 'untouched',
        timing: { kind: 'after', after_seconds: 3600 },
        target: { kind: 'new', create: { cwd: '/other/project' } },
      })
      const createdSession = await h.service.create({
        title: 'Session reminder',
        prompt: 'ping',
        timing: { kind: 'after', after_seconds: 3600 },
        target: { kind: 'session', sessionId: existing.id },
      })

      // Empty event is a no-op; a relocation whose previousPath === path is also skipped.
      await h.ctx.parallel('workspace/relocated', [])
      await h.ctx.parallel('workspace/relocated', [{
        workspaceId: brandString<WorkspaceId>('ws-same'),
        previousPath: '/other/project',
        path: '/other/project',
      }])

      await h.ctx.parallel('workspace/relocated', [{
        workspaceId: brandString<WorkspaceId>('ws-1'),
        previousPath: '/old/vault',
        path: '/new/vault',
      }])

      expect(await h.service.view({ id: createdNew.id })).toMatchObject({ target: { kind: 'new', create: { cwd: '/new/vault' } } })
      expect(await h.service.view({ id: createdNoCwd.id })).toMatchObject({ target: { kind: 'new', create: {} } })
      expect(await h.service.view({ id: createdOther.id })).toMatchObject({ target: { kind: 'new', create: { cwd: '/other/project' } } })
      expect(await h.service.view({ id: createdSession.id })).toMatchObject({ target: { kind: 'session', sessionId: existing.id } })
    } finally {
      await h.ctx.fiber.dispose()
    }
  })

  it('follows a uniquely displaced Workspace at delivery time and leaves owned or ambiguous paths unchanged', async () => {
    const h = await harness()
    try {
      const createdCwds: Array<string | undefined> = []
      const attachedTo: string[] = []
      const createdIds = new Set<SessionId>()
      const liveAgent = await agentFor(h.ctx, 'sched-target')
      h.ctx.provide('workspaceRegistry', {
        list: () => [
          { id: 'ws-reloc', path: '/new/vault', previousPaths: ['/old/vault'], sessionIds: [] },
          { id: 'ws-current', path: '/owned/dir', previousPaths: [], sessionIds: [] },
          { id: 'ws-amb1', path: '/amb-1', previousPaths: ['/shared-old'], sessionIds: [] },
          { id: 'ws-amb2', path: '/amb-2', previousPaths: ['/shared-old'], sessionIds: [] },
        ],
        archivedSessionIds: [],
        resolveByPath: async (path: string) => ({
          attachSession: async () => { attachedTo.push(path) },
        }),
      } as never)

      const controller = {
        create: vi.fn(async (req: { sessionId: SessionId; cwd?: string }) => {
          createdIds.add(req.sessionId)
          createdCwds.push(req.cwd)
          return { sessionId: req.sessionId }
        }),
        resolveAgent: async (sessionId: SessionId) => {
          if (!createdIds.has(sessionId)) {
            throw new RemoteError('session/not-found', 'not created yet', { sessionId })
          }
          return { agent: liveAgent }
        },
      }

      const runOne = async (id: string, cwd: string | undefined) => {
        const record = createAfterScheduleRecord(brandString<ScheduleId>(id), 'Run', 1, Date.now() - 2000, 'Run')
        const task: ScheduleTask = {
          ...boundTask(liveAgent.id, record),
          target: {
            kind: 'new_once',
            sessionId: brandString<SessionId>(`new-${id}`),
            create: cwd === undefined ? {} : { cwd },
          },
        }
        const tasks = [task]
        const runtime = new ScheduleRuntime(
          h.ctx,
          () => tasks,
          work => work(),
          async (next) => { tasks[0] = next },
          () => {},
          { retention: { days: 30, records: 200 }, newSessionIntervalMs: 60_000 },
          async sessionId => (await controller.resolveAgent(sessionId)).agent,
          () => controller as never,
        )
        runtime.requestDrive()
        await vi.waitFor(() => { expect(tasks[0]?.status).toBe('ended') })
        await runtime.dispose()
      }

      await runOne('relocated', '/old/vault')
      await runOne('owned', '/owned/dir')
      await runOne('ambiguous', '/shared-old')
      await runOne('nocwd', undefined)

      expect(createdCwds).toEqual(['/new/vault', '/owned/dir', '/shared-old', undefined])
      expect(attachedTo).toEqual(['/new/vault', '/owned/dir', '/shared-old'])
    } finally {
      await h.ctx.fiber.dispose()
    }
  })
})
