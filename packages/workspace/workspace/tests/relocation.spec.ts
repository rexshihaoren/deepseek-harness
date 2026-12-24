import { brandString } from '@deepseek-ai/dsh-brand'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage, { type StorageBackend } from '@deepseek-ai/dsh-storage'
import { defineDomain, DomainFacility, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceRevision, SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import WorkspaceRegistry, {
  type WorkspaceDomainState,
  WorkspaceId,
  type WorkspaceRecord,
  type WorkspaceRelocatedEvent,
  workspaceDomainState,
  workspaceRecord,
  WorkspaceInvalidPathError,
  WorkspaceNotFoundError,
  WorkspacePathConflictError,
} from '../src/index.ts'
import * as workspacePaths from '../src/paths.ts'

const tempRoots: string[] = []

afterEach(async () => {
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop() as string, { recursive: true, force: true })
  }
})

async function makeTempRoot(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ws-relocate-')))
  tempRoots.push(dir)
  return dir
}

async function makeDir(root: string, name: string): Promise<string> {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  return await realpath(dir)
}

const header = (id: string, cwd?: string, createdAt = 0): SessionHeader => ({
  version: SESSION_FORMAT_VERSION,
  id: brandString<SessionId>(id),
  createdAt,
  isSeeded: false,
  ...(cwd === undefined ? {} : { cwd }),
})

function failingWriteBackend(
  pool: MemoryMediaPool,
  shouldFail: (call: number, key: string) => Error | undefined,
): StorageBackend {
  const inner = new MemoryStorageBackend(pool)
  let putCalls = 0
  return {
    close: () => inner.close(),
    kv: {
      open: async (descriptor) => {
        const unit = await inner.kv.open(descriptor)
        return {
          loadAll: () => unit.loadAll(),
          putRecord: async (table, key, value) => {
            putCalls += 1
            const failure = shouldFail(putCalls, key)
            if (failure !== undefined) throw failure
            await unit.putRecord(table, key, value)
          },
          deleteRecord: (table, key) => unit.deleteRecord(table, key),
          deleteRecords: (table, keys) => unit.deleteRecords(table, keys),
          setGlobal: value => unit.setGlobal(value),
          close: () => unit.close(),
        }
      },
    },
  }
}

interface HarnessOptions {
  pool?: MemoryMediaPool
  sessions?: SessionHeader[]
  liveSessions?: SessionHeader[]
  backend?: StorageBackend
}

async function boot(options: HarnessOptions = {}) {
  const pool = options.pool ?? new MemoryMediaPool()
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', options.backend ?? new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)

  let stored = options.sessions ?? []
  const list = vi.fn(async (): Promise<SessionPersistenceSnapshot[]> =>
    stored.map(meta => ({ header: meta, revision: brandString<SessionPersistenceRevision>(`rev-${meta.id}`) })))
  ctx.provide('sessionPersistence', {
    list,
    open: () => { throw new Error('event bodies must not be opened') },
    stat: () => { throw new Error('per-session stat must not be needed') },
  } as never)

  const live = new Map((options.liveSessions ?? []).map(meta => [meta.id, { header: meta }]))
  ctx.provide('sessions', {
    get: (id: SessionId) => live.get(id),
    list: () => [...live.values()],
  } as never)

  await ctx.plugin(WorkspaceRegistry)
  onTestFinished(() => ctx.fiber.dispose())
  return {
    ctx,
    pool,
    registry: ctx.workspaceRegistry,
    setStored: (next: SessionHeader[]) => { stored = next },
    addLive: (meta: SessionHeader) => { live.set(meta.id, { header: meta }) },
    removeLive: (id: SessionId) => { live.delete(id) },
    list,
  }
}

function seedV2Pool(
  entries: readonly [WorkspaceId, Omit<WorkspaceRecord, 'previousPaths'>][],
  state: WorkspaceDomainState,
  version = 2,
): MemoryMediaPool {
  const pool = new MemoryMediaPool()
  pool.versions.set('workspace', version)
  pool.media.set('workspace', {
    tables: new Map([['workspaces', new Map<string, unknown>(entries)]]),
    global: state,
  })
  return pool
}

describe('WorkspaceRegistry.relocate', () => {
  it('moves a workspace, retains previousPaths across restart and recreated old root, and emits workspace/relocated', async () => {
    const root = await makeTempRoot()
    const oldDir = await makeDir(root, 'vault-old')
    const newDir = await makeDir(root, 'vault-new')
    const s1 = header('s-main', oldDir, 10)

    const h1 = await boot({ sessions: [s1] })
    const ws = h1.registry.list()[0]!
    expect(ws.path).toBe(oldDir)
    expect(ws.previousPaths).toEqual([])
    expect(ws.sessionIds).toEqual([s1.id])

    const relocatedEvents: WorkspaceRelocatedEvent[][] = []
    h1.ctx.on('workspace/relocated', (changes) => { relocatedEvents.push([...changes]) })

    await rename(oldDir, join(root, 'vault-moved-away'))
    const relocated = await h1.registry.relocate(ws.id, newDir)
    expect(relocated.path).toBe(newDir)
    expect(relocated.previousPaths).toEqual([oldDir])
    expect(relocated.sessionIds).toEqual([s1.id])
    expect(relocatedEvents).toEqual([[{ workspaceId: ws.id, previousPath: oldDir, path: newDir }]])

    // Recreate the old path as a regular file and as a fresh directory; accounted member stays owned.
    await writeFile(oldDir, 'not-a-dir')
    await h1.ctx.fiber.dispose()

    const h2 = await boot({ pool: h1.pool, sessions: [s1] })
    const afterFile = h2.registry.get(ws.id)!
    expect(afterFile.path).toBe(newDir)
    expect(afterFile.previousPaths).toEqual([oldDir])
    expect(afterFile.sessionIds).toEqual([s1.id])

    await rm(oldDir)
    await makeDir(root, 'vault-old')
    const h3 = await boot({ pool: h1.pool, sessions: [s1] })
    const afterDir = h3.registry.get(ws.id)!
    expect(afterDir.sessionIds).toEqual([s1.id])

    // Creating a second workspace at the vacated old path cannot attach the already-owned session.
    const second = await h3.registry.create(oldDir)
    expect(second.id).not.toBe(ws.id)
    await expect(second.attachSession(s1.id)).rejects.toThrow(/already accounted by workspace/)

    // Relocating to the same canonical path is a no-op and emits nothing.
    const eventsAfterNoop: WorkspaceRelocatedEvent[][] = []
    h3.ctx.on('workspace/relocated', (changes) => { eventsAfterNoop.push([...changes]) })
    await h3.registry.relocate(ws.id, newDir)
    expect(eventsAfterNoop).toEqual([])

    // Relocating back to oldDir is blocked while `second` owns oldDir; deleting `second` frees it
    // and removes `oldDir` from `previousPaths` when `ws` moves back there.
    await expect(h3.registry.relocate(ws.id, oldDir)).rejects.toBeInstanceOf(WorkspacePathConflictError)
    await h3.registry.delete(second.id)
    await h3.registry.relocate(ws.id, oldDir)
    expect(h3.registry.get(ws.id)!.path).toBe(oldDir)
    expect(h3.registry.get(ws.id)!.previousPaths).toEqual([newDir])
  })

  it('rejects unknown ids, invalid destinations, path collisions, deleted workspaces, and operational faults without losing membership', async () => {
    const root = await makeTempRoot()
    const dirA = await makeDir(root, 'a')
    const dirB = await makeDir(root, 'b')
    const dirC = await makeDir(root, 'c')
    const sA = header('s-a', dirA, 10)
    const sUncached = header('s-uncached', dirA, 20)

    const h = await boot({ sessions: [sA] })
    const wsA = h.registry.list()[0]!
    const wsB = await h.registry.create(dirB)

    await expect(h.registry.relocate(brandString<WorkspaceId>('unknown'), dirC))
      .rejects.toBeInstanceOf(WorkspaceNotFoundError)
    await expect(h.registry.relocate(wsA.id, join(root, 'missing')))
      .rejects.toBeInstanceOf(WorkspaceInvalidPathError)
    await expect(h.registry.relocate(wsA.id, dirB))
      .rejects.toMatchObject({ name: 'WorkspacePathConflictError', workspaceId: wsA.id, path: dirB, ownerId: wsB.id })

    // Operational failure during staged header inspection aborts without pruning membership.
    h.setStored([sA, sUncached])
    await wsA.attachSession(sUncached.id)
    const eio = Object.assign(new Error('disk offline'), { code: 'EIO' })
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockRejectedValueOnce(eio)
    onTestFinished(() => { spy.mockRestore() })
    await expect(h.registry.relocate(wsA.id, dirC)).rejects.toBe(eio)
    expect(wsA.path).toBe(dirA)
    expect(wsA.sessionIds).toContain(sA.id)
    expect(wsA.sessionIds).toContain(sUncached.id)

    // Deleting a workspace rejects subsequent entity mutations.
    await h.registry.delete(wsB.id)
    await expect(wsB.setTitle('late')).rejects.toThrow(/no longer registered/)
  })

  it('refreshes uncached persisted headers during relocate and prunes absent or cwd-less accounts', async () => {
    const root = await makeTempRoot()
    const oldDir = await makeDir(root, 'uncached-old')
    const newDir = await makeDir(root, 'uncached-new')
    const wsId = WorkspaceId('ws-uncached')
    const sStored = header('s-stored-later', oldDir, 10)
    const sNoCwd = header('s-no-cwd', undefined, 20)
    const sGone = brandString<SessionId>('s-vanished')
    const pool = seedV2Pool([[wsId, {
      path: oldDir,
      title: 'uncached-old',
      sessionIds: [sStored.id, sNoCwd.id, sGone],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }]], {
      initialized: true,
      workspaceIds: [wsId],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    }, 3)

    // Boot with empty persistence so none of the three ids are indexed yet.
    const h = await boot({ pool, sessions: [] })
    // Later persistence holds sStored and sNoCwd, while sGone is absent.
    h.setStored([sStored, sNoCwd])
    const relocated = await h.registry.relocate(wsId, newDir)
    expect(relocated.path).toBe(newDir)
    expect(relocated.sessionIds).toEqual([sStored.id])
  })

  it('logs relocation listener failures without undoing the durable move', async () => {
    const root = await makeTempRoot()
    const dirA = await makeDir(root, 'listen-a')
    const dirB = await makeDir(root, 'listen-b')
    const h = await boot()
    const ws = await h.registry.create(dirA)
    const warn = vi.spyOn(h.ctx.logger, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warn.mockRestore() })
    h.ctx.on('workspace/relocated', () => { throw new Error('listener boom') })

    await h.registry.relocate(ws.id, dirB)
    expect(ws.path).toBe(dirB)
    expect(warn).toHaveBeenCalled()
  })

  it('preserves defaultWorkspaceId across relocation so initializeDefault reuses the relocated workspace', async () => {
    const root = await makeTempRoot()
    const defaultDir = join(root, 'Workspace')
    const relocatedDir = await makeDir(root, 'MovedWorkspace')

    const h = await boot()
    const first = await h.registry.initializeDefault(() => Promise.resolve(defaultDir))
    expect(first).toBeDefined()
    await h.registry.relocate(first!.id, relocatedDir)
    expect(first!.path).toBe(relocatedDir)

    // Subsequent initializeDefault returns the relocated entity and never rewrites the old path.
    const resolveDir = vi.fn(() => Promise.resolve(defaultDir))
    const again = await h.registry.initializeDefault(resolveDir)
    expect(again?.id).toBe(first!.id)
    expect(again?.path).toBe(relocatedDir)
    expect(resolveDir).not.toHaveBeenCalled()
  })

  it('adopts canonical path when a workspace directory was replaced by a symlink or junction (#11084)', async () => {
    const root = await makeTempRoot()
    const originalDir = await makeDir(root, 'drive-d-proj')
    const targetDir = await makeDir(root, 'drive-g-proj')
    const oldSession = header('old-session', originalDir, 10)
    const newSession = header('new-session', originalDir, 20)

    const h = await boot({ sessions: [oldSession] })
    const ws = h.registry.list()[0]!
    expect(ws.path).toBe(originalDir)

    // Replace the old directory with a symlink pointing to targetDir (simulating cross-volume junction).
    await rm(originalDir, { recursive: true })
    await symlink(targetDir, originalDir, 'dir')

    const relocatedEvents: WorkspaceRelocatedEvent[][] = []
    h.ctx.on('workspace/relocated', (changes) => { relocatedEvents.push([...changes]) })
    h.addLive(newSession)

    await ws.attachSession(newSession.id)
    expect(ws.path).toBe(targetDir)
    expect(ws.previousPaths).toEqual([originalDir])
    expect(ws.sessionIds).toEqual([newSession.id, oldSession.id])
    expect(relocatedEvents).toEqual([[{ workspaceId: ws.id, previousPath: originalDir, path: targetDir }]])

    // When another workspace already owns targetDir, symlink adoption refuses instead of colliding.
    const linkDir2 = await makeDir(root, 'other-old')
    const ws2 = await h.registry.create(linkDir2)
    await rm(linkDir2, { recursive: true })
    await symlink(targetDir, linkDir2, 'dir')
    const conflictingSession = header('conflict-session', linkDir2, 30)
    h.addLive(conflictingSession)
    await expect(ws2.attachSession(conflictingSession.id)).rejects.toThrow(/its cwd resolves to/)
    expect(ws2.path).toBe(linkDir2)

    // When record.path is gone (ENOENT), attach rejects cleanly without adopting.
    const goneDir = await makeDir(root, 'gone-rec-dir')
    const wsGone = await h.registry.create(goneDir)
    await rm(goneDir, { recursive: true })
    const sOther = header('s-other', targetDir, 35)
    h.addLive(sOther)
    await expect(wsGone.attachSession(sOther.id)).rejects.toThrow(/its cwd resolves to/)

    // Operational error resolving record.path during attach propagates instead of silently masking.
    const brokenDir = await makeDir(root, 'op-err-dir')
    const ws3 = await h.registry.create(brokenDir)
    const s3 = header('s3', targetDir, 40)
    h.addLive(s3)
    const permErr = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const realNorm = workspacePaths.realpathNormalize
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockImplementation(async (p) => {
      if (p === brokenDir) throw permErr
      return await realNorm(p)
    })
    onTestFinished(() => { spy.mockRestore() })
    await expect(ws3.attachSession(s3.id)).rejects.toBe(permErr)
  })
})

describe('WorkspaceRegistry.relocateBatch', () => {
  it('relocates multiple sibling workspaces and supports swaps atomically', async () => {
    const root = await makeTempRoot()
    const oldParent = await makeDir(root, 'old-parent')
    const newParent = await makeDir(root, 'new-parent')
    const oldA = await makeDir(oldParent, 'alpha')
    const oldB = await makeDir(oldParent, 'beta')
    const newA = await makeDir(newParent, 'alpha')
    const newB = await makeDir(newParent, 'beta')
    const sA = header('batch-s-a', oldA, 10)
    const sB = header('batch-s-b', oldB, 20)

    const h = await boot({ sessions: [sA, sB] })
    const wsA = h.registry.list().find(w => w.path === oldA)!
    const wsB = h.registry.list().find(w => w.path === oldB)!

    expect(await h.registry.relocateBatch([])).toEqual([])

    const events: WorkspaceRelocatedEvent[][] = []
    h.ctx.on('workspace/relocated', (changes) => { events.push([...changes]) })

    const moved = await h.registry.relocateBatch([
      { id: wsA.id, path: newA },
      { id: wsB.id, path: newB },
    ])
    expect(moved.map(w => w.path)).toEqual([newA, newB])
    expect(wsA.previousPaths).toEqual([oldA])
    expect(wsB.previousPaths).toEqual([oldB])
    expect(wsA.sessionIds).toEqual([sA.id])
    expect(wsB.sessionIds).toEqual([sB.id])
    expect(events).toEqual([[
      { workspaceId: wsA.id, previousPath: oldA, path: newA },
      { workspaceId: wsB.id, previousPath: oldB, path: newB },
    ]])

    // Swap paths in one batch (A <-> B) without spurious self-collision.
    const swapped = await h.registry.relocateBatch([
      { id: wsA.id, path: newB },
      { id: wsB.id, path: newA },
    ])
    expect(swapped.map(w => w.path)).toEqual([newB, newA])

    // No-op batch emits nothing.
    const noopCount = events.length
    await h.registry.relocateBatch([{ id: wsA.id, path: newB }])
    expect(events.length).toBe(noopCount)
  })

  it('rejects duplicate ids, unknown ids, duplicate targets, and untouched collisions before writing anything', async () => {
    const root = await makeTempRoot()
    const d1 = await makeDir(root, 'd1')
    const d2 = await makeDir(root, 'd2')
    const d3 = await makeDir(root, 'd3')
    const d4 = await makeDir(root, 'd4')

    const h = await boot()
    const w1 = await h.registry.create(d1)
    const w2 = await h.registry.create(d2)
    const w3 = await h.registry.create(d3)

    await expect(h.registry.relocateBatch([
      { id: w1.id, path: d4 },
      { id: w1.id, path: d4 },
    ])).rejects.toThrow(/more than once/)

    await expect(h.registry.relocateBatch([
      { id: brandString<WorkspaceId>('nope'), path: d4 },
    ])).rejects.toBeInstanceOf(WorkspaceNotFoundError)

    await expect(h.registry.relocateBatch([
      { id: w1.id, path: d4 },
      { id: w2.id, path: d4 },
    ])).rejects.toMatchObject({ name: 'WorkspacePathConflictError', workspaceId: w2.id, path: d4, ownerId: w1.id })

    await expect(h.registry.relocateBatch([
      { id: w1.id, path: d3 },
    ])).rejects.toMatchObject({ name: 'WorkspacePathConflictError', workspaceId: w1.id, path: d3, ownerId: w3.id })

    expect(w1.path).toBe(d1)
    expect(w2.path).toBe(d2)
    expect(w3.path).toBe(d3)
  })

  it('rolls back already-written records when a later batch write fails, and surfaces AggregateError if rollback fails', async () => {
    const root = await makeTempRoot()
    const d1 = await makeDir(root, 'rb-1')
    const d2 = await makeDir(root, 'rb-2')
    const t1 = await makeDir(root, 'rb-t1')
    const t2 = await makeDir(root, 'rb-t2')

    const pool = new MemoryMediaPool()
    let failMode: 'none' | 'second' | 'second-and-rollback' = 'none'
    let batchPuts = 0
    const backend = failingWriteBackend(pool, () => {
      if (failMode === 'none') return undefined
      batchPuts += 1
      if (failMode === 'second' && batchPuts === 2) return new Error('write 2 failed')
      if (failMode === 'second-and-rollback' && batchPuts >= 2) return new Error(`write ${batchPuts} failed`)
      return undefined
    })

    const h = await boot({ pool, backend })
    const w1 = await h.registry.create(d1)
    const w2 = await h.registry.create(d2)

    failMode = 'second'
    batchPuts = 0
    await expect(h.registry.relocateBatch([
      { id: w1.id, path: t1 },
      { id: w2.id, path: t2 },
    ])).rejects.toThrow('write 2 failed')
    expect(w1.path).toBe(d1)
    expect(w2.path).toBe(d2)
    expect(w1.previousPaths).toEqual([])
    expect((pool.media.get('workspace')!.tables.get('workspaces')!.get(w1.id) as WorkspaceRecord).path).toBe(d1)

    failMode = 'second-and-rollback'
    batchPuts = 0
    await expect(h.registry.relocateBatch([
      { id: w1.id, path: t1 },
      { id: w2.id, path: t2 },
    ])).rejects.toBeInstanceOf(AggregateError)
  })
})

describe('workspace domain v2 -> v3 compatibility', () => {
  it('reads v2 records without rewriting, stamps v3 on write, and causes a v2-only reader to refuse v3', async () => {
    const root = await makeTempRoot()
    const oldDir = await makeDir(root, 'compat-old')
    const newDir = await makeDir(root, 'compat-new')
    const id = brandString<WorkspaceId>('ws-v2')
    const s = header('s-v2', oldDir, 10)
    const pool = seedV2Pool([[id, {
      path: oldDir,
      title: 'compat-old',
      sessionIds: [s.id],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }]], {
      initialized: true,
      workspaceIds: [id],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    }, 2)

    const h = await boot({ pool, sessions: [s] })
    expect(pool.versions.get('workspace')).toBe(2)
    expect(h.registry.get(id)?.path).toBe(oldDir)
    expect(h.registry.get(id)?.previousPaths).toEqual([])
    expect(h.registry.get(id)?.sessionIds).toEqual([s.id])

    // First write upgrades stamp to v3 and persists previousPaths.
    await h.registry.relocate(id, newDir)
    expect(pool.versions.get('workspace')).toBe(3)
    await h.ctx.fiber.dispose()

    // An older v2-only reader refuses the v3 unit instead of stripping previousPaths.
    const oldReaderCtx = new Context()
    await oldReaderCtx.plugin(Storage)
    oldReaderCtx.storage.backend.register('memory', new MemoryStorageBackend(pool))
    const facility = new DomainFacility(oldReaderCtx, { backend: 'memory', routes: {} })
    const v2Spec = defineDomain({
      name: 'workspace',
      version: 2,
      global: {
        schema: workspaceDomainState,
        initial: { initialized: false, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
      },
      tables: { workspaces: domainTable<WorkspaceId, WorkspaceRecord>(workspaceRecord) },
    })
    await expect(facility.open(v2Spec)).rejects.toMatchObject({ code: 'version-mismatch' })
    await oldReaderCtx.fiber.dispose()
  })
})
