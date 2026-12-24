/**
 * Package-private workspace entity: the single {@link Workspace}
 * implementation. Holds a record snapshot that is swapped in place after each
 * durable mutation. The registry's membership queue orders validation, the
 * record write and publication of its membership index.
 * Not re-exported from the package entrypoint — consumers see only the
 * `Workspace` interface.
 * @module @deepseek-ai/dsh-workspace/src/entity
 */

import { stat } from 'node:fs/promises'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { candidateMatches, inspectHeader, type IndexedSession } from './membership.ts'
import type { WorkspaceRecord } from './spec.ts'
import type { Workspace, WorkspaceId, WorkspaceRelocatedEvent } from './types.ts'
import { isInvalidDirectoryCode, realpathNormalize } from './paths.ts'

/** An insertSessionBefore request named a session or anchor not on the account (storage failures stay plain errors). */
export class WorkspaceMoveInvalidError extends Error {
  /**
   * @param message - Which id was unaccounted and where.
   */
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceMoveInvalidError'
  }
}

/** Registry-owned accounting operations and committed header observations. */
export interface WorkspaceEntityHost {
  /**
   * Resolve the open `workspaces` table.
   * @returns the table; throws while the registry has not started yet.
   */
  table(): KvTable<WorkspaceId, WorkspaceRecord>

  /** Committed observations shared by all Workspace projections. */
  readonly index: Map<SessionId, IndexedSession>

  /**
   * Read one live, indexed or persisted header without updating the index.
   * @param id - The session whose header to read.
   * @param storedHeaders - Optional pre-fetched stored header map for batch staging.
   * @returns the header, or undefined on a definite miss. Persistence failures reject.
   */
  readSessionHeader(
    id: SessionId,
    storedHeaders?: ReadonlyMap<SessionId, SessionHeader>,
  ): Promise<SessionHeader | undefined>

  /**
   * Order an entity write with other account and registration changes.
   * @param id - Workspace registration required at this queue slot.
   * @param operation - Validation, durable write, and publication at this queue slot.
   * @returns settlement of the operation.
   */
  enqueue(id: WorkspaceId, operation: () => Promise<void>): Promise<void>

  /**
   * Check all durable accounts, including candidates filtered from the visible projection.
   * @param id - Session not already accounted by the attaching Workspace.
   */
  assertUnowned(id: SessionId): void

  /**
   * Find another Workspace currently owning `canonical`, if any.
   * @param canonical - Canonical directory path to check.
   * @param excludeId - Workspace whose own path is being updated.
   * @returns the owning Workspace id, or undefined when unclaimed.
   */
  pathOwner(canonical: string, excludeId: WorkspaceId): WorkspaceId | undefined

  /**
   * Notify registry listeners after a Workspace's canonical path changed durably.
   * @param changes - Committed relocation changes.
   */
  notifyRelocated(changes: readonly WorkspaceRelocatedEvent[]): Promise<void>
}

/** Abort a table update without a write or change notification. */
const unchangedSentinel = new Error('workspace record unchanged (internal sentinel)')

/** Compute the updated record after moving `record.path` to `canonical`. */
function relocatedRecord(record: WorkspaceRecord, canonical: string): WorkspaceRecord {
  if (record.path === canonical) return record
  const previousPaths = [
    ...(record.previousPaths ?? []).filter(entry => entry !== canonical),
    record.path,
  ]
  return { ...record, path: canonical, previousPaths }
}

/** The single {@link Workspace} implementation; constructed only by the registry. */
export class WorkspaceEntity implements Workspace {
  private record: WorkspaceRecord

  /**
   * @param host - Registry-owned table, session-path index, and header reads.
   * @param id - The record's stable id.
   * @param record - The validated record snapshot loaded or just written.
   */
  constructor(
    private readonly host: WorkspaceEntityHost,
    readonly id: WorkspaceId,
    record: WorkspaceRecord,
  ) {
    this.record = record
  }

  get path(): string {
    return this.record.path
  }

  get previousPaths(): readonly string[] {
    return this.record.previousPaths?.slice() ?? []
  }

  get title(): string {
    return this.record.title
  }

  get createdAt(): string {
    return this.record.createdAt
  }

  get updatedAt(): string {
    return this.record.updatedAt
  }

  /** Internal snapshot for batch-relocation rollback. */
  get snapshot(): WorkspaceRecord {
    return this.record
  }

  /**
   * Restore a prior record snapshot after a failed batch rollback.
   * @param record - Prior durable record snapshot to restore.
   */
  restoreRecord(record: WorkspaceRecord): void {
    this.record = record
  }

  get sessionIds(): readonly SessionId[] {
    return this.projectMembers(header => header.id)
  }

  /** Reads the registry's startup and attach-time header index without persistence I/O. */
  getSessionHeaders(): readonly SessionHeader[] {
    return this.projectMembers(header => header)
  }

  private projectMembers<T>(select: (header: SessionHeader) => T): T[] {
    const members: T[] = []
    for (const id of this.record.sessionIds) {
      const entry = this.host.index.get(id)
      if (entry !== undefined && candidateMatches(entry, this.record)) members.push(select(entry.header))
    }
    return members
  }

  async setTitle(title: string): Promise<void> {
    await this.mutate(record => ({ ...record, title }))
  }

  /**
   * Stage fresh header observations for every accounted Session before a durable
   * relocation write so operational inspection faults abort without pruning.
   * @param storedHeaders - Optional pre-fetched stored header map shared across a batch.
   * @returns staged header observations keyed by Session id.
   */
  async prepareRelocate(
    storedHeaders?: ReadonlyMap<SessionId, SessionHeader>,
  ): Promise<Map<SessionId, IndexedSession>> {
    const staged = new Map<SessionId, IndexedSession>()
    for (const id of this.record.sessionIds) {
      const header = await this.host.readSessionHeader(id, storedHeaders)
      if (header !== undefined) staged.set(id, await inspectHeader(header, 'relocate'))
    }
    return staged
  }

  /**
   * Commit a relocation after the registry serialized validation, collision checks,
   * and staged header observation.
   * @param canonical - validated canonical target directory.
   * @param staged - staged observations for accounted Sessions.
   * @param publishIndex - whether to publish `staged` into the shared index immediately.
   * @returns the prior path and whether the durable path changed.
   */
  async applyRelocate(
    canonical: string,
    staged: ReadonlyMap<SessionId, IndexedSession>,
    publishIndex = true,
  ): Promise<{ readonly previousPath: string; readonly changed: boolean }> {
    const previousPath = this.record.path
    await this.commit(record => relocatedRecord(record, canonical), staged, publishIndex)
    return { previousPath, changed: previousPath !== this.record.path }
  }

  attachSession(sessionId: SessionId): Promise<void> {
    return this.host.enqueue(this.id, async () => {
      if (this.record.sessionIds.includes(sessionId)) {
        await this.commit(record => record)
        return
      }
      this.host.assertUnowned(sessionId)
      const header = await this.host.readSessionHeader(sessionId)
      if (header === undefined) {
        throw /* plain-error: workspace persistence miss matching existing attachSession validation errors */ new Error(`cannot validate session '${sessionId}': session persistence holds no such session`)
      }
      if (header.cwd === undefined) {
        throw new Error(
          `cannot attach session '${sessionId}' to workspace '${this.record.path}': `
          + 'its stored header carries no cwd to validate against',
        )
      }
      let cwd: string
      try {
        cwd = await realpathNormalize(header.cwd)
      } catch (error) {
        throw new Error(
          `cannot attach session '${sessionId}' to workspace '${this.record.path}': `
          + `its cwd '${header.cwd}' does not resolve, so it cannot be validated`,
          { cause: error },
        )
      }
      if (!(await stat(cwd)).isDirectory()) {
        throw new Error(
          `cannot attach session '${sessionId}' to workspace '${this.record.path}': `
          + `its cwd '${header.cwd}' is not a directory`,
        )
      }
      let adoptCanonical = false
      const previousPath = this.record.path
      if (cwd !== this.record.path) {
        // A workspace directory moved across volumes and replaced with a junction or
        // symlink resolves to `cwd`; adopt the canonical path once when unclaimed.
        const canonicalRecord = await this.canonicalRecordPath()
        if (canonicalRecord !== cwd || this.host.pathOwner(cwd, this.id) !== undefined) {
          throw new Error(
            `cannot attach session '${sessionId}' to workspace '${this.record.path}': `
            + `its cwd resolves to '${cwd}'`,
          )
        }
        adoptCanonical = true
      }
      await this.commit((record) => {
        const base = adoptCanonical ? relocatedRecord(record, cwd) : record
        return { ...base, sessionIds: [sessionId, ...base.sessionIds] }
      }, new Map([[sessionId, { header, kind: 'directory', path: cwd }]]))
      if (adoptCanonical) {
        await this.host.notifyRelocated([{ workspaceId: this.id, previousPath, path: cwd }])
      }
    })
  }

  async insertSessionBefore(sessionId: SessionId, beforeSessionId?: SessionId): Promise<void> {
    await this.mutate((record) => {
      if (!record.sessionIds.includes(sessionId)) {
        throw new WorkspaceMoveInvalidError(
          `cannot move session '${sessionId}' in workspace '${record.path}': the session is not accounted`,
        )
      }
      if (beforeSessionId !== undefined && !record.sessionIds.includes(beforeSessionId)) {
        throw new WorkspaceMoveInvalidError(
          `cannot move session '${sessionId}' before '${beforeSessionId}' in workspace '${record.path}': `
          + 'the anchor session is not accounted',
        )
      }
      if (beforeSessionId === sessionId) return record
      const without = record.sessionIds.filter(id => id !== sessionId)
      const at = beforeSessionId === undefined ? without.length : without.indexOf(beforeSessionId)
      const sessionIds = [...without.slice(0, at), sessionId, ...without.slice(at)]
      return sessionIds.every((id, index) => id === record.sessionIds[index])
        ? record
        : { ...record, sessionIds }
    })
  }

  async detachSession(sessionId: SessionId): Promise<void> {
    await this.mutate(record => record.sessionIds.includes(sessionId)
      ? { ...record, sessionIds: record.sessionIds.filter(id => id !== sessionId) }
      : record)
  }

  async status(): Promise<'ok' | 'missing-dir'> {
    try {
      return (await stat(this.record.path)).isDirectory() ? 'ok' : 'missing-dir'
    } catch {
      // Any stat failure (ENOENT, dangling parent, permission loss) means the
      // directory is not usable right now; the record itself never mutates.
      return 'missing-dir'
    }
  }

  private async canonicalRecordPath(): Promise<string | undefined> {
    try {
      return await realpathNormalize(this.record.path)
    } catch (error) {
      if (isInvalidDirectoryCode((error as NodeJS.ErrnoException).code)) return undefined
      throw error
    }
  }

  private mutate(fn: (record: WorkspaceRecord) => WorkspaceRecord): Promise<void> {
    return this.host.enqueue(this.id, () => this.commit(fn))
  }

  /** Commit from inside the registry queue; a failed write publishes neither the record nor staged observations. */
  private async commit(
    fn: (record: WorkspaceRecord) => WorkspaceRecord,
    staged?: ReadonlyMap<SessionId, IndexedSession>,
    publishIndex = true,
  ): Promise<void> {
    try {
      this.record = await this.host.table().update(this.id, (current) => {
        const changed = fn(current)
        const sessionIds = changed.sessionIds.filter(
          id => candidateMatches(staged?.get(id) ?? this.host.index.get(id), changed),
        )
        if (changed === current && sessionIds.length === current.sessionIds.length
          && (staged === undefined || this.sessionIds.length === sessionIds.length)) {
          throw unchangedSentinel
        }
        return { ...changed, sessionIds, updatedAt: new Date().toISOString() }
      })
    } catch (error) {
      if (error !== unchangedSentinel) throw error
    }
    if (publishIndex && staged !== undefined) {
      for (const [id, entry] of staged) this.host.index.set(id, entry)
    }
  }
}
