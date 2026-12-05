import { brandString } from '@deepseek-ai/dsh-brand'
import type { z } from 'zod'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import type { StorageBackend } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { DomainChanged } from '@deepseek-ai/dsh-storage-domain'
import SessionStore, { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import WorkspaceRegistry, {
  WorkspaceId as brandWorkspaceId,
  type WorkspaceId,
  type workspaceDomainState,
  WorkspaceMoveInvalidError,
  WorkspaceNotFoundError,
  WorkspaceOrderInvalidError,
  WorkspacePathConflictError,
} from '../src/index.ts'
import type { WorkspaceDomainState, WorkspaceRecord } from '../src/index.ts'
import { defaultWorkspaceTitle, fullyQualifiedWorkspacePath } from '../src/paths.ts'
import * as workspacePaths from '../src/paths.ts'

const DOMAIN_VERSION = 2

const header = (id: string, cwd?: string, createdAt = 0): SessionHeader => ({
  version: SESSION_FORMAT_VERSION,
  id: brandString<SessionId>(id),
  createdAt,
  isSeeded: false,
  ...(cwd === undefined ? {} : { cwd }),
})

interface HarnessOptions {
  pool?: MemoryMediaPool
  sessions?: SessionHeader[]
  liveSessions?: SessionHeader[]
  sessionStore?: boolean
  backend?: StorageBackend
}

/** Boot the real storage/domain/registry composition over controllable header-only peers. */
async function harness(options: HarnessOptions = {}) {
  const pool = options.pool ?? new MemoryMediaPool()
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', options.backend ?? new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)

  let listed = options.sessions ?? []
  const snapshot = (header: SessionHeader): SessionPersistenceSnapshot =>
    ({ header, revision: brandString<SessionPersistenceRevision>(`rev-${header.id}`) })
  const list = vi.fn(async (): Promise<SessionPersistenceSnapshot[]> => listed.map(snapshot))
  const open = vi.fn(() => { throw new Error('event bodies must not be opened') })
  const stat = vi.fn(async (id: SessionId): Promise<SessionPersistenceSnapshot | undefined> => {
    const header = listed.find(entry => entry.id === id)
    return header === undefined ? undefined : snapshot(header)
  })
  ctx.provide('sessionPersistence', { list, open, stat } as never)

  if (options.sessionStore === true) {
    await ctx.plugin(SessionStore)
  } else if (options.liveSessions !== undefined) {
    const live = new Map(options.liveSessions.map(meta => [meta.id, { header: meta }]))
    ctx.provide('sessions', {
      get: (id: SessionId) => live.get(id),
      list: () => [...live.values()],
    } as never)
  }

  const changes: DomainChanged[] = []
  ctx.on('domain/changed', (change) => { changes.push(change) })
  const fiber = await ctx.plugin(WorkspaceRegistry)
  const initChanges = [...changes]
  changes.length = 0
  return {
    ctx,
    fiber,
    pool,
    registry: ctx.workspaceRegistry,
    changes,
    initChanges,
    list,
    open,
    stat,
    setSessions: (headers: SessionHeader[]) => { listed = headers },
  }
}

/** Boot only the storage side, for dependency-pending and startup-failure cases. */
async function storageContext(pool: MemoryMediaPool, backend: StorageBackend = new MemoryStorageBackend(pool)) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', backend)
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  return ctx
}

/** Backend wrapper that injects one selected bootstrap write failure. */
function selectiveFailureBackend(
  pool: MemoryMediaPool,
  failure: { putAt?: number; deleteAt?: number; globalAt?: number | readonly number[] },
): StorageBackend {
  const inner = new MemoryStorageBackend(pool)
  let puts = 0
  let deletes = 0
  let globals = 0
  return {
    kv: {
      open: async (descriptor) => {
        const unit = await inner.kv.open(descriptor)
        return {
          loadAll: () => unit.loadAll(),
          putRecord: async (table, key, value) => {
            puts += 1
            if (puts === failure.putAt) throw new Error('selected bootstrap put failure')
            await unit.putRecord(table, key, value)
          },
          deleteRecord: async (table, key) => {
            deletes += 1
            if (deletes === failure.deleteAt) throw new Error('selected rollback delete failure')
            await unit.deleteRecord(table, key)
          },
          deleteRecords: (table, keys) => unit.deleteRecords(table, keys),
          setGlobal: async (value) => {
            globals += 1
            const failAt = Array.isArray(failure.globalAt) ? failure.globalAt : [failure.globalAt]
            if (failAt.includes(globals)) throw new Error('selected bootstrap marker failure')
            await unit.setGlobal(value)
          },
          close: () => unit.close(),
        }
      },
    },
    close: () => inner.close(),
  }
}

function record(path: string, sessionIds: string[], createdAt = '2026-07-24T00:00:00.000Z'): WorkspaceRecord {
  return {
    path,
    title: basename(path),
    sessionIds: sessionIds.map(brandString<SessionId>),
    createdAt,
    updatedAt: createdAt,
  }
}

/**
 * Media written before archivedSessionIds and pinnedSessionIds existed omit
 * the fields; keeping the fixtures in that shape continuously proves the
 * schema defaults upgrade them.
 */
type StoredDomainState = z.input<typeof workspaceDomainState>

function storedPool(
  entries: Array<[string, WorkspaceRecord]>,
  state: StoredDomainState,
): MemoryMediaPool {
  const pool = new MemoryMediaPool()
  pool.versions.set('workspace', DOMAIN_VERSION)
  pool.media.set('workspace', {
    tables: new Map([['workspaces', new Map<string, unknown>(entries)]]),
    global: state,
  })
  return pool
}

function storedRecord(pool: MemoryMediaPool, id: string): WorkspaceRecord {
  return pool.media.get('workspace')!.tables.get('workspaces')!.get(id) as WorkspaceRecord
}

function storedState(pool: MemoryMediaPool): WorkspaceDomainState {
  return pool.media.get('workspace')!.global as WorkspaceDomainState
}

let base: string
const tempDirs: string[] = []

async function makeDir(name: string): Promise<string> {
  base ??= await realpath(await mkdtemp(join(tmpdir(), 'dsh-workspace-')))
  if (tempDirs.length === 0) tempDirs.push(base)
  const dir = join(base, name)
  await mkdir(dir, { recursive: true })
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  base = undefined as never
})

describe('WorkspaceRegistry lifecycle and bootstrap', () => {
  it('stays pending without sessionPersistence and never opens or marks the domain', async () => {
    const pool = new MemoryMediaPool()
    const ctx = await storageContext(pool)
    const fiber = await ctx.plugin(WorkspaceRegistry)
    expect(ctx.get('workspaceRegistry')).toBeUndefined()
    expect(pool.media.has('workspace')).toBe(false)

    const list = vi.fn(async () => [] as SessionPersistenceSnapshot[])
    ctx.provide('sessionPersistence', { list } as never)
    await fiber.await()
    expect(ctx.workspaceRegistry.list()).toEqual([])
    expect(list).toHaveBeenCalledTimes(1)
    expect(storedState(pool)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })
  })

  it('bootstraps once from list headers only, in workspace/session createdAt order', async () => {
    const older = await makeDir('older')
    const newer = await makeDir('newer')
    const alias = join(base, 'older-link')
    const plain = join(base, 'plain.txt')
    await symlink(older, alias)
    await writeFile(plain, 'not a directory')
    const missing = join(base, 'missing')
    const result = await harness({
      sessions: [
        header('older-first', older, 100),
        header('newer-only', newer, 500),
        header('older-latest', alias, 300),
        header('no-cwd', undefined, 900),
        header('missing-dir', missing, 800),
        header('plain-file', plain, 700),
      ],
    })

    expect(result.list).toHaveBeenCalledTimes(1)
    expect(result.open).not.toHaveBeenCalled()
    expect(result.stat).not.toHaveBeenCalled()
    expect(result.registry.list().map(workspace => workspace.path)).toEqual([newer, older])
    expect(result.registry.list().map(workspace => workspace.sessionIds)).toEqual([
      ['newer-only'],
      ['older-latest', 'older-first'],
    ])
    expect(storedState(result.pool)).toEqual({
      initialized: true,
      workspaceIds: result.registry.list().map(workspace => workspace.id),
      archivedSessionIds: [],
      pinnedSessionIds: [],
    })
  })

  it('breaks equal bootstrap timestamps by session id and canonical path', async () => {
    const first = await makeDir('tie-first')
    const second = await makeDir('tie-second')
    const result = await harness({
      sessions: [
        header('z-session', first, 100),
        header('a-session', first, 100),
        header('second-session', second, 100),
      ],
    })
    expect(new Set(result.registry.list().map(workspace => workspace.path))).toEqual(new Set([first, second]))
    expect(result.registry.list().find(workspace => workspace.path === first)!.sessionIds)
      .toEqual(['a-session', 'z-session'])
  })

  it('does not rerun bootstrap for a genuinely initialized empty registry', async () => {
    const late = await makeDir('late-cwd-only')
    const pool = new MemoryMediaPool()
    const first = await harness({ pool, sessions: [] })
    expect(first.list).toHaveBeenCalledTimes(1)
    await first.fiber.dispose()

    const second = await harness({ pool, sessions: [header('late', late, 100)] })
    expect(second.list).not.toHaveBeenCalled()
    expect(second.registry.list()).toEqual([])
    expect(storedState(pool)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })
  })

  it('reuses partial records after a bootstrap record write fails', async () => {
    const firstDir = await makeDir('partial-first')
    const secondDir = await makeDir('partial-second')
    const sessions = [header('first', firstDir, 200), header('second', secondDir, 100)]
    const pool = new MemoryMediaPool()
    await expect(harness({
      pool,
      sessions,
      backend: selectiveFailureBackend(pool, { putAt: 2 }),
    })).rejects.toThrow(/selected bootstrap put failure/)
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(1)
    expect(pool.media.get('workspace')!.global).toBeNull()

    const retried = await harness({ pool, sessions })
    expect(retried.registry.list()).toHaveLength(2)
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(2)
    expect(storedState(pool).initialized).toBe(true)
  })

  it('reuses durable order when the final initialized marker write fails', async () => {
    const dir = await makeDir('marker-retry')
    const sessions = [header('session', dir, 100)]
    const pool = new MemoryMediaPool()
    await expect(harness({
      pool,
      sessions,
      backend: selectiveFailureBackend(pool, { globalAt: 2 }),
    })).rejects.toThrow(/selected bootstrap marker failure/)
    expect(storedState(pool)).toMatchObject({ initialized: false })
    expect(storedState(pool).workspaceIds).toHaveLength(1)

    const retried = await harness({ pool, sessions })
    expect(retried.registry.list()).toHaveLength(1)
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(1)
    expect(storedState(pool).initialized).toBe(true)
  })

  it('merges partial records and leaves an already-accounted cwd drift ungrouped', async () => {
    const owned = await makeDir('partial-owned')
    const prior = await makeDir('partial-prior')
    const drifted = await makeDir('partial-drifted')
    const ownedId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000010')
    const priorId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000011')
    const pool = storedPool(
      [
        [ownedId, record(owned, ['old'], '2026-07-24T00:00:00.000Z')],
        [priorId, record(prior, ['drift'], '2026-07-23T00:00:00.000Z')],
      ],
      { initialized: false, workspaceIds: [] },
    )
    const result = await harness({
      pool,
      sessions: [header('new', owned, 200), header('old', owned, 100), header('drift', drifted, 300)],
    })
    expect(result.registry.list().map(workspace => workspace.id)).toContain(ownedId)
    expect(result.registry.get(ownedId)!.sessionIds).toEqual(['new', 'old'])
    expect(result.registry.list().some(workspace => workspace.path === drifted)).toBe(false)
  })

  it('orders headerless partial records by prior order, then stable id', async () => {
    const first = await makeDir('fallback-first')
    const second = await makeDir('fallback-second')
    const firstId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000020')
    const secondId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000021')
    const entries: Array<[string, WorkspaceRecord]> = [
      [secondId, record(second, [], '2026-07-24T00:00:00.000Z')],
      [firstId, record(first, [], '2026-07-24T00:00:00.000Z')],
    ]
    const prior = await harness({
      pool: storedPool(entries, { initialized: false, workspaceIds: [secondId, firstId] }),
    })
    expect(prior.registry.list().map(workspace => workspace.id)).toEqual([secondId, firstId])

    const byId = await harness({
      pool: storedPool(entries, { initialized: false, workspaceIds: [] }),
    })
    expect(byId.registry.list().map(workspace => workspace.id)).toEqual([firstId, secondId])
  })

  it('closes its domain on disposal and reloads the persisted stable order', async () => {
    const dir = await makeDir('replug')
    const result = await harness()
    const first = await result.registry.create(dir)
    await result.fiber.dispose()
    const nextFiber = await result.ctx.plugin(WorkspaceRegistry)
    expect(result.ctx.workspaceRegistry.list().map(workspace => workspace.id)).toEqual([first.id])
    await nextFiber.dispose()
  })

  it('drains admitted membership writes before closing their domain', async () => {
    const dir = await makeDir('closing')
    const member = header('closing', dir)
    const h = await harness()
    onTestFinished(() => h.ctx.fiber.dispose())
    const workspace = await h.registry.create(dir)
    h.setSessions([member])
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const stat = h.stat.getMockImplementation()!
    h.stat.mockImplementationOnce(async (id) => {
      entered.resolve(undefined)
      await release.promise
      return stat(id)
    })
    const attach = workspace.attachSession(member.id)
    await entered.promise
    const retitle = workspace.setTitle('Committed')
    const close = h.fiber.dispose()
    release.resolve(undefined)
    await Promise.all([attach, retitle, close])
    expect(storedRecord(h.pool, workspace.id)).toMatchObject({ title: 'Committed', sessionIds: [member.id] })
  })
})

describe('WorkspaceRegistry create and lookup', () => {
  it('accepts fully qualified roots and directories without accepting drive-relative paths', () => {
    expect(fullyQualifiedWorkspacePath('C:\\', 'win32')).toBe(true)
    expect(fullyQualifiedWorkspacePath('C:\\work', 'win32')).toBe(true)
    expect(fullyQualifiedWorkspacePath('\\\\server\\share', 'win32')).toBe(true)
    expect(defaultWorkspaceTitle('C:\\', 'win32')).toBe('C:\\')
    expect(defaultWorkspaceTitle('C:\\work', 'win32')).toBe('work')
    expect(defaultWorkspaceTitle('\\\\server\\share', 'win32')).toBe('share')
    expect(fullyQualifiedWorkspacePath('C:', 'win32')).toBe(false)
    expect(fullyQualifiedWorkspacePath('C:work', 'win32')).toBe(false)
    expect(fullyQualifiedWorkspacePath('\\work', 'win32')).toBe(false)
    expect(fullyQualifiedWorkspacePath('.', 'win32')).toBe(false)
    expect(fullyQualifiedWorkspacePath('/', 'linux')).toBe(true)
    expect(fullyQualifiedWorkspacePath('/work', 'darwin')).toBe(true)
    expect(defaultWorkspaceTitle('/', 'linux')).toBe('/')
    expect(defaultWorkspaceTitle('/work', 'darwin')).toBe('work')
    expect(fullyQualifiedWorkspacePath('work', 'linux')).toBe(false)
  })

  it('creates newest-first and idempotently reuses a canonical path without retitling', async () => {
    const firstDir = await makeDir('first')
    const secondDir = await makeDir('second')
    const alias = join(base, 'first-link')
    await symlink(firstDir, alias)
    const { registry, pool } = await harness()
    const first = await registry.create(firstDir, 'Original')
    const second = await registry.create(secondDir)
    const reused = await registry.create(alias, 'Ignored')
    expect(reused).toBe(first)
    expect(first.title).toBe('Original')
    expect(registry.list()).toEqual([second, first])
    expect(storedState(pool).workspaceIds).toEqual([second.id, first.id])
    expect(await registry.resolveByPath(alias)).toBe(first)
    expect(await registry.resolveByPath(await makeDir('unowned'))).toBeUndefined()
  })

  it('serializes concurrent same-path creates into one entity', async () => {
    const dir = await makeDir('concurrent')
    const { registry, pool } = await harness()
    const [left, right] = await Promise.all([
      registry.create(dir, 'Winner'),
      registry.create(dir, 'Loser'),
    ])
    expect(left).toBe(right)
    expect(registry.list()).toEqual([left])
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(1)
  })

  it('allows a duplicate display name on a different canonical path', async () => {
    const firstDir = await makeDir('named-first')
    const secondDir = await makeDir('named-second')
    const { registry } = await harness()
    const first = await registry.create(firstDir, 'Shared')
    const second = await registry.create(secondDir, 'Shared')
    expect(first.title).toBe('Shared')
    expect(second.title).toBe('Shared')
    expect(registry.list()).toEqual([second, first])
  })

  it('rejects nonexistent and non-directory paths without changing order', async () => {
    const parent = await makeDir('invalid')
    const file = join(parent, 'plain.txt')
    await writeFile(file, 'file')
    const { registry } = await harness()
    await expect(registry.create(join(parent, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(registry.create(file)).rejects.toThrow(/not a directory/)
    await expect(registry.resolveByPath(join(parent, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(registry.list()).toEqual([])
  })

  it('rejects a resolvable relative path instead of adopting it from the Host cwd', async () => {
    const { registry } = await harness()
    const fromHostCwd = '.'
    await expect(registry.create(fromHostCwd)).rejects.toThrow(/fully qualified/)
    await expect(registry.resolveByPath(fromHostCwd)).rejects.toThrow(/fully qualified/)
    expect(registry.list()).toEqual([])
  })

  it('rolls back the provisional cache when the record write fails', async () => {
    const dir = await makeDir('write-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { putAt: 1 }),
    })
    await expect(result.registry.create(dir)).rejects.toThrow(/selected bootstrap put failure/)
    expect(result.registry.list()).toEqual([])
    expect(await result.registry.create(dir)).toBeDefined()
  })

  it('does not publish a Workspace when its pending marker cannot be written', async () => {
    const dir = await makeDir('pending-marker-write-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: 2 }),
    })
    await expect(result.registry.create(dir)).rejects.toThrow(/selected bootstrap marker failure/)
    expect(result.registry.list()).toEqual([])
    expect(pool.media.get('workspace')!.tables.get('workspaces')?.size ?? 0).toBe(0)
  })

  it('rolls back a record when registry-order persistence fails', async () => {
    const dir = await makeDir('order-write-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: 3 }),
    })
    await expect(result.registry.create(dir)).rejects.toThrow(/marker failure/)
    expect(result.registry.list()).toEqual([])
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(0)
  })

  it('reports both order and rollback failures while retaining the recoverable record', async () => {
    const dir = await makeDir('rollback-write-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: 3, deleteAt: 1 }),
    })
    await expect(result.registry.create(dir)).rejects.toBeInstanceOf(AggregateError)
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(1)
  })

  it('reports a record write and pending-marker rollback failure together', async () => {
    const dir = await makeDir('record-marker-rollback-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { putAt: 1, globalAt: 3 }),
    })
    await expect(result.registry.create(dir)).rejects.toBeInstanceOf(AggregateError)
    expect(storedState(pool)).toMatchObject({
      pendingMutation: { operation: 'create' },
    })
  })

  it('reports an order write and pending-marker rollback failure together', async () => {
    const dir = await makeDir('order-marker-rollback-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: [3, 4] }),
    })
    await expect(result.registry.create(dir)).rejects.toBeInstanceOf(AggregateError)
    expect(storedState(pool)).toMatchObject({
      pendingMutation: { operation: 'create' },
    })
  })

  it('deletes only the registration and leaves its directory and session headers untouched', async () => {
    const dir = await makeDir('delete-registration')
    const result = await harness({ sessions: [header('kept-session', dir)] })
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('kept-session'))

    await expect(result.registry.delete(workspace.id)).resolves.toBe(true)
    await expect(result.registry.delete(workspace.id)).resolves.toBe(false)
    expect(result.registry.get(workspace.id)).toBeUndefined()
    expect(result.registry.list()).toEqual([])
    expect(storedState(result.pool)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })
    expect(result.pool.media.get('workspace')!.tables.get('workspaces')!.has(workspace.id)).toBe(false)
    await expect(realpath(dir)).resolves.toBe(dir)
    expect(result.list).toHaveBeenCalledTimes(1)
    expect(result.open).not.toHaveBeenCalled()
    expect(result.stat).not.toHaveBeenCalled()

    const reregistered = await result.registry.create(dir)
    expect(reregistered.id).not.toBe(workspace.id)
    expect(reregistered.path).toBe(dir)
    expect(reregistered.sessionIds).toEqual([])
  })

  it('rolls registry order and cache back when record deletion fails', async () => {
    const dir = await makeDir('delete-rollback')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { deleteAt: 1 }),
    })
    const workspace = await result.registry.create(dir)

    await expect(result.registry.delete(workspace.id)).rejects.toThrow(/selected rollback delete failure/)
    expect(result.registry.get(workspace.id)).toBe(workspace)
    expect(result.registry.list()).toEqual([workspace])
    expect(storedState(pool).workspaceIds).toEqual([workspace.id])
    expect(storedRecord(pool, workspace.id)).toMatchObject({ path: dir })
  })

  it('commits deletion and leaves a recoverable marker when marker cleanup fails', async () => {
    const dir = await makeDir('delete-marker-cleanup')
    const pool = new MemoryMediaPool()
    const first = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: 5 }),
    })
    const workspace = await first.registry.create(dir)

    await expect(first.registry.delete(workspace.id)).resolves.toBe(true)
    expect(first.registry.list()).toEqual([])
    expect(storedState(pool)).toEqual({
      initialized: true,
      workspaceIds: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pendingMutation: { operation: 'delete', workspaceId: workspace.id },
    })
    const reregistered = await first.registry.create(dir)
    expect(reregistered.id).not.toBe(workspace.id)
    expect(storedState(pool)).toEqual({
      initialized: true,
      workspaceIds: [reregistered.id],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    })
    await first.fiber.dispose()

    const restarted = await harness({ pool })
    expect(restarted.registry.list().map(item => item.id)).toEqual([reregistered.id])
  })

  it('keeps the failed deletion unpublished when record and order rollback both fail', async () => {
    const dir = await makeDir('delete-double-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { deleteAt: 1, globalAt: 5 }),
    })
    const workspace = await result.registry.create(dir)

    await expect(result.registry.delete(workspace.id)).rejects.toBeInstanceOf(AggregateError)
    expect(result.registry.get(workspace.id)).toBeUndefined()
    expect(storedState(pool)).toMatchObject({
      workspaceIds: [],
      pendingMutation: { operation: 'delete', workspaceId: workspace.id },
    })
  })

  it('rejects table access before the registry has started', async () => {
    const dir = await makeDir('unstarted')
    const registry = new WorkspaceRegistry(new Context())
    await expect(registry.create(dir)).rejects.toThrow(/not started/)
    expect(() => registry.list()).toThrow(/not started/)
    const internals = registry as unknown as { requireTable(): unknown }
    expect(() => internals.requireTable()).toThrow(/not started/)
  })
})

describe('Workspace registry ordering', () => {
  it('moves a workspace before an anchor or to the end and restores that order after restart', async () => {
    const firstDir = await makeDir('order-first')
    const secondDir = await makeDir('order-second')
    const thirdDir = await makeDir('order-third')
    const result = await harness()
    const first = await result.registry.create(firstDir)
    const second = await result.registry.create(secondDir)
    const third = await result.registry.create(thirdDir)
    expect(result.registry.list().map(item => item.id)).toEqual([third.id, second.id, first.id])

    await expect(result.registry.insertBefore(first.id, second.id))
      .resolves.toEqual([third.id, first.id, second.id])
    await expect(result.registry.insertBefore(third.id))
      .resolves.toEqual([first.id, second.id, third.id])
    expect(storedState(result.pool).workspaceIds).toEqual([first.id, second.id, third.id])

    const restarted = await harness({ pool: result.pool })
    expect(restarted.registry.list().map(item => item.id)).toEqual([first.id, second.id, third.id])
  })

  it('keeps self-anchored and already-positioned moves write-free and rejects unknown ids', async () => {
    const firstDir = await makeDir('order-noop-first')
    const secondDir = await makeDir('order-noop-second')
    const result = await harness()
    const first = await result.registry.create(firstDir)
    const second = await result.registry.create(secondDir)
    const written = result.changes.length

    await result.registry.insertBefore(second.id, second.id)
    await result.registry.insertBefore(second.id, first.id)
    await result.registry.insertBefore(first.id)
    expect(result.changes).toHaveLength(written)
    expect(result.registry.list().map(item => item.id)).toEqual([second.id, first.id])

    await expect(result.registry.insertBefore(brandString<WorkspaceId>('missing')))
      .rejects.toBeInstanceOf(WorkspaceOrderInvalidError)
    await expect(result.registry.insertBefore(second.id, brandString<WorkspaceId>('missing-anchor')))
      .rejects.toMatchObject({ workspaceId: 'missing-anchor' })
    expect(result.changes).toHaveLength(written)
  })
})

describe('Workspace session ordering', () => {
  it('prepends new attaches and keeps repeat attach idempotent', async () => {
    const dir = await makeDir('attach-order')
    const result = await harness()
    result.setSessions([
      header('s1', dir, 1),
      header('s2', dir, 2),
    ])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    await workspace.attachSession(brandString<SessionId>('s2'))
    expect(workspace.sessionIds).toEqual(['s2', 's1'])
    await workspace.attachSession(brandString<SessionId>('s1'))
    expect(workspace.sessionIds).toEqual(['s2', 's1'])
    expect(workspace.getSessionHeaders()).toEqual([header('s2', dir, 2), header('s1', dir, 1)])
    expect(storedRecord(result.pool, workspace.id).sessionIds).toEqual(['s2', 's1'])
  })

  it('includes a newly created and attached Session in later header lists', async () => {
    const dir = await makeDir('attach-headers')
    const result = await harness()
    result.setSessions([header('s1', dir, 1)])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    const before = workspace.getSessionHeaders()
    expect(before).toEqual([header('s1', dir, 1)])

    result.setSessions([header('s1', dir, 1), header('s2', dir, 2)])
    await workspace.attachSession(brandString<SessionId>('s2'))
    expect(workspace.getSessionHeaders()).toEqual([header('s2', dir, 2), header('s1', dir, 1)])
    expect(before).toEqual([header('s1', dir, 1)])
  })

  it('moves one id before an anchor or to the end, durably', async () => {
    const dir = await makeDir('insert-before')
    const result = await harness()
    result.setSessions([header('s1', dir, 1), header('s2', dir, 2), header('s3', dir, 3)])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    await workspace.attachSession(brandString<SessionId>('s2'))
    await workspace.attachSession(brandString<SessionId>('s3'))
    expect(workspace.sessionIds).toEqual(['s3', 's2', 's1'])

    await workspace.insertSessionBefore(brandString<SessionId>('s1'), brandString<SessionId>('s2'))
    expect(workspace.sessionIds).toEqual(['s3', 's1', 's2'])
    await workspace.insertSessionBefore(brandString<SessionId>('s3'))
    expect(workspace.sessionIds).toEqual(['s1', 's2', 's3'])
    expect(storedRecord(result.pool, workspace.id).sessionIds).toEqual(['s1', 's2', 's3'])
  })

  it('treats self-anchored and already-in-place moves as no-ops without writing', async () => {
    const dir = await makeDir('insert-noop')
    const result = await harness()
    result.setSessions([header('s1', dir, 1), header('s2', dir, 2)])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    await workspace.attachSession(brandString<SessionId>('s2'))
    const written = result.changes.length

    await workspace.insertSessionBefore(brandString<SessionId>('s1'), brandString<SessionId>('s1'))
    await workspace.insertSessionBefore(brandString<SessionId>('s2'), brandString<SessionId>('s1'))
    await workspace.insertSessionBefore(brandString<SessionId>('s1'))
    await workspace.detachSession(brandString<SessionId>('absent'))
    expect(result.changes).toHaveLength(written)
    expect(workspace.sessionIds).toEqual(['s2', 's1'])
  })

  it('rejects moves naming an unaccounted session or anchor', async () => {
    const dir = await makeDir('insert-invalid')
    const result = await harness()
    result.setSessions([header('s1', dir, 1)])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    const written = result.changes.length

    await expect(workspace.insertSessionBefore(brandString<SessionId>('ghost')))
      .rejects.toBeInstanceOf(WorkspaceMoveInvalidError)
    await expect(workspace.insertSessionBefore(brandString<SessionId>('s1'), brandString<SessionId>('ghost')))
      .rejects.toThrow(/anchor session is not accounted/)
    expect(result.changes).toHaveLength(written)
    expect(workspace.sessionIds).toEqual(['s1'])
  })

  it('validates a lazy live session without requiring it in persistence.list()', async () => {
    const dir = await makeDir('live')
    const result = await harness({ sessions: [], liveSessions: [header('live', dir, 1)] })
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('live'))
    expect(workspace.sessionIds).toEqual(['live'])
    expect(result.list).toHaveBeenCalledTimes(1)
  })

  it('rejects mismatched, missing, unresolved, non-directory, and unknown cwd facts', async () => {
    const dir = await makeDir('strict')
    const elsewhere = await makeDir('elsewhere')
    const gone = await makeDir('gone')
    const file = join(base, 'cwd-file')
    await writeFile(file, 'file')
    const result = await harness()
    result.setSessions([
      header('mismatch', elsewhere),
      header('no-cwd'),
      header('gone', gone),
      header('file', file),
    ])
    await rm(gone, { recursive: true })
    const workspace = await result.registry.create(dir)
    await expect(workspace.attachSession(brandString<SessionId>('mismatch'))).rejects.toThrow(/resolves to/)
    await expect(workspace.attachSession(brandString<SessionId>('no-cwd'))).rejects.toThrow(/no cwd/)
    await expect(workspace.attachSession(brandString<SessionId>('gone'))).rejects.toThrow(/does not resolve/)
    await expect(workspace.attachSession(brandString<SessionId>('file'))).rejects.toThrow(/not a directory/)
    await expect(workspace.attachSession(brandString<SessionId>('unknown'))).rejects.toThrow(/no such session/)
    expect(workspace.sessionIds).toEqual([])
  })

  it('decides detach/attach membership at domain write-chain slots', async () => {
    const dir = await makeDir('race')
    const result = await harness({ sessions: [header('s1', dir)] })
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    const detached = workspace.detachSession(brandString<SessionId>('s1'))
    const attached = workspace.attachSession(brandString<SessionId>('s1'))
    await Promise.all([detached, attached])
    expect(workspace.sessionIds).toEqual(['s1'])
  })

})

describe('workspace relocate', () => {
  it('aborts relocation when inspecting an indexed member fails with an I/O error', async () => {
    const origin = await makeDir('metadata-origin')
    const target = await makeDir('metadata-target')
    const member = header('indexed', origin)
    const h = await harness({ sessions: [member] })
    onTestFinished(() => h.ctx.fiber.dispose())
    const [workspace] = h.registry.list()
    const before = storedRecord(h.pool, workspace!.id)
    const cause = Object.assign(new Error('metadata unavailable'), { code: 'EIO' })
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockRejectedValueOnce(cause)
    onTestFinished(() => { spy.mockRestore() })

    await expect(h.registry.relocate(workspace!.id, target)).rejects.toBe(cause)
    expect(workspace!.getSessionHeaders()).toEqual([member])
    expect(storedRecord(h.pool, workspace!.id)).toEqual(before)
    expect(h.changes).toEqual([])
    await h.registry.relocate(workspace!.id, target)
    expect(workspace!.sessionIds).toEqual([member.id])
  })

  it.each(['file', 'junction'] as const)('retains the owner after a displaced parent becomes a %s and the Host restarts', async (kind) => {
    const parent = await makeDir('occupied-parent')
    const origin = join(parent, 'repo')
    await mkdir(origin)
    const target = await makeDir('occupied-target')
    const member = header('moved', await realpath(origin))
    const h = await harness({ sessions: [member] })
    onTestFinished(() => h.ctx.fiber.dispose())
    const [workspace] = h.registry.list()
    await h.registry.relocate(workspace!.id, target)
    await h.ctx.fiber.dispose()
    await rm(parent, { recursive: true })
    if (kind === 'file') await writeFile(parent, 'occupied')
    else {
      const unrelated = await makeDir('unrelated-projects')
      await mkdir(join(unrelated, 'repo'))
      await symlink(unrelated, parent, 'junction')
    }

    const restarted = await harness({ pool: h.pool, sessions: [member] })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    const restored = restarted.registry.get(workspace!.id)!
    expect(restored.getSessionHeaders()).toEqual([member])
    await restored.setTitle('moved')
    expect(storedRecord(h.pool, restored.id).sessionIds).toEqual([member.id])
  })

  it('brands workspace ids for callers that import the helper', () => {
    expect(brandWorkspaceId('relocate-brand')).toBe('relocate-brand')
  })

  it('rewrites the stored path, keeps missing-directory members, and rejects conflicts with typed errors', async () => {
    const oldDir = await makeDir('relocate-old')
    const newDir = await makeDir('relocate-new')
    const otherDir = await makeDir('relocate-other')
    const canonicalOld = await realpath(oldDir)
    const canonicalNew = await realpath(newDir)
    const { ctx, registry, pool } = await harness({ sessions: [header('kept', oldDir)] })
    onTestFinished(() => ctx.fiber.dispose())
    const workspace = await registry.create(oldDir)
    expect(workspace.previousPaths).toEqual([])
    await workspace.attachSession(brandString<SessionId>('kept'))
    const other = await registry.create(otherDir)
    await rm(oldDir, { recursive: true })

    await expect(registry.relocate(workspace.id, join(base, 'relocate-missing'))).rejects.toMatchObject({
      name: 'WorkspaceInvalidPathError', cause: { code: 'ENOENT' },
    })
    await expect(registry.relocate(workspace.id, other.path)).rejects.toBeInstanceOf(WorkspacePathConflictError)
    await expect(registry.relocate(workspace.id, other.path)).rejects.toMatchObject({
      workspaceId: workspace.id,
      path: other.path,
      ownerId: other.id,
    })
    await expect(registry.relocate(brandString<WorkspaceId>('missing'), newDir)).rejects.toBeInstanceOf(WorkspaceNotFoundError)
    const notDir = join(base, 'relocate-file')
    await writeFile(notDir, 'not a directory')
    await expect(registry.relocate(workspace.id, notDir)).rejects.toThrow(/path is not a directory/)

    const relocated = await registry.relocate(workspace.id, newDir)
    expect(relocated.path).toBe(canonicalNew)
    expect(relocated.previousPaths).toEqual([canonicalOld])
    expect(relocated.sessionIds).toEqual(['kept'])
    expect(storedRecord(pool, workspace.id).path).toBe(canonicalNew)
    expect(storedRecord(pool, workspace.id).previousPaths).toEqual([canonicalOld])
    expect(other.path).toBe(await realpath(otherDir))

    // Idempotent relocate keeps the same record when the path is unchanged.
    const again = await registry.relocate(workspace.id, newDir)
    expect(again.path).toBe(canonicalNew)
    expect(storedRecord(pool, workspace.id).previousPaths).toEqual([canonicalOld])
  })

  it('preserves accounted sessions when the old directory still exists, reappears after restart, or relocates multiple times', async () => {
    const dirA = await makeDir('relocate-keep-a')
    const dirB = await makeDir('relocate-keep-b')
    const dirC = await makeDir('relocate-keep-c')
    const unrelatedDir = await makeDir('relocate-unrelated')
    const canonicalA = await realpath(dirA)
    const canonicalB = await realpath(dirB)
    const canonicalC = await realpath(dirC)
    const sessions = [header('from-a', dirA), header('from-b', dirB), header('unrelated', unrelatedDir)]
    const initial = await harness()
    onTestFinished(() => initial.ctx.fiber.dispose())
    initial.setSessions(sessions)
    const workspace = await initial.registry.create(dirA)
    await workspace.attachSession(brandString<SessionId>('from-a'))

    // Relocate while dirA still exists on disk (copy-then-relocate): from-a stays accounted.
    await initial.registry.relocate(workspace.id, dirB)
    expect(workspace.sessionIds).toEqual(['from-a'])
    expect(storedRecord(initial.pool, workspace.id).sessionIds).toEqual(['from-a'])

    // Attach a new session at dirB, relocate to dirC, then relocate back to dirA.
    await workspace.attachSession(brandString<SessionId>('from-b'))
    await initial.registry.relocate(workspace.id, dirC)
    expect(workspace.sessionIds).toEqual(['from-b', 'from-a'])
    expect(storedRecord(initial.pool, workspace.id).previousPaths).toEqual([canonicalA, canonicalB])

    await initial.registry.relocate(workspace.id, dirA)
    expect(workspace.sessionIds).toEqual(['from-b', 'from-a'])
    expect(storedRecord(initial.pool, workspace.id).previousPaths).toEqual([canonicalB, canonicalC])

    // Relocate to dirC again, remove dirA, recreate dirA, and restart: from-a stays accounted without warnings.
    await initial.registry.relocate(workspace.id, dirC)
    await initial.ctx.fiber.dispose()
    await rm(dirA, { recursive: true })
    await mkdir(dirA)

    // Seed an unrelated session into the stored record to verify previousPaths still filters true mismatches.
    const raw = storedRecord(initial.pool, workspace.id)
    const seededPool = storedPool(
      [[workspace.id, { ...raw, sessionIds: [...raw.sessionIds, brandString<SessionId>('unrelated')] }]],
      storedState(initial.pool),
    )
    const restarted = await harness({ pool: seededPool, sessions })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    const restored = restarted.registry.get(workspace.id)!
    expect(restored.sessionIds).toEqual(['from-b', 'from-a'])
    // Another workspace created at the vacated dirA does not disturb restored ownership.
    const separate = await restarted.registry.create(dirA)
    expect(separate.id).not.toBe(restored.id)
    expect(restored.sessionIds).toEqual(['from-b', 'from-a'])
  })

  it('serializes concurrent relocates targeting the same directory', async () => {
    const dirA = await makeDir('relocate-race-a')
    const dirB = await makeDir('relocate-race-b')
    const target = await makeDir('relocate-race-target')
    const { ctx, registry } = await harness()
    onTestFinished(() => ctx.fiber.dispose())
    const first = await registry.create(dirA)
    const second = await registry.create(dirB)

    const outcomes = await Promise.allSettled([
      registry.relocate(first.id, target),
      registry.relocate(second.id, target),
    ])
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.find(outcome => outcome.status === 'rejected')
    expect(rejected?.reason).toBeInstanceOf(WorkspacePathConflictError)
  })

  it('keeps the settled membership readable while relocation checks headers and competing writes wait', async () => {
    const origin = await makeDir('members-origin')
    const target = await makeDir('members-target')
    const alias = join(base, 'member-cwd')
    await symlink(origin, alias, 'junction')
    const first = header('first', alias, 2)
    const second = header('second', origin, 1)
    const arriving = header('arriving', target)
    const late = header('late', origin)
    const h = await harness({ sessions: [first, second] })
    onTestFinished(() => h.ctx.fiber.dispose())
    const workspace = h.registry.list()[0]!
    h.setSessions([first, second, arriving, late])
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const normalize = workspacePaths.realpathNormalize
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockImplementation(async (path) => {
      if (path === alias) {
        entered.resolve(undefined)
        await release.promise
      }
      return normalize(path)
    })
    onTestFinished(() => { spy.mockRestore() })

    const move = h.registry.relocate(workspace.id, target)
    await entered.promise
    const during = workspace.getSessionHeaders()
    const competing = Promise.allSettled([
      workspace.insertSessionBefore(second.id, first.id),
      workspace.attachSession(arriving.id),
      workspace.attachSession(late.id),
    ])
    release.resolve(undefined)
    await move
    expect(during).toEqual([first, second])
    const [reorder, attach, staleAttach] = await competing
    expect(reorder.status).toBe('fulfilled')
    expect(attach.status).toBe('fulfilled')
    expect(staleAttach.status).toBe('rejected')
    expect(workspace.getSessionHeaders()).toEqual([arriving, second, first])
    expect(storedRecord(h.pool, workspace.id).sessionIds).toEqual([arriving.id, second.id, first.id])
  })

  it('propagates an uncached header read failure without pruning the durable account', async () => {
    const origin = await makeDir('uncached-origin')
    const target = await makeDir('uncached-target')
    const id = brandString<WorkspaceId>('uncached-workspace')
    const member = header('uncached', origin)
    const pool = storedPool([[id, record(origin, [member.id, 'absent'])]], { initialized: true, workspaceIds: [id] })
    const h = await harness({ pool })
    onTestFinished(() => h.ctx.fiber.dispose())
    h.setSessions([member])
    const failure = Object.assign(new Error('header read failed'), { code: 'EIO' })
    h.stat.mockRejectedValueOnce(failure)

    await expect(h.registry.relocate(id, target)).rejects.toBe(failure)
    expect(storedRecord(pool, id)).toEqual(record(origin, [member.id, 'absent']))
    expect(h.registry.get(id)!.getSessionHeaders()).toEqual([])
    expect(h.changes).toEqual([])
    const relocated = await h.registry.relocate(id, target)
    expect(relocated.getSessionHeaders()).toEqual([member])
    expect(storedRecord(pool, id).sessionIds).toEqual([member.id])
  })

  it('publishes a newly visible member even when relocation retains the same path and durable id', async () => {
    const origin = await makeDir('visible-again')
    const id = brandString<WorkspaceId>('visible-again')
    const member = header('available', origin)
    const pool = storedPool([[id, record(origin, [member.id])]], { initialized: true, workspaceIds: [id] })
    const h = await harness({ pool })
    onTestFinished(() => h.ctx.fiber.dispose())
    const workspace = h.registry.get(id)!
    expect(workspace.sessionIds).toEqual([])
    h.setSessions([member])
    await h.registry.relocate(id, origin)
    expect(workspace.getSessionHeaders()).toEqual([member])
    expect(h.changes).toMatchObject([{ table: 'workspaces', operation: 'put', value: { sessionIds: [member.id] } }])
    await h.registry.relocate(id, origin)
    expect(h.changes).toHaveLength(1)
  })

  it('keeps the previous header index on write failure and rebuilds it from the unchanged record on restart', async () => {
    const origin = await makeDir('failed-origin')
    const target = await makeDir('failed-target')
    const elsewhere = await makeDir('failed-elsewhere')
    const alias = join(base, 'failed-alias')
    await symlink(origin, alias, 'junction')
    const id = brandString<WorkspaceId>('failed-relocation')
    const visible = header('visible', alias)
    const recovered = header('recovered', origin)
    const row = record(origin, [visible.id, recovered.id])
    const pool = storedPool([[id, row]], { initialized: true, workspaceIds: [id] })
    const h = await harness({ pool, sessions: [visible] })
    onTestFinished(() => h.ctx.fiber.dispose())
    expect(h.registry.get(id)!.getSessionHeaders()).toEqual([visible])
    await unlink(alias)
    await symlink(elsewhere, alias, 'junction')
    h.setSessions([visible, recovered])
    pool.failNextWrites = 1

    await expect(h.registry.relocate(id, target)).rejects.toThrow('injected write failure')
    expect(h.registry.get(id)!.getSessionHeaders()).toEqual([visible])
    expect(h.registry.get(id)!.path).toBe(origin)
    expect(storedRecord(pool, id)).toEqual(row)
    expect(h.changes).toEqual([])
    await h.ctx.fiber.dispose()
    const restarted = await harness({ pool, sessions: [visible, recovered] })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    expect(restarted.registry.get(id)!.getSessionHeaders()).toEqual([recovered])
    expect(storedRecord(pool, id)).toEqual(row)
    await restarted.registry.relocate(id, target)
    expect(storedRecord(pool, id).sessionIds).toEqual([recovered.id])
  })

  it('reserves an accounted id for its original owner when another workspace reuses its directory', async () => {
    const origin = await makeDir('reclaim-origin')
    const target = await makeDir('reclaim-target')
    const member = header('resident', origin)
    const h = await harness({ sessions: [member] })
    onTestFinished(() => h.ctx.fiber.dispose())
    const original = h.registry.list()[0]!
    await h.registry.relocate(original.id, target)
    const replacement = await h.registry.create(origin)

    const [repeat, duplicate] = await Promise.allSettled([
      original.attachSession(member.id), replacement.attachSession(member.id),
    ])
    expect(repeat.status).toBe('fulfilled')
    expect(duplicate.status).toBe('rejected')
    expect(storedRecord(h.pool, original.id).sessionIds).toEqual([member.id])
    expect(storedRecord(h.pool, replacement.id).sessionIds).toEqual([])
    await h.ctx.fiber.dispose()
    const restarted = await harness({ pool: h.pool, sessions: [member] })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    expect(restarted.registry.get(original.id)!.getSessionHeaders()).toEqual([member])
    await Promise.all([
      restarted.registry.get(original.id)!.detachSession(member.id),
      restarted.registry.get(replacement.id)!.attachSession(member.id),
    ])
    expect(storedRecord(h.pool, original.id).sessionIds).toEqual([])
    expect(storedRecord(h.pool, replacement.id).sessionIds).toEqual([member.id])
  })

  it('admits only one of two concurrent attaches when the same header can validate against either directory', async () => {
    const first = await makeDir('attach-first')
    const second = await makeDir('attach-second')
    const alias = join(base, 'attach-alias')
    await symlink(first, alias, 'junction')
    const member = header('racing', alias)
    const h = await harness()
    onTestFinished(() => h.ctx.fiber.dispose())
    const left = await h.registry.create(first)
    const right = await h.registry.create(second)
    h.setSessions([member])
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const normalize = workspacePaths.realpathNormalize
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockImplementation(async (path) => {
      const canonical = await normalize(path)
      if (path === alias && canonical === first) {
        entered.resolve(undefined)
        await release.promise
      }
      return canonical
    })
    onTestFinished(() => { spy.mockRestore() })

    const attaching = left.attachSession(member.id)
    await entered.promise
    await unlink(alias)
    await symlink(second, alias, 'junction')
    const concurrent = Promise.allSettled([attaching, right.attachSession(member.id)])
    release.resolve(undefined)
    const [winner, duplicate] = await concurrent
    expect(winner.status).toBe('fulfilled')
    expect(duplicate.status).toBe('rejected')
    expect(storedRecord(h.pool, left.id).sessionIds).toEqual([member.id])
    expect(storedRecord(h.pool, right.id).sessionIds).toEqual([])
    await h.ctx.fiber.dispose()
    const restarted = await harness({ pool: h.pool, sessions: [member] })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    const owner = restarted.registry.get(left.id)!
    const rival = restarted.registry.get(right.id)!
    expect(owner.sessionIds).toEqual([])
    await expect(rival.attachSession(member.id)).rejects.toThrow('already accounted')
    await restarted.registry.delete(left.id)
    await expect(owner.attachSession(member.id)).rejects.toThrow('no longer registered')
    await rival.attachSession(member.id)
    expect(storedRecord(h.pool, right.id).sessionIds).toEqual([member.id])
  })

  it('refreshes live session indexes and prunes a confirmed absent header before rewriting the path', async () => {
    const oldDir = await makeDir('relocate-live-old')
    const newDir = await makeDir('relocate-live-new')
    const canonicalOld = await realpath(oldDir)
    const live = header('live-kept', oldDir)
    const workspaceId = 'relocate-live-ws'
    const pool = storedPool(
      [[workspaceId, record(canonicalOld, ['live-kept', 'ghost-missing'])]],
      { initialized: true, workspaceIds: [workspaceId], archivedSessionIds: [], pinnedSessionIds: [] },
    )
    const { ctx, registry } = await harness({
      pool,
      sessions: [live],
      liveSessions: [live],
    })
    onTestFinished(() => ctx.fiber.dispose())
    await rm(oldDir, { recursive: true })

    const relocated = await registry.relocate(brandString<WorkspaceId>(workspaceId), newDir)
    expect(relocated.path).toBe(await realpath(newDir))
    expect(relocated.sessionIds).toEqual(['live-kept'])
    expect(storedRecord(pool, workspaceId).path).toBe(await realpath(newDir))
    expect(storedRecord(pool, workspaceId).sessionIds).toEqual(['live-kept'])
  })
})

describe('header-validated membership projection', () => {
  it('preserves owned sessions and manual order after directory removal and restart', async () => {
    const dir = await makeDir('removed-owned')
    const sessions = [header('first', dir), header('second', dir)]
    const initial = await harness()
    onTestFinished(() => initial.ctx.fiber.dispose())
    initial.setSessions(sessions)
    const workspace = await initial.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('first'))
    await workspace.attachSession(brandString<SessionId>('second'))
    await initial.ctx.fiber.dispose()
    await rm(dir, { recursive: true })

    const restarted = await harness({ pool: initial.pool, sessions: [...sessions, header('unowned', dir)] })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    const restored = restarted.registry.get(workspace.id)!
    expect(restored.sessionIds).toEqual(['second', 'first'])
    expect(await restored.status()).toBe('missing-dir')
    await restored.setTitle('Still owned')
    await restored.insertSessionBefore(brandString<SessionId>('first'), brandString<SessionId>('second'))
    expect(storedRecord(initial.pool, workspace.id).sessionIds).toEqual(['first', 'second'])
    await expect(restored.attachSession(brandString<SessionId>('unowned'))).rejects.toThrow(/does not resolve/)
    expect(restored.sessionIds).toEqual(['first', 'second'])
    await restarted.ctx.fiber.dispose()

    const again = await harness({ pool: initial.pool, sessions })
    onTestFinished(() => again.ctx.fiber.dispose())
    expect(again.registry.get(workspace.id)!.sessionIds).toEqual(['first', 'second'])
  })

  it('preserves an owned session when its symlink target disappears without bootstrapping missing paths', async () => {
    const target = await makeDir('removed-symlink-target')
    const alias = join(base, 'removed-symlink-alias')
    await symlink(target, alias, 'junction')
    const sessions = [header('linked', alias)]
    const initial = await harness()
    onTestFinished(() => initial.ctx.fiber.dispose())
    initial.setSessions(sessions)
    const workspace = await initial.registry.create(target)
    await workspace.attachSession(brandString<SessionId>('linked'))
    await initial.ctx.fiber.dispose()
    await rm(target, { recursive: true })

    const restarted = await harness({ pool: initial.pool, sessions })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    expect(restarted.registry.get(workspace.id)!.sessionIds).toEqual(['linked'])
    const fresh = await harness({ sessions })
    onTestFinished(() => fresh.ctx.fiber.dispose())
    expect(fresh.registry.list()).toEqual([])
  })

  it('preserves an owned session when the directory disappears between realpath and stat', async () => {
    const dir = await makeDir('stat-missing')
    const id = brandString<WorkspaceId>('stat-missing-workspace')
    const pool = storedPool([[id, record(dir, ['kept'])]], { initialized: true, workspaceIds: [id] })
    const normalize = workspacePaths.realpathNormalize
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockImplementation(async (path) => {
      const canonical = await normalize(path)
      if (path === dir) await rm(dir, { recursive: true })
      return canonical
    })
    onTestFinished(() => { spy.mockRestore() })
    const result = await harness({ pool, sessions: [header('kept', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())
    expect(result.registry.get(id)!.sessionIds).toEqual(['kept'])
  })

  it.each(['EACCES', 'ELOOP', 'ENOTDIR'])('does not preserve candidates after a %s path failure', async (code) => {
    const dir = await makeDir(`path-error-${code}`)
    const id = brandString<WorkspaceId>(`path-error-${code}`)
    const pool = storedPool([[id, record(dir, ['invalid'])]], { initialized: true, workspaceIds: [id] })
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockRejectedValue(Object.assign(new Error(code), { code }))
    onTestFinished(() => { spy.mockRestore() })
    const result = await harness({ pool, sessions: [header('invalid', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())
    const workspace = result.registry.get(id)!
    expect(workspace.sessionIds).toEqual([])
    await workspace.setTitle('Pruned')
    expect(storedRecord(pool, id).sessionIds).toEqual([])
  })

  it('clears the missing-path exemption when a later header index resolves elsewhere or becomes invalid', async () => {
    const dir = await makeDir('reindexed-missing')
    const elsewhere = await makeDir('reindexed-elsewhere')
    const id = brandString<WorkspaceId>('reindexed-workspace')
    const pool = storedPool([[id, record(dir, ['kept'])]], { initialized: true, workspaceIds: [id] })
    await rm(dir, { recursive: true })
    const result = await harness({ pool, sessions: [header('kept', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())
    const workspace = result.registry.get(id)!
    expect(workspace.sessionIds).toEqual(['kept'])
    result.setSessions([header('kept', elsewhere), header('trigger-one', elsewhere)])
    result.pool.failNextWrites = 1
    await expect(result.registry.pinSession(brandString<SessionId>('trigger-one'))).rejects.toThrow('injected')
    expect(workspace.sessionIds).toEqual(['kept'])
    await result.registry.pinSession(brandString<SessionId>('trigger-one'))
    expect(workspace.sessionIds).toEqual([])
    result.setSessions([header('kept', dir), header('trigger-two', elsewhere)])
    await result.registry.pinSession(brandString<SessionId>('trigger-two'))
    expect(workspace.sessionIds).toEqual(['kept'])
    result.setSessions([header('kept'), header('trigger-three', elsewhere)])
    await result.registry.pinSession(brandString<SessionId>('trigger-three'))
    expect(workspace.sessionIds).toEqual([])
    await workspace.setTitle('Pruned')
    expect(storedRecord(pool, id).sessionIds).toEqual([])
  })

  it('filters absent headers and invalid cwd facts while retaining only missing-directory candidates', async () => {
    const dir = await makeDir('candidate-validation')
    const elsewhere = await makeDir('candidate-elsewhere')
    const missing = join(base, 'candidate-missing')
    const file = join(base, 'candidate-file')
    await writeFile(file, 'not a directory')
    const id = brandString<WorkspaceId>('candidate-validation')
    const pool = storedPool(
      [[id, record(dir, ['missing-dir', 'no-header', 'no-cwd', 'relative', 'file', 'elsewhere'])]],
      { initialized: true, workspaceIds: [id] },
    )
    const result = await harness({
      pool,
      sessions: [
        header('missing-dir', missing), header('no-cwd'), header('relative', 'relative-missing'),
        header('file', file), header('elsewhere', elsewhere), header('unowned', missing),
      ],
    })
    onTestFinished(() => result.ctx.fiber.dispose())
    const workspace = result.registry.get(id)!
    expect(workspace.sessionIds).toEqual(['missing-dir'])
    expect(workspace.getSessionHeaders()).toEqual([header('missing-dir', missing)])
    await workspace.setTitle('Validated')
    expect(storedRecord(pool, id).sessionIds).toEqual(['missing-dir'])
  })

  it('can detach and reattach a missing-directory candidate after the directory is restored', async () => {
    const dir = await makeDir('reattach-restored')
    const id = brandString<WorkspaceId>('reattach-restored')
    const pool = storedPool([[id, record(dir, ['restored'])]], { initialized: true, workspaceIds: [id] })
    await rm(dir, { recursive: true })
    const result = await harness({ pool, sessions: [header('restored', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())
    const workspace = result.registry.get(id)!
    await workspace.detachSession(brandString<SessionId>('restored'))
    expect(workspace.sessionIds).toEqual([])
    await mkdir(dir)
    await workspace.attachSession(brandString<SessionId>('restored'))
    expect(workspace.sessionIds).toEqual(['restored'])
    expect(await workspace.status()).toBe('ok')
  })

  it('requires both candidate id and matching canonical cwd without re-reading on list()', async () => {
    const owned = await makeDir('owned')
    const elsewhere = await makeDir('projection-elsewhere')
    const id = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000001')
    const pool = storedPool(
      [[id, record(owned, ['good', 'mismatch', 'missing'])]],
      { initialized: true, workspaceIds: [id] },
    )
    const result = await harness({
      pool,
      sessions: [
        header('good', owned),
        header('mismatch', elsewhere),
        header('cwd-only', owned),
      ],
    })
    const workspace = result.registry.list()[0]!
    expect(workspace.sessionIds).toEqual(['good'])
    expect(result.registry.list()[0]!.sessionIds).toEqual(['good'])
    expect(result.list).toHaveBeenCalledTimes(1)
    expect(storedRecord(pool, id).sessionIds).toEqual(['good', 'mismatch', 'missing'])

    await workspace.setTitle('pruned')
    expect(storedRecord(pool, id).sessionIds).toEqual(['good'])
    expect(workspace.sessionIds).not.toContain('cwd-only')
  })

  it('rejects duplicate candidate ownership, duplicate paths, and initialized order drift', async () => {
    const first = await makeDir('corrupt-first')
    const second = await makeDir('corrupt-second')
    const firstId = '00000000-0000-4000-8000-000000000002'
    const secondId = '00000000-0000-4000-8000-000000000003'
    const duplicateSession = storedPool(
      [[firstId, record(first, ['dup'])], [secondId, record(second, ['dup'])]],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId), brandString<WorkspaceId>(secondId)] },
    )
    await expect(harness({ pool: duplicateSession })).rejects.toThrow(/accounted/)

    const duplicatePath = storedPool(
      [[firstId, record(first, [])], [secondId, record(first, [])]],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId), brandString<WorkspaceId>(secondId)] },
    )
    await expect(harness({ pool: duplicatePath })).rejects.toThrow(/claimed/)

    const orphan = storedPool(
      [[firstId, record(first, [])], [secondId, record(second, [])]],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId)] },
    )
    await expect(harness({ pool: orphan })).rejects.toThrow(/absent from registry order/)

    const repeated = storedPool(
      [[firstId, record(first, [])]],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId), brandString<WorkspaceId>(firstId)] },
    )
    await expect(harness({ pool: repeated })).rejects.toThrow(/repeats workspace/)

    const missing = storedPool(
      [],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId)] },
    )
    await expect(harness({ pool: missing })).rejects.toThrow(/references missing workspace/)
  })

  it('fails list if the durable order and entity cache are externally diverged', async () => {
    const dir = await makeDir('cache-diverged')
    const result = await harness()
    const workspace = await result.registry.create(dir)
    const internals = result.registry as unknown as { entities: Map<WorkspaceId, unknown> }
    internals.entities.delete(workspace.id)
    expect(() => result.registry.list()).toThrow(/references missing workspace/)
  })

  it('recovers only an explicitly marked interrupted create or delete', async () => {
    const createDir = await makeDir('pending-create')
    const deleteDir = await makeDir('pending-delete')
    const createId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000004')
    const deleteId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000005')

    const interruptedCreate = storedPool(
      [[createId, record(createDir, [])]],
      {
        initialized: true,
        workspaceIds: [],
        pendingMutation: { operation: 'create', workspaceId: createId },
      },
    )
    const createRecovery = await harness({ pool: interruptedCreate })
    expect(createRecovery.registry.list()).toEqual([])
    expect(interruptedCreate.media.get('workspace')!.tables.get('workspaces')!.has(createId)).toBe(false)
    expect(storedState(interruptedCreate)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })

    const interruptedDelete = storedPool(
      [[deleteId, record(deleteDir, [])]],
      {
        initialized: true,
        workspaceIds: [],
        pendingMutation: { operation: 'delete', workspaceId: deleteId },
      },
    )
    const deleteRecovery = await harness({ pool: interruptedDelete })
    expect(deleteRecovery.registry.list()).toEqual([])
    expect(interruptedDelete.media.get('workspace')!.tables.get('workspaces')!.has(deleteId)).toBe(false)
    expect(storedState(interruptedDelete)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })

    const corruptPending = storedPool(
      [[deleteId, record(deleteDir, [])]],
      {
        initialized: true,
        workspaceIds: [deleteId],
        pendingMutation: { operation: 'delete', workspaceId: deleteId },
      },
    )
    await expect(harness({ pool: corruptPending })).rejects.toThrow(/still present in registry order/)
  })
})

describe('workspace mutation and status', () => {
  it('keeps createdAt stable, advances updatedAt, and preserves snapshot on write failure', async () => {
    const dir = await makeDir('timestamps')
    const result = await harness()
    const workspace = await result.registry.create(dir)
    const createdAt = workspace.createdAt
    expect(workspace.updatedAt).toBe(createdAt)
    await workspace.setTitle('kept')
    expect(workspace.createdAt).toBe(createdAt)
    expect(Date.parse(workspace.updatedAt)).toBeGreaterThanOrEqual(Date.parse(createdAt))
    result.pool.failNextWrites = 1
    await expect(workspace.setTitle('lost')).rejects.toThrow(/injected/)
    expect(workspace.title).toBe('kept')
  })

  it('reports directory disappearance without mutating the workspace', async () => {
    const dir = await makeDir('vanishing')
    const { registry } = await harness()
    const workspace = await registry.create(dir)
    expect(await workspace.status()).toBe('ok')
    await rm(dir, { recursive: true })
    expect(await workspace.status()).toBe('missing-dir')
    await writeFile(dir, 'now a file')
    expect(await workspace.status()).toBe('missing-dir')
    expect(registry.get(workspace.id)).toBe(workspace)
  })
})

describe('registry-global session archive', () => {
  it('lets a stop provider wait for a newly created Session to join its workspace', async () => {
    const dir = await makeDir('archive-attach')
    const archived = header('archived', dir)
    const created = header('created', dir)
    const h = await harness({ sessions: [archived] })
    onTestFinished(() => h.ctx.fiber.dispose())
    const workspace = h.registry.list()[0]!
    h.setSessions([archived, created])
    h.ctx.on('workspace/session-stop', () => workspace.attachSession(created.id))
    await h.registry.archiveSession(archived.id, { stopActivity: true })
    expect(storedState(h.pool).archivedSessionIds).toEqual([archived.id])
    expect(storedRecord(h.pool, workspace.id).sessionIds).toEqual([created.id, archived.id])
  })

  it('archives durably in order, idempotently skips repeats, and leaves accounting untouched', async () => {
    const dir = await makeDir('archive-home')
    const result = await harness({ sessions: [header('kept', dir, 100), header('gone', dir, 200)] })
    const workspace = result.registry.list()[0]!
    expect(result.registry.archivedSessionIds).toEqual([])

    await result.registry.archiveSession(brandString<SessionId>('gone'))
    expect(result.registry.archivedSessionIds).toEqual(['gone'])
    // Archiving is a display-set write: the workspace account keeps the id.
    expect(workspace.sessionIds).toContain('gone')
    expect(storedState(result.pool).archivedSessionIds).toEqual(['gone'])
    const changesAfterFirst = result.changes.filter(change => change.table === '').length

    await result.registry.archiveSession(brandString<SessionId>('gone'))
    expect(result.registry.archivedSessionIds).toEqual(['gone'])
    // The idempotent repeat neither rewrites the medium nor emits a change.
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)

    await result.registry.archiveSession(brandString<SessionId>('kept'))
    expect(result.registry.archivedSessionIds).toEqual(['gone', 'kept'])
  })

  it('accepts unaccounted and live sessions but rejects unknown ids without writing', async () => {
    const dir = await makeDir('archive-strays')
    const live = await makeDir('archive-live')
    const result = await harness({
      sessions: [header('stray', dir, 100)],
      liveSessions: [header('live-only', live, 200)],
    })
    await result.registry.archiveSession(brandString<SessionId>('stray'))
    await result.registry.archiveSession(brandString<SessionId>('live-only'))
    expect(result.registry.archivedSessionIds).toEqual(['stray', 'live-only'])

    await expect(result.registry.archiveSession(brandString<SessionId>('ghost')))
      .rejects.toThrow(/cannot archive session 'ghost'/)
    expect(storedState(result.pool).archivedSessionIds).toEqual(['stray', 'live-only'])
  })

  it('propagates a persistence-listing failure instead of reporting an unknown session', async () => {
    const result = await harness({ sessions: [] })
    result.list.mockRejectedValueOnce(new Error('persistence backend down'))
    // The storage fault is the error — never WorkspaceUnknownSessionError,
    // which the API layer would misreport as session-not-found.
    await expect(result.registry.archiveSession(brandString<SessionId>('unlisted')))
      .rejects.toThrow(/persistence backend down/)
    expect(storedState(result.pool).archivedSessionIds).toEqual([])
  })

  it('refuses a session the activity waterfall reports active and writes nothing', async () => {
    const dir = await makeDir('archive-active')
    const result = await harness({ sessions: [header('busy', dir, 100), header('quiet', dir, 200)] })
    const asked: SessionId[] = []
    result.ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      asked.push(sessionId)
      const rest = await next()
      return sessionId === 'busy'
        ? [{ kind: 'probe' }, { kind: 'probe-items', items: [{ id: 'item-1', label: 'build' }] }, ...rest]
        : rest
    })

    await expect(result.registry.archiveSession(brandString<SessionId>('busy'))).rejects.toMatchObject({
      name: 'WorkspaceActiveSessionError',
      sessionId: 'busy',
      activity: [{ kind: 'probe' }, { kind: 'probe-items', items: [{ id: 'item-1', label: 'build' }] }],
    })
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(storedState(result.pool).archivedSessionIds).toEqual([])
    expect(result.changes.filter(change => change.table === '')).toEqual([])

    await result.registry.archiveSession(brandString<SessionId>('quiet'))
    expect(result.registry.archivedSessionIds).toEqual(['quiet'])
    expect(asked).toEqual(['busy', 'quiet'])

    // The idempotent repeat resolves before any activity question is asked.
    await result.registry.archiveSession(brandString<SessionId>('quiet'))
    expect(asked).toEqual(['busy', 'quiet'])
  })

  it('with stopActivity, writes the archive and then asks providers to stop, even when one of them fails', async () => {
    const dir = await makeDir('archive-stop')
    const result = await harness({ sessions: [header('busy', dir, 100)] })
    const order: string[] = []
    result.ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      order.push(`activity:${sessionId}`)
      return [{ kind: 'probe' }, ...(await next())]
    })
    result.ctx.on('workspace/session-stop', ({ sessionId }) => { order.push(`stop:${sessionId}`) })
    result.ctx.on('workspace/session-stop', () => { throw new Error('job kill exploded') })
    result.ctx.on('domain/changed', (change) => { if (change.table === '') order.push('write') })
    const warn = vi.spyOn(result.ctx.logger, 'warn').mockImplementation(() => {})

    await result.registry.archiveSession(brandString<SessionId>('busy'), { stopActivity: true })
    expect(result.registry.archivedSessionIds).toEqual(['busy'])
    expect(storedState(result.pool).archivedSessionIds).toEqual(['busy'])
    // The archive write lands first, so a provider's gate sees the archived
    // set before any stop-induced wake; the activity question is not asked
    // because the caller already chose to stop what runs.
    expect(order).toEqual(['write', 'stop:busy'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('job kill exploded'))

    // A repeat resolves before stopping anything again.
    order.length = 0
    await result.registry.archiveSession(brandString<SessionId>('busy'), { stopActivity: true })
    expect(order).toEqual([])
    // An unknown session is still refused before any provider is asked to stop.
    await expect(result.registry.archiveSession(brandString<SessionId>('ghost'), { stopActivity: true }))
      .rejects.toThrow(/cannot archive session 'ghost'/)
    expect(order).toEqual([])
  })

  it('asks about activity only after the session is known, and archives when every listener delegates', async () => {
    const dir = await makeDir('archive-quiet')
    const result = await harness({ sessions: [header('known', dir, 100)] })
    const asked: SessionId[] = []
    result.ctx.on('workspace/session-activity', ({ sessionId }, next) => {
      asked.push(sessionId)
      return next()
    })
    await expect(result.registry.archiveSession(brandString<SessionId>('ghost')))
      .rejects.toThrow(/cannot archive session 'ghost'/)
    expect(asked).toEqual([])

    await result.registry.archiveSession(brandString<SessionId>('known'))
    expect(asked).toEqual(['known'])
    expect(result.registry.archivedSessionIds).toEqual(['known'])
  })

  it('restores the archive set across restarts and defaults it for pre-field media', async () => {
    const dir = await makeDir('archive-restart')
    const pool = new MemoryMediaPool()
    const first = await harness({ pool, sessions: [header('s1', dir, 100)] })
    await first.registry.archiveSession(brandString<SessionId>('s1'))
    await first.fiber.dispose()

    const second = await harness({ pool, sessions: [header('s1', dir, 100)] })
    expect(second.registry.archivedSessionIds).toEqual(['s1'])
    await second.fiber.dispose()

    // A medium written before the field existed parses through the schema default.
    const legacyId = brandString<WorkspaceId>('00000000-0000-4000-8000-00000000000a')
    const legacy = storedPool(
      [[legacyId, record(dir, [])]],
      { initialized: true, workspaceIds: [legacyId] },
    )
    const upgraded = await harness({ pool: legacy })
    expect(upgraded.registry.archivedSessionIds).toEqual([])
  })
})

describe('registry-global session unarchive', () => {
  it('unarchives durably in order, idempotently skips absent ids, and leaves accounting untouched', async () => {
    const dir = await makeDir('unarchive-home')
    const result = await harness({
      sessions: [header('one', dir, 100), header('two', dir, 200), header('three', dir, 300)],
    })
    const workspace = result.registry.list()[0]!
    await result.registry.archiveSession(brandString<SessionId>('one'))
    await result.registry.archiveSession(brandString<SessionId>('two'))
    await result.registry.archiveSession(brandString<SessionId>('three'))
    expect(result.registry.archivedSessionIds).toEqual(['one', 'two', 'three'])

    await result.registry.unarchiveSession(brandString<SessionId>('two'))
    // Removal keeps the survivors in archive order.
    expect(result.registry.archivedSessionIds).toEqual(['one', 'three'])
    // Unarchiving is a display-set write: the workspace account keeps the id.
    expect(workspace.sessionIds).toContain('two')
    expect(storedState(result.pool).archivedSessionIds).toEqual(['one', 'three'])
    const changesAfterFirst = result.changes.filter(change => change.table === '').length

    await result.registry.unarchiveSession(brandString<SessionId>('two'))
    expect(result.registry.archivedSessionIds).toEqual(['one', 'three'])
    // The absent-id repeat neither rewrites the medium nor emits a change.
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)

    await result.registry.unarchiveSession(brandString<SessionId>('never-archived'))
    expect(result.registry.archivedSessionIds).toEqual(['one', 'three'])
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)
  })

  it('unarchives an entry whose session is gone without consulting session persistence', async () => {
    const dir = await makeDir('unarchive-vanished')
    const result = await harness({ sessions: [header('vanished', dir, 100)] })
    await result.registry.archiveSession(brandString<SessionId>('vanished'))
    result.setSessions([])
    const listingsBefore = result.list.mock.calls.length
    result.list.mockRejectedValueOnce(new Error('persistence backend down'))

    // Removing an id cannot introduce an unknown one, so the archive entry
    // resolves even though no session backs it and no listing runs.
    await expect(result.registry.unarchiveSession(brandString<SessionId>('vanished'))).resolves.toBeUndefined()
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(result.list.mock.calls.length).toBe(listingsBefore)
  })

  it('keeps the surviving archive set across restarts', async () => {
    const dir = await makeDir('unarchive-restart')
    const pool = new MemoryMediaPool()
    const sessions = [header('kept', dir, 100), header('restored', dir, 200)]
    const first = await harness({ pool, sessions })
    await first.registry.archiveSession(brandString<SessionId>('kept'))
    await first.registry.archiveSession(brandString<SessionId>('restored'))
    await first.registry.unarchiveSession(brandString<SessionId>('restored'))
    await first.fiber.dispose()

    const second = await harness({ pool, sessions })
    expect(second.registry.archivedSessionIds).toEqual(['kept'])
  })
})

describe('registry-global session pin', () => {
  it('pins durably in prepend order, idempotently skips repeats, and leaves accounting untouched', async () => {
    const dir = await makeDir('pin-home')
    const result = await harness({ sessions: [header('first', dir, 100), header('second', dir, 200)] })
    const workspace = result.registry.list()[0]!
    expect(result.registry.pinnedSessionIds).toEqual([])

    await result.registry.pinSession(brandString<SessionId>('first'))
    expect(result.registry.pinnedSessionIds).toEqual(['first'])
    const firstEntry = result.registry.pinnedSessionIds[0]!
    expect(firstEntry).toEqual(brandString<SessionId>('first'))
    // Pinning is a display-set write: the workspace account keeps the id.
    expect(workspace.sessionIds).toContain('first')
    expect(storedState(result.pool).pinnedSessionIds).toEqual([firstEntry])
    const changesAfterFirst = result.changes.filter(change => change.table === '').length

    await result.registry.pinSession(brandString<SessionId>('first'))
    expect(result.registry.pinnedSessionIds).toEqual([firstEntry])
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)

    // The most recent pin lands first (display order).
    await result.registry.pinSession(brandString<SessionId>('second'))
    expect(result.registry.pinnedSessionIds).toEqual(['second', 'first'])
    expect(storedState(result.pool).pinnedSessionIds).toEqual([
      brandString<SessionId>('second'), brandString<SessionId>('first'),
    ])
  })

  it('rejects pinning archived and unknown sessions without writing', async () => {
    const dir = await makeDir('pin-rejects')
    const result = await harness({ sessions: [header('stored', dir, 100)] })
    await result.registry.archiveSession(brandString<SessionId>('stored'))

    await expect(result.registry.pinSession(brandString<SessionId>('stored')))
      .rejects.toThrow(/cannot pin session 'stored': the session is archived/)
    await expect(result.registry.pinSession(brandString<SessionId>('ghost')))
      .rejects.toThrow(/cannot pin session 'ghost'/)
    expect(storedState(result.pool).pinnedSessionIds).toEqual([])
  })

  it('propagates a persistence-listing failure instead of reporting an unknown session', async () => {
    const result = await harness({ sessions: [] })
    result.list.mockRejectedValueOnce(new Error('persistence backend down'))
    // The storage fault is the error — never WorkspaceUnknownSessionError,
    // which the API layer would misreport as session-not-found.
    await expect(result.registry.pinSession(brandString<SessionId>('unlisted')))
      .rejects.toThrow(/persistence backend down/)
    expect(storedState(result.pool).pinnedSessionIds).toEqual([])
  })

  it('archiving drops the pin in the same durable write', async () => {
    const dir = await makeDir('pin-then-archive')
    const result = await harness({ sessions: [header('s1', dir, 100), header('s2', dir, 200)] })
    await result.registry.pinSession(brandString<SessionId>('s1'))
    await result.registry.pinSession(brandString<SessionId>('s2'))

    await result.registry.archiveSession(brandString<SessionId>('s1'))
    expect(result.registry.pinnedSessionIds).toEqual(['s2'])
    expect(result.registry.archivedSessionIds).toEqual(['s1'])
    const stored = storedState(result.pool)
    expect(stored.pinnedSessionIds).toEqual(['s2'])
    expect(stored.archivedSessionIds).toEqual(['s1'])
  })

  it('restores the pin set across restarts', async () => {
    const dir = await makeDir('pin-restart')
    const pool = new MemoryMediaPool()
    const sessions = [header('kept', dir, 100)]
    const first = await harness({ pool, sessions })
    await first.registry.pinSession(brandString<SessionId>('kept'))
    const pinned = [...first.registry.pinnedSessionIds]
    await first.fiber.dispose()

    const second = await harness({ pool, sessions })
    expect(second.registry.pinnedSessionIds).toEqual(pinned)
  })

})

describe('registry-global session unpin', () => {
  it('unpins durably in place and idempotently skips absent ids', async () => {
    const dir = await makeDir('unpin-home')
    const result = await harness({
      sessions: [header('one', dir, 100), header('two', dir, 200), header('three', dir, 300)],
    })
    await result.registry.pinSession(brandString<SessionId>('one'))
    await result.registry.pinSession(brandString<SessionId>('two'))
    await result.registry.pinSession(brandString<SessionId>('three'))
    expect(result.registry.pinnedSessionIds).toEqual(['three', 'two', 'one'])

    await result.registry.unpinSession(brandString<SessionId>('two'))
    // Removal keeps the survivors in pin order.
    expect(result.registry.pinnedSessionIds).toEqual(['three', 'one'])
    expect(storedState(result.pool).pinnedSessionIds).toEqual(['three', 'one'])
    const changesAfterFirst = result.changes.filter(change => change.table === '').length

    await result.registry.unpinSession(brandString<SessionId>('two'))
    expect(result.registry.pinnedSessionIds).toEqual(['three', 'one'])
    // The absent-id repeat neither rewrites the medium nor emits a change.
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)
  })

  it('unpins an entry whose session is gone without consulting session persistence', async () => {
    const dir = await makeDir('unpin-vanished')
    const result = await harness({ sessions: [header('vanished', dir, 100)] })
    await result.registry.pinSession(brandString<SessionId>('vanished'))
    result.setSessions([])
    const listingsBefore = result.list.mock.calls.length
    result.list.mockRejectedValueOnce(new Error('persistence backend down'))

    // Removing an id cannot introduce an unknown one, so the pin entry
    // resolves even though no session backs it and no listing runs.
    await expect(result.registry.unpinSession(brandString<SessionId>('vanished'))).resolves.toBeUndefined()
    expect(result.registry.pinnedSessionIds).toEqual([])
    expect(result.list.mock.calls.length).toBe(listingsBefore)
  })
})

describe('first-use Workspace preparation', () => {
  const contexts: Context[] = []

  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  })

  async function firstUse(options: HarnessOptions = {}) {
    const directoryRoot = await makeDir('first-use')
    const result = await harness({ liveSessions: [], ...options })
    contexts.push(result.ctx)
    const resolveDirectory = vi.fn(async () => join(directoryRoot, 'nested', 'Workspace'))
    return { ...result, directoryRoot, resolveDirectory }
  }

  it('creates parent directories and resolves only one directory for concurrent initialization', async () => {
    const h = await firstUse()
    const laterDirectory = vi.fn(async () => { throw new Error('directory lookup unavailable') })
    const [first, repeated] = await Promise.all([
      h.registry.initializeDefault(h.resolveDirectory), h.registry.initializeDefault(laterDirectory),
    ])
    expect(first).toBeDefined()
    expect(repeated).toBe(first)
    expect(h.resolveDirectory).toHaveBeenCalledOnce()
    expect(laterDirectory).not.toHaveBeenCalled()
    expect(first?.path).toBe(await realpath(join(h.directoryRoot, 'nested', 'Workspace')))
    // The caller supplies no title: the initial one is the directory's final segment.
    expect(first?.title).toBe('Workspace')
    expect(h.registry.list()).toEqual([first])
    expect(storedState(h.pool).defaultWorkspaceId).toBe(first?.id)
    expect(h.ctx.sessions.list()).toEqual([])
    expect(h.open).not.toHaveBeenCalled()
  })

  it('reuses an existing directory without changing its contents', async () => {
    const h = await firstUse()
    const directory = join(h.directoryRoot, 'nested', 'Workspace')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'keep.txt'), 'keep')
    expect((await h.registry.initializeDefault(h.resolveDirectory))?.path).toBe(directory)
    const { readFile } = await import('node:fs/promises')
    expect(await readFile(join(directory, 'keep.txt'), 'utf8')).toBe('keep')
  })

  it('leaves initialization retryable when directory resolution fails', async () => {
    const h = await firstUse()
    h.resolveDirectory.mockRejectedValueOnce(new Error('lookup unavailable'))
    await expect(h.registry.initializeDefault(h.resolveDirectory)).rejects.toThrow('lookup unavailable')
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
    expect(await h.registry.initializeDefault(h.resolveDirectory)).toBeDefined()
  })

  it('rejects a relative candidate before creating its directory', async () => {
    const h = await firstUse()
    const candidate = join(h.directoryRoot, 'relative')
    h.resolveDirectory.mockResolvedValueOnce(relative(h.directoryRoot, candidate))
    await expect(h.registry.initializeDefault(h.resolveDirectory)).rejects.toThrow('fully qualified')
    await expect(realpath(candidate)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(h.registry.list()).toEqual([])
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
  })

  it('keeps the initialization marker across deletion and restart', async () => {
    const h = await firstUse()
    const workspace = (await h.registry.initializeDefault(h.resolveDirectory))!
    await workspace.setTitle('Renamed')
    expect((await h.registry.initializeDefault(h.resolveDirectory))?.title).toBe('Renamed')
    await h.registry.delete(workspace.id)
    await h.ctx.fiber.dispose()
    const restarted = await firstUse({ pool: h.pool })
    await expect(restarted.registry.initializeDefault(restarted.resolveDirectory)).resolves.toBeUndefined()
    expect(storedState(h.pool).defaultWorkspaceId).toBe(workspace.id)
    expect(restarted.registry.list()).toEqual([])
    expect(restarted.resolveDirectory).not.toHaveBeenCalled()
  })

  it.each(['persisted', 'live', 'archived'] as const)('refuses automatic creation for a %s cwd-less Session', async (kind) => {
    const history = header('old')
    const h = await firstUse(kind === 'persisted' ? { sessions: [history] } : { liveSessions: [history] })
    if (kind === 'archived') await h.registry.archiveSession(history.id)
    await expect(h.registry.initializeDefault(h.resolveDirectory)).resolves.toBeUndefined()
    expect(h.registry.list()).toEqual([])
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
    expect(h.resolveDirectory).not.toHaveBeenCalled()
  })

  it('refuses a non-empty Workspace list and newly persisted history', async () => {
    const h = await firstUse()
    const explicit = await h.registry.create(h.directoryRoot)
    await expect(h.registry.initializeDefault(h.resolveDirectory)).resolves.toBeUndefined()
    await h.registry.delete(explicit.id)
    h.setSessions([header('arrived')])
    await expect(h.registry.initializeDefault(h.resolveDirectory)).resolves.toBeUndefined()
  })

  it('fails on a same-path file and remains eligible after it is removed', async () => {
    const h = await firstUse()
    const parent = join(h.directoryRoot, 'nested')
    await mkdir(parent)
    const path = join(parent, 'Workspace')
    await writeFile(path, 'occupied')
    await expect(h.registry.initializeDefault(h.resolveDirectory)).rejects.toThrow()
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
    expect(h.registry.list()).toEqual([])
    await rm(path)
    expect((await h.registry.initializeDefault(h.resolveDirectory))?.path).toBe(path)
  })

  it('titles the Workspace after the requested directory when that path is a symlink', async () => {
    const h = await firstUse()
    const target = join(h.directoryRoot, 'elsewhere')
    await mkdir(target)
    await mkdir(join(h.directoryRoot, 'nested'))
    await symlink(target, join(h.directoryRoot, 'nested', 'Workspace'))
    const workspace = await h.registry.initializeDefault(h.resolveDirectory)
    expect(workspace?.path).toBe(await realpath(target))
    // Not 'elsewhere': the title names the directory the caller asked for, so
    // the caller can still recognize a Workspace it has not renamed.
    expect(workspace?.title).toBe('Workspace')
  })

  it.each(['persisted', 'live'] as const)('refuses registration when a %s Session appears during directory preparation', async (kind) => {
    const h = await firstUse()
    const arrived = header('arrived-during-preparation')
    if (kind === 'persisted') {
      h.list.mockResolvedValueOnce([]).mockResolvedValueOnce([
        { header: arrived, revision: brandString<SessionPersistenceRevision>('arrived-revision') },
      ])
    } else {
      vi.spyOn(h.ctx.sessions, 'list').mockReturnValueOnce([]).mockReturnValueOnce([{ header: arrived }] as never)
    }
    await expect(h.registry.initializeDefault(h.resolveDirectory)).resolves.toBeUndefined()
    expect(h.registry.list()).toEqual([])
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
  })

  it('does not infer an empty live Session store when the peer is unavailable', async () => {
    const h = await harness()
    contexts.push(h.ctx)
    const resolveDirectory = vi.fn(async () => { throw new Error('unexpected directory lookup') })
    await expect(h.registry.initializeDefault(resolveDirectory)).rejects.toThrow('Session store')
    expect(resolveDirectory).not.toHaveBeenCalled()
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
  })

  it('rolls back a failed final marker write and allows a retry', async () => {
    const pool = new MemoryMediaPool()
    const h = await firstUse({ pool, backend: selectiveFailureBackend(pool, { globalAt: 3 }) })
    await expect(h.registry.initializeDefault(h.resolveDirectory)).rejects.toThrow('marker failure')
    expect(h.registry.list()).toEqual([])
    expect(storedState(pool).defaultWorkspaceId).toBeUndefined()
    await expect(realpath(join(h.directoryRoot, 'nested', 'Workspace'))).resolves.toBe(join(h.directoryRoot, 'nested', 'Workspace'))
    expect(await h.registry.initializeDefault(h.resolveDirectory)).toBeDefined()
  })
})

// The registry knows no family: the providers merge theirs, and this suite merges its own.
declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    probe: true
    'probe-items': true
  }
}

describe('archive follow-up lifecycle', () => {
  it('dispatches only after durability and waits before unarchiving', async () => {
    const result = await harness({ sessions: [header('cleanup')] })
    try {
      const archived = vi.fn(() => {
        expect(result.registry.archivedSessionIds).toContain('cleanup')
        expect(storedState(result.pool).archivedSessionIds).toContain('cleanup')
      })
      result.ctx.on('workspace/session-archived', archived)
      await result.registry.archiveSession(brandString<SessionId>('cleanup'))
      await result.registry.archiveSession(brandString<SessionId>('cleanup'))
      expect(archived).toHaveBeenCalledTimes(1)
      const entered = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      result.ctx.on('workspace/session-unarchiving', async () => {
        entered.resolve(undefined)
        await release.promise
      })
      const unarchive = result.registry.unarchiveSession(brandString<SessionId>('cleanup'))
      await entered.promise
      expect(result.registry.archivedSessionIds).toContain('cleanup')
      release.resolve(undefined)
      await unarchive
      expect(result.registry.archivedSessionIds).toEqual([])
    } finally { await result.ctx.fiber.dispose() }
  })

  it('retains successful archival when follow-up admission fails', async () => {
    const result = await harness({ sessions: [header('cleanup-error')] })
    try {
      const warning = vi.spyOn(result.ctx.logger, 'warn').mockImplementation(() => {})
      result.ctx.on('workspace/session-archived', () => { throw new Error('inspection unavailable') })
      await result.registry.archiveSession(brandString<SessionId>('cleanup-error'))
      expect(storedState(result.pool).archivedSessionIds).toEqual(['cleanup-error'])
      expect(warning).toHaveBeenCalled()
    } finally { await result.ctx.fiber.dispose() }
  })
})
