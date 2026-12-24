/**
 * Workspace entity registry (`ctx.workspaceRegistry`): durable workspace records,
 * stable registry order, and header-validated session membership over the
 * domain data form.
 * @module @deepseek-ai/dsh-workspace
 */

import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mkdir, stat } from 'node:fs/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import pLimit, { type LimitFunction } from 'p-limit'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { DomainGlobal, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { WorkspaceEntity } from './entity.ts'
import type { WorkspaceEntityHost } from './entity.ts'
import { candidateMatches, inspectCwd, type IndexedSession, type ObservedCwd } from './membership.ts'
import { defaultWorkspaceTitle, fullyQualifiedWorkspacePath, realpathNormalize, relocationDirectory } from './paths.ts'
import { workspaceDomainSpec } from './spec.ts'
import type { WorkspaceDomainState, WorkspaceRecord } from './spec.ts'
import type {
  SessionActivity, Workspace, WorkspaceId as WorkspaceIdBrand,
  WorkspaceRelocatedEvent, WorkspaceRelocateEntry,
} from './types.ts'

export { WorkspaceMoveInvalidError } from './entity.ts'
export type {
  SessionActivity, SessionActivityItem, SessionActivityKind, SessionActivityKindMap, Workspace,
  WorkspaceRelocatedEvent, WorkspaceRelocateEntry,
} from './types.ts'
export { workspaceDomainState, workspaceRecord, workspaceDomainSpec } from './spec.ts'
export type { WorkspaceDomainState, WorkspaceRecord } from './spec.ts'
export { realpathNormalize, WorkspaceInvalidPathError } from './paths.ts'

/** Identifies one workspace record (see `src/types.ts` for the brand rationale). */
export type WorkspaceId = WorkspaceIdBrand

/**
 * Brand a string as a {@link WorkspaceId}.
 * @param id - Raw workspace id string.
 * @returns the same string, branded at compile time.
 */
export function WorkspaceId(id: string): WorkspaceId {
  return id as WorkspaceId
}

/**
 * An archiveSession or pinSession request named a session neither live nor in
 * session persistence — a definite miss only; storage faults propagate as
 * themselves.
 */
export class WorkspaceUnknownSessionError extends Error {
  /**
   * @param sessionId - The unknown session id.
   * @param verb - The registry operation that named the session.
   */
  constructor(readonly sessionId: SessionId, verb: 'archive' | 'pin') {
    super(`cannot ${verb} session '${sessionId}': live sessions and session persistence hold no such session`)
    this.name = 'WorkspaceUnknownSessionError'
  }
}

/**
 * An archiveSession request named a session that at least one
 * `workspace/session-activity` listener reported active. Nothing was written;
 * `activity` names what must stop before the session can be archived.
 */
export class WorkspaceActiveSessionError extends Error {
  /**
   * @param sessionId - The active session id.
   * @param activity - The reported activity, in listener order.
   */
  constructor(readonly sessionId: SessionId, readonly activity: readonly SessionActivity[]) {
    super(`cannot archive session '${sessionId}': the session is active (${activity.map(entry => entry.kind).join(', ')})`)
    this.name = 'WorkspaceActiveSessionError'
  }
}

/** A pinSession request named a session currently in the archive set; pinning and archival are mutually exclusive. */
export class WorkspaceArchivedSessionPinError extends Error {
  /**
   * @param sessionId - The archived session id.
   */
  constructor(readonly sessionId: SessionId) {
    super(`cannot pin session '${sessionId}': the session is archived`)
    this.name = 'WorkspaceArchivedSessionPinError'
  }
}

/** One active member that refused {@link WorkspaceRegistry.archiveAllSessions}. */
export interface ActiveWorkspaceSession {
  readonly sessionId: SessionId
  /** Activity the `workspace/session-activity` providers reported, in listener order. */
  readonly activity: readonly SessionActivity[]
}

/**
 * An archiveAllSessions request found at least one member that a
 * `workspace/session-activity` listener reported active. Nothing was written;
 * `sessions` lists every active member with what must stop first.
 */
export class WorkspaceActiveSessionsError extends Error {
  /**
   * @param workspaceId - The Workspace whose Sessions were requested.
   * @param sessions - Every active member, in Workspace order.
   */
  constructor(readonly workspaceId: WorkspaceId, readonly sessions: readonly ActiveWorkspaceSession[]) {
    super(`cannot archive the sessions of workspace '${workspaceId}': `
      + `${String(sessions.length)} session(s) are active (${sessions.map(entry => entry.sessionId).join(', ')})`)
    this.name = 'WorkspaceActiveSessionsError'
  }
}

/** A workspace reorder named a source or anchor absent from the durable registry order. */
export class WorkspaceOrderInvalidError extends Error {
  /**
   * @param workspaceId - Missing source or anchor id.
   */
  constructor(readonly workspaceId: WorkspaceId) {
    super(`cannot reorder unknown workspace '${workspaceId}'`)
    this.name = 'WorkspaceOrderInvalidError'
  }
}

/** A relocate request named a workspace id absent from the registry. */
export class WorkspaceNotFoundError
  extends /* plain-error: workspace domain error routed by instanceof */ Error {
  /**
   * @param workspaceId - Missing workspace id.
   */
  constructor(readonly workspaceId: WorkspaceId) {
    super(`cannot relocate unknown workspace '${workspaceId}'`)
    this.name = 'WorkspaceNotFoundError'
  }
}

/** A relocate request targeted a canonical path already owned by another workspace. */
export class WorkspacePathConflictError
  extends /* plain-error: workspace domain error routed by instanceof */ Error {
  /**
   * @param workspaceId - Workspace being relocated.
   * @param path - Canonical destination path already owned.
   * @param ownerId - Workspace currently owning `path`.
   */
  constructor(
    readonly workspaceId: WorkspaceId,
    readonly path: string,
    readonly ownerId: WorkspaceId,
  ) {
    super(`cannot relocate workspace '${workspaceId}' to '${path}': workspace '${ownerId}' already owns that path`)
    this.name = 'WorkspacePathConflictError'
  }
}

/** The session an archive request is about to write into the archive set. */
export interface SessionActivityRequest {
  readonly sessionId: SessionId
}

/** Caller choices for {@link WorkspaceRegistry.archiveSession}. */
export interface ArchiveSessionOptions {
  /**
   * Ask the composed providers to stop the session's running work instead of
   * refusing the archive because of it. The archive is written first, then
   * the stops are requested; running work is never awaited to settlement, and
   * a provider failure is logged without undoing the archive.
   */
  readonly stopActivity?: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    workspaceRegistry: WorkspaceRegistry
  }

  interface Events {
    /**
     * Ask the composed providers what still runs for a session before it is
     * archived. A listener prepends its own {@link SessionActivity} entries to
     * the result of `next()`; the registry's innermost callback returns an
     * empty list, so a composition without providers archives freely. Any
     * non-empty result refuses the archive without a write.
     * @param request - the session about to be archived.
     * @param next - delegate to the remaining providers.
     * @mode waterfall
     */
    'workspace/session-activity'(
      request: SessionActivityRequest,
      next: () => Promise<readonly SessionActivity[]>,
    ): Promise<readonly SessionActivity[]>
    /**
     * Stop a session's running work because the caller archived it with
     * `stopActivity`; the archive set is durable when this dispatches. Each
     * provider stops its own families — cancelling a turn, its subagent
     * descendants, owned jobs, or active schedules — through the same cancel
     * paths the user's own stop actions use, so the session log ends every
     * open turn regularly and a later unarchive can continue the
     * conversation. Listeners issue their stop requests without waiting for
     * running work to settle; a listener may await its own durability
     * barrier. A rejection is logged by the registry and does not undo the
     * archive.
     * @param request - the session being archived.
     * @mode parallel
     */
    'workspace/session-stop'(request: SessionActivityRequest): Promise<void> | void
    /**
     * Admit optional follow-up work after durable archival and any stop requests.
     * Dispatched inside the registry's write queue: a listener registers its work
     * and returns, and runs the work and any unbounded I/O afterwards. Listener
     * failures are logged without undoing archival. Listeners own and drain their background work.
     * @param request - newly archived Session; repeated archive requests do not dispatch.
     * @mode parallel
     */
    'workspace/session-archived'(request: SessionActivityRequest): Promise<void> | void
    /**
     * Cancel or settle archive follow-up work before making a Session available again.
     * A rejection retains the archived state.
     * @param request - Session about to leave the archive set.
     * @mode parallel
     */
    'workspace/session-unarchiving'(request: SessionActivityRequest): Promise<void> | void
    /**
     * Announce durable Workspace path relocations after record writes commit.
     * Listener failures are logged without undoing relocation.
     * @param changes - Relocated Workspaces with prior and current canonical paths.
     * @mode parallel
     */
    'workspace/relocated'(changes: readonly WorkspaceRelocatedEvent[]): Promise<void> | void
  }
}

/** Default maximum Session cwd resolutions in flight while indexing headers. */
const DEFAULT_INDEX_CONCURRENCY = 4

/** Workspace registry deployment policy. */
export interface Config {
  /**
   * Maximum Session cwd resolutions (`realpath` and `stat`) in flight while the
   * registry indexes Session headers. Defaults to 4.
   */
  readonly indexConcurrency?: number
}

interface BootstrapGroup {
  readonly path: string
  readonly headers: SessionHeader[]
  readonly newestAt: number
}

const sameIds = (left: readonly WorkspaceId[], right: readonly WorkspaceId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

const compareHeaders = (left: SessionHeader, right: SessionHeader): number =>
  right.createdAt - left.createdAt || String(left.id).localeCompare(String(right.id))

function filteredCandidateReason(entry: IndexedSession | undefined, workspacePath: string): string {
  if (entry === undefined) return 'session header is missing'
  if (entry.kind === 'directory') return `canonical cwd '${entry.path}' differs from workspace path '${workspacePath}'`
  /* v8 ignore next -- missing-directory candidates always pass candidateMatches. */
  return entry.kind === 'invalid' ? entry.reason : 'session directory is missing'
}

/**
 * Durable workspace registry. Startup waits for `sessionPersistence`, builds
 * one canonical-cwd header index, and completes the one-time history
 * bootstrap before the service becomes active. The persistence dependency is
 * mandatory so an unavailable peer can never be mistaken for an empty
 * history and commit the initialized marker.
 */
export class WorkspaceRegistry extends Service {
  static inject = ['storageDomain', 'sessionPersistence']

  static Config: z<Config, Required<Config>> = z.object({
    indexConcurrency: z.natural().min(1).default(DEFAULT_INDEX_CONCURRENCY),
  })

  private table?: KvTable<WorkspaceId, WorkspaceRecord>
  private global?: DomainGlobal<WorkspaceDomainState>
  private state?: WorkspaceDomainState
  /** Bounds Session cwd resolutions across concurrent header indexing. */
  private readonly indexLimit: LimitFunction
  private readonly entities = new Map<WorkspaceId, WorkspaceEntity>()
  private readonly index = new Map<SessionId, IndexedSession>()
  private operationTail: Promise<void> = Promise.resolve()
  private membershipTail: Promise<void> = Promise.resolve()

  private readonly host: WorkspaceEntityHost = {
    table: () => this.requireTable(),
    index: this.index,
    readSessionHeader: (id, storedHeaders) => this.readSessionHeader(id, storedHeaders),
    enqueue: (id, operation) => this.enqueueMembership(async () => {
      if (!this.entities.has(id)) throw /* plain-error: lifecycle guard after workspace deletion, matching registry invariant errors */ new Error(`workspace '${id}' is no longer registered`)
      await operation()
    }),
    assertUnowned: (id) => {
      for (const [ownerId, record] of this.requireTable().entries()) {
        if (record.sessionIds.includes(id)) {
          throw /* plain-error: single-owner accounting invariant error, matching validateStoredState */ new Error(`cannot attach session '${id}': it is already accounted by workspace '${ownerId}'`)
        }
      }
    },
    pathOwner: (canonical, excludeId) => {
      for (const other of this.entities.values()) {
        if (other.id !== excludeId && other.path === canonical) return other.id
      }
      return undefined
    },
    notifyRelocated: changes => this.dispatchRelocated(changes),
  }

  /**
   * @param ctx - the owning plugin context.
   * @param config - header indexing deployment policy.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'workspaceRegistry')
    this.indexLimit = pLimit(WorkspaceRegistry.Config(config).indexConcurrency)
  }

  /** Open the domain, finish bootstrap when required, and rebuild the ordered cache. */
  protected async [Service.init](): Promise<void> {
    const domain = await this.ctx.storageDomain.open(workspaceDomainSpec)
    this.ctx.effect(
      () => () => this.enqueueState(() => this.enqueueMembership(() => domain.close())),
      'workspace.domainClose',
    )
    this.table = domain.table('workspaces')
    this.global = domain.global
    this.state = domain.global.get()

    await this.recoverPendingMutation()
    this.validateStoredState(this.state)
    if (!this.state.initialized) {
      const headers = await this.listStoredHeaders()
      await this.replaceHeaderIndex(headers)
      await this.bootstrap(headers)
    } else if (this.table.size > 0) {
      await this.replaceHeaderIndex(await this.listStoredHeaders())
    }

    await this.indexLiveSessions()
    this.validateStoredState(this.requireState())
    this.rebuildEntities()
    this.reportFilteredCandidates()
  }

  /**
   * Create or reuse a workspace for an existing directory. The fully qualified
   * path is canonicalized through `fs.realpath`; a relative, nonexistent, or
   * non-directory path rejects. Repeated calls for the same canonical path
   * return the existing entity without changing its title.
   * A newly created workspace is prepended to the durable registry order.
   * Different canonical paths may share a display title.
   * @param path - Existing directory to own, in a fully qualified path spelling.
   * @param title - Display title used only when a new record is created.
   * @returns the existing or newly durable workspace.
   */
  // TODO: `title` lost its last production caller when the gateway's
  // create-by-name branch was deleted
  // (.agents/notes/archived/simplification/2026-07-31-one-route-to-add-a-workspace.md);
  // drop the parameter with its @param clause and the `create(path, title?)`
  // lines in this package's README pair.
  async create(path: string, title?: string): Promise<Workspace> {
    const canonical = await realpathNormalize(path)
    if (!(await stat(canonical)).isDirectory()) {
      throw new Error(`cannot create a workspace at '${canonical}': path is not a directory`)
    }
    return await this.enqueueRegistryMembership(() => this.createCanonical(canonical, title))
  }

  /**
   * Initialize the default Workspace only while both the registry and Session
   * history are empty. Repeated requests reuse its durable identity; deleting
   * that registration permanently disables automatic creation.
   * @param resolveDirectory - resolve the absolute directory; called only for
   * eligible creation, inside the registry mutation queue. Missing directories
   * are created recursively before registration, and the initial title is the
   * requested directory's own final segment — not the canonical one, so a
   * symlink at that path does not retitle the Workspace after its target.
   * After resolution, caller cancellation does not roll back creation or registration.
   * @returns the initialized Workspace, or undefined when automatic creation is ineligible.
   */
  initializeDefault(resolveDirectory: () => Promise<string>): Promise<Workspace | undefined> {
    return this.enqueueOperation(async () => {
      const state = this.requireState()
      if (state.defaultWorkspaceId !== undefined) return this.entities.get(state.defaultWorkspaceId)
      const sessions = this.ctx.get('sessions')
      if (sessions === undefined) throw new Error('default Workspace initialization requires the Session store')
      if (state.workspaceIds.length > 0 || state.archivedSessionIds.length > 0
        || sessions.list().length > 0 || (await this.listStoredHeaders()).length > 0) return undefined

      const path = await resolveDirectory()
      if (!fullyQualifiedWorkspacePath(path)) throw new TypeError(`Workspace path is not fully qualified: '${path}'`)
      await mkdir(path, { recursive: true })
      const canonical = await realpathNormalize(path)
      // A Session can start outside the registry queue while directory preparation awaits I/O.
      if ((await this.listStoredHeaders()).length > 0 || sessions.list().length > 0) return undefined
      return this.enqueueMembership(() => this.createCanonical(canonical, defaultWorkspaceTitle(path), true))
    })
  }

  /**
   * Look up a workspace by id.
   * @param id - Workspace id.
   * @returns the workspace, or `undefined` when unknown.
   */
  get(id: WorkspaceId): Workspace | undefined {
    return this.entities.get(id)
  }

  /**
   * Synchronous workspace projection in durable registry order. Every
   * entity's `sessionIds` getter is already filtered by the startup/live
   * canonical-cwd header index; this method performs no persistence reads.
   * @returns a fresh ordered array of workspace entities.
   */
  list(): Workspace[] {
    return this.requireState().workspaceIds.map((id) => {
      const entity = this.entities.get(id)
      if (entity === undefined) {
        throw new Error(`workspace registry order references missing workspace '${id}'`)
      }
      return entity
    })
  }

  /**
   * Delete one workspace registration while retaining its directory and every
   * session log. The durable order is updated before the table deletion; a
   * failed table write restores the prior order and keeps the entity
   * published. Unknown ids are an idempotent no-op for domain callers.
   * @param id - Workspace registration to remove.
   * @returns `true` when a record was deleted, `false` when it was unknown.
   */
  delete(id: WorkspaceId): Promise<boolean> {
    return this.enqueueRegistryMembership(() => this.deleteKnown(id))
  }

  /**
   * Move one Workspace's stored directory to another existing path. Rejects
   * with {@link WorkspaceNotFoundError} when the id is unknown,
   * {@link WorkspacePathConflictError} when another Workspace already owns
   * the canonical path, or {@link WorkspaceInvalidPathError} when the path is
   * not an existing directory. The prior canonical path is retained in
   * `previousPaths` so already accounted Sessions keep membership even if the
   * old directory still exists or reappears later.
   * @param id - Workspace registration to rewrite.
   * @param path - Existing directory in a fully qualified path spelling.
   * @returns the relocated Workspace.
   */
  relocate(id: WorkspaceId, path: string): Promise<Workspace> {
    return this.enqueueRegistryMembership(async () => {
      const entity = this.entities.get(id)
      if (entity === undefined) throw new WorkspaceNotFoundError(id)
      const canonical = await relocationDirectory(path)
      const owner = this.host.pathOwner(canonical, id)
      if (owner !== undefined) throw new WorkspacePathConflictError(id, canonical, owner)
      const staged = await entity.prepareRelocate(await this.storedHeaderMapFor([entity]))
      const { previousPath, changed } = await entity.applyRelocate(canonical, staged)
      if (changed) {
        await this.dispatchRelocated([{ workspaceId: id, previousPath, path: canonical }])
      }
      return entity
    })
  }

  /**
   * Relocate multiple Workspaces together in one pre-validated serialized
   * operation, supporting parent-directory renames, path swaps, and chains.
   * Validates every id, destination, collision, and accounted Session header
   * before any record is written; a mid-batch write failure rolls back already
   * updated records in reverse order before rejecting.
   * @param entries - Workspaces and their destination directories.
   * @returns the relocated Workspaces in input order.
   */
  relocateBatch(entries: readonly WorkspaceRelocateEntry[]): Promise<Workspace[]> {
    if (entries.length === 0) return Promise.resolve([])
    return this.enqueueRegistryMembership(async () => {
      const plan: {
        readonly id: WorkspaceId
        readonly entity: WorkspaceEntity
        readonly canonical: string
      }[] = []
      const batchIds = new Set<WorkspaceId>()
      const targetOwners = new Map<string, WorkspaceId>()

      for (const entry of entries) {
        if (batchIds.has(entry.id)) {
          throw /* plain-error: caller programming error rejecting duplicate workspace id in one batch */ new Error(`cannot relocate workspace '${entry.id}' more than once in the same batch`)
        }
        const entity = this.entities.get(entry.id)
        if (entity === undefined) throw new WorkspaceNotFoundError(entry.id)
        const canonical = await relocationDirectory(entry.path)
        const duplicate = targetOwners.get(canonical)
        if (duplicate !== undefined) {
          throw new WorkspacePathConflictError(entry.id, canonical, duplicate)
        }
        batchIds.add(entry.id)
        targetOwners.set(canonical, entry.id)
        plan.push({ id: entry.id, entity, canonical })
      }

      for (const item of plan) {
        for (const other of this.entities.values()) {
          if (!batchIds.has(other.id) && other.path === item.canonical) {
            throw new WorkspacePathConflictError(item.id, item.canonical, other.id)
          }
        }
      }

      const storedHeaders = await this.storedHeaderMapFor(plan.map(item => item.entity))
      const stagedById = new Map<WorkspaceId, Map<SessionId, IndexedSession>>()
      for (const item of plan) {
        stagedById.set(item.id, await item.entity.prepareRelocate(storedHeaders))
      }

      const applied: { readonly entity: WorkspaceEntity; readonly before: WorkspaceRecord }[] = []
      const changes: WorkspaceRelocatedEvent[] = []
      const table = this.requireTable()
      try {
        for (const item of plan) {
          const before = item.entity.snapshot
          const staged = stagedById.get(item.id) as Map<SessionId, IndexedSession>
          const { previousPath, changed } = await item.entity.applyRelocate(item.canonical, staged, false)
          if (changed) {
            applied.push({ entity: item.entity, before })
            changes.push({ workspaceId: item.id, previousPath, path: item.canonical })
          }
        }
      } catch (error) {
        const rollbackErrors: unknown[] = []
        for (let index = applied.length - 1; index >= 0; index--) {
          const item = applied[index] as { readonly entity: WorkspaceEntity; readonly before: WorkspaceRecord }
          try {
            await table.put(item.entity.id, item.before)
            item.entity.restoreRecord(item.before)
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError)
          }
        }
        if (rollbackErrors.length > 0) {
          throw /* plain-error: compound write-and-rollback failure matching createCanonical and deleteKnown */ new AggregateError(
            [error, ...rollbackErrors],
            'workspace batch relocation failed and rollback did not complete',
          )
        }
        throw error
      }

      for (const staged of stagedById.values()) {
        for (const [id, entry] of staged) this.index.set(id, entry)
      }
      if (changes.length > 0) await this.dispatchRelocated(changes)
      return plan.map(item => item.entity)
    })
  }

  /**
   * Move one workspace within the durable display order, DOM-insertBefore-like.
   * With an anchor it lands before that workspace; without one it appends.
   * @param id - Workspace to move.
   * @param beforeId - Workspace anchor; omitted appends.
   * @returns the complete committed workspace order.
   */
  insertBefore(id: WorkspaceId, beforeId?: WorkspaceId): Promise<readonly WorkspaceId[]> {
    return this.enqueueOperation(async () => {
      const state = this.requireState()
      if (!state.workspaceIds.includes(id)) throw new WorkspaceOrderInvalidError(id)
      if (beforeId !== undefined && !state.workspaceIds.includes(beforeId)) {
        throw new WorkspaceOrderInvalidError(beforeId)
      }
      if (beforeId === id) return state.workspaceIds
      const without = state.workspaceIds.filter(workspaceId => workspaceId !== id)
      const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
      const workspaceIds = [...without.slice(0, at), id, ...without.slice(at)]
      if (sameIds(workspaceIds, state.workspaceIds)) return state.workspaceIds
      await this.setState({ ...state, workspaceIds })
      return workspaceIds
    })
  }

  /**
   * The registry-global archive set: sessions hidden from every grouping
   * surface. Archiving never touches workspace accounting — an archived
   * session keeps its `sessionIds` slot so unarchiving restores its position.
   * @returns the archived session ids in archive order.
   */
  get archivedSessionIds(): readonly SessionId[] {
    return this.requireState().archivedSessionIds
  }

  /**
   * Archive one session durably. The session must exist (live or in session
   * persistence); its workspace accounting — or lack of one — is irrelevant.
   * Without `stopActivity` the session must also be inactive: the
   * `workspace/session-activity` waterfall is asked once, and any reported
   * activity rejects with {@link WorkspaceActiveSessionError} before anything
   * is written. With `stopActivity` the archive is written without an
   * activity check, and the `workspace/session-stop` providers are then asked
   * to stop the session's work: the durable archive set is what a provider's
   * `agent/pre-step` gate reads, so every wake the stops induce is already
   * blocked. Archiving drops the session's pin in the same durable write
   * (pinning and archival are mutually exclusive). An already archived id
   * resolves without writing, asking, or stopping.
   * @param sessionId - The session to archive.
   * @param options - Whether running work is stopped instead of refusing.
   * @returns resolution after durability, any stop requests, and follow-up admission.
   */
  archiveSession(sessionId: SessionId, options: ArchiveSessionOptions = {}): Promise<void> {
    return this.enqueueOperation(async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with another archive.
      if (this.requireState().archivedSessionIds.includes(sessionId)) return
      const observed = await this.observeUnknownSession(sessionId)
      if (observed === undefined) {
        throw new WorkspaceUnknownSessionError(sessionId, 'archive')
      }
      if (options.stopActivity !== true) {
        const activity = await this.ctx.waterfall(
          'workspace/session-activity', { sessionId }, () => Promise.resolve([]),
        )
        if (activity.length > 0) throw new WorkspaceActiveSessionError(sessionId, activity)
      }
      const state = this.requireState()
      await this.setStateAndIndex({
        ...state,
        archivedSessionIds: [...state.archivedSessionIds, sessionId],
        pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
      }, observed)
      if (options.stopActivity === true) await this.stopSessionActivity(sessionId)
      await this.admitArchiveFollowUp(sessionId)
    })
  }

  /**
   * Archive every unarchived Session the Workspace accounts, in one durable
   * write that also drops those Sessions' pins. Archived members, the Workspace
   * itself, and every accounting slot stay as they are, so each Session can be
   * unarchived individually back to its position. The
   * `workspace/session-activity` waterfall is asked once per candidate; when
   * any candidate is active the call rejects with
   * {@link WorkspaceActiveSessionsError} and writes nothing. A later Workspace
   * deletion leaves the archive set unchanged.
   * @param workspaceId - The Workspace whose Sessions are archived.
   * @returns the newly archived Session ids in Workspace order (empty when none
   *   remained), or `undefined` when no Workspace has that id.
   */
  archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[] | undefined> {
    return this.enqueueOperation(async () => {
      const entity = this.entities.get(workspaceId)
      if (entity === undefined) return undefined
      const archived = new Set(this.requireState().archivedSessionIds)
      const candidates = entity.sessionIds.filter(id => !archived.has(id))
      if (candidates.length === 0) return []
      const active: ActiveWorkspaceSession[] = []
      for (const sessionId of candidates) {
        const activity = await this.ctx.waterfall(
          'workspace/session-activity', { sessionId }, () => Promise.resolve([]),
        )
        if (activity.length > 0) active.push({ sessionId, activity })
      }
      if (active.length > 0) throw new WorkspaceActiveSessionsError(workspaceId, active)
      const state = this.requireState()
      const added = new Set(candidates)
      await this.setState({
        ...state,
        archivedSessionIds: [...state.archivedSessionIds, ...candidates],
        pinnedSessionIds: state.pinnedSessionIds.filter(id => !added.has(id)),
      })
      await Promise.all(candidates.map(sessionId => this.admitArchiveFollowUp(sessionId)))
      return candidates
    })
  }

  /**
   * Unarchive one session durably by dropping it from the registry-global
   * archive set; the accounting slot was never touched, so the session
   * returns to its recorded position. Unarchiving runs no session-existence
   * check because removing an id cannot introduce an unknown one, so an
   * entry whose session is gone still resolves. An id that is not archived
   * resolves without writing.
   * @param sessionId - The session to unarchive.
   * @returns resolution after durability.
   */
  unarchiveSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with a concurrent archive.
      const state = this.requireState()
      if (!state.archivedSessionIds.includes(sessionId)) return
      await this.ctx.parallel('workspace/session-unarchiving', { sessionId })
      await this.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter(id => id !== sessionId),
      })
    })
  }

  /**
   * The registry-global pin set: sessions surfaced ahead of every unpinned
   * session on grouping surfaces. Pinning never touches workspace accounting.
   * @returns Session ids in pin order (most recently pinned first).
   */
  get pinnedSessionIds(): readonly SessionId[] {
    return this.requireState().pinnedSessionIds
  }

  /**
   * Pin one session durably, prepending it to the registry-global pin set.
   * The session must exist (live or in session persistence) and must not be
   * archived. An already pinned id resolves without writing or reordering.
   * @param sessionId - The session to pin.
   * @returns resolution after durability.
   */
  pinSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with another pin or archive.
      if (this.requireState().pinnedSessionIds.includes(sessionId)) return
      if (this.requireState().archivedSessionIds.includes(sessionId)) {
        throw new WorkspaceArchivedSessionPinError(sessionId)
      }
      const observed = await this.observeUnknownSession(sessionId)
      if (observed === undefined) {
        throw new WorkspaceUnknownSessionError(sessionId, 'pin')
      }
      const state = this.requireState()
      await this.setStateAndIndex({
        ...state,
        pinnedSessionIds: [sessionId, ...state.pinnedSessionIds],
      }, observed)
    })
  }

  /**
   * Unpin one session durably by dropping it from the registry-global pin
   * set. Unpinning runs no session-existence check because removing an id
   * cannot introduce an unknown one, so an entry whose session is gone still
   * resolves. An id that is not pinned resolves without writing.
   * @param sessionId - The session to unpin.
   * @returns resolution after durability.
   */
  unpinSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with a concurrent pin.
      const state = this.requireState()
      if (!state.pinnedSessionIds.includes(sessionId)) return
      await this.setState({
        ...state,
        pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
      })
    })
  }

  /**
   * Verify a session exists (live, indexed, or in persistence) and observe any
   * newly loaded stored headers through `indexLimit` without mutating the live
   * index until the owning state write commits.
   */
  private async observeUnknownSession(id: SessionId): Promise<readonly IndexedSession[] | undefined> {
    if (this.ctx.get('sessions')?.get(id) !== undefined || this.index.has(id)) return []
    const headers = await this.listStoredHeaders()
    const observed = await this.inspectHeaders(headers)
    return headers.some(header => header.id === id) ? observed : undefined
  }

  /** Dispatch `workspace/session-archived` for a newly archived Session; a listener failure is logged without undoing archival. */
  private async admitArchiveFollowUp(sessionId: SessionId): Promise<void> {
    try {
      await this.ctx.parallel('workspace/session-archived', { sessionId })
    } catch (error) {
      this.ctx.logger.warn('Session archived, but archive follow-up admission failed: %s', error)
    }
  }

  /** Dispatch `workspace/relocated` after durable relocations; a listener failure is logged without undoing relocation. */
  private async dispatchRelocated(changes: readonly WorkspaceRelocatedEvent[]): Promise<void> {
    try {
      await this.ctx.parallel('workspace/relocated', changes)
    } catch (error) {
      this.ctx.logger.warn('Workspace relocated, but relocation listener failed: %s', error)
    }
  }

  /** Request every provider's stop; a failing provider is logged, never a reason to keep the session visible. */
  private async stopSessionActivity(sessionId: SessionId): Promise<void> {
    try {
      await this.ctx.parallel('workspace/session-stop', { sessionId })
    } catch (error: unknown) {
      // ctx.parallel settles every listener and rejects with one AggregateError.
      /* v8 ignore next -- the plain arm guards a rethrowing dispatcher. */
      const failures = error instanceof AggregateError ? error.errors : [error]
      for (const failure of failures) {
        this.ctx.logger.warn(`workspace: stopping session '${sessionId}' for archive failed: ${String(failure)}`)
      }
    }
  }

  /**
   * Resolve by canonical directory path without creating or mutating a
   * workspace. A missing path rejects during `realpath`; an existing unowned
   * directory returns `undefined`.
   * @param path - Existing directory path in a fully qualified spelling.
   * @returns the workspace owning the canonical path, when one exists.
   */
  async resolveByPath(path: string): Promise<Workspace | undefined> {
    const canonical = await realpathNormalize(path)
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }
    return undefined
  }

  private async createCanonical(canonical: string, title?: string, firstUse = false): Promise<WorkspaceEntity> {
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }

    const workspaceName = title ?? defaultWorkspaceTitle(canonical)
    const table = this.requireTable()
    const state = this.requireState()
    const id = brandString<WorkspaceId>(randomUUID())
    const now = new Date().toISOString()
    const record: WorkspaceRecord = {
      path: canonical,
      title: workspaceName,
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    }
    const entity = new WorkspaceEntity(this.host, id, record)
    this.entities.set(id, entity)
    const pendingState: WorkspaceDomainState = {
      ...state,
      pendingMutation: { operation: 'create', workspaceId: id },
    }
    try {
      await this.setState(pendingState)
    } catch (error) {
      this.entities.delete(id)
      throw error
    }
    try {
      await table.put(id, record)
    } catch (error) {
      this.entities.delete(id)
      try {
        await this.setState(state)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' record write and pending-marker rollback both failed`,
        )
      }
      throw error
    }

    try {
      await this.setState({
        ...state,
        pendingMutation: undefined,
        initialized: true,
        ...(firstUse ? { defaultWorkspaceId: id } : {}),
        workspaceIds: [id, ...state.workspaceIds],
      })
    } catch (error) {
      this.entities.delete(id)
      try {
        await table.delete(id)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' order write and record rollback both failed; the pending marker remains recoverable`,
        )
      }
      try {
        await this.setState(state)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' order write and pending-marker rollback both failed`,
        )
      }
      throw error
    }
    return entity
  }

  private async deleteKnown(id: WorkspaceId): Promise<boolean> {
    const entity = this.entities.get(id)
    if (entity === undefined) return false
    const state = this.requireState()
    const nextState = {
      ...state,
      pendingMutation: undefined,
      initialized: true,
      workspaceIds: state.workspaceIds.filter(workspaceId => workspaceId !== id),
    }
    await this.setState({
      ...nextState,
      pendingMutation: { operation: 'delete', workspaceId: id },
    })
    this.entities.delete(id)
    try {
      await this.requireTable().delete(id)
    } catch (error) {
      this.entities.set(id, entity)
      try {
        await this.setState(state)
      } catch (rollbackError) {
        // The durable marker still says to finish deletion, so the cache must
        // agree with that recoverable direction rather than republish a row
        // absent from the persisted order.
        this.entities.delete(id)
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' record deletion and registry-order rollback both failed`,
        )
      }
      throw error
    }
    try {
      await this.setState(nextState)
    } catch (error) {
      // The deletion committed at the table write and was already published
      // to Host streams. Keep the durable marker for startup recovery rather
      // than reporting failure after the requested state became true.
      this.ctx.logger.warn(
        `workspace '${id}' was deleted but its pending marker could not be cleared: ${String(error)}`,
      )
    }
    return true
  }

  /**
   * Complete the one mutation explicitly named by durable state. Unexplained
   * order/table divergence still reaches {@link validateStoredState} and
   * fails loud; this path never guesses which operation created a row from its shape alone.
   */
  private async recoverPendingMutation(): Promise<void> {
    const state = this.requireState()
    const pending = state.pendingMutation
    if (pending === undefined) return
    if (state.workspaceIds.includes(pending.workspaceId)) {
      throw new Error(
        `workspace domain is inconsistent: pending ${pending.operation} workspace `
        + `'${pending.workspaceId}' is still present in registry order`,
      )
    }
    await this.requireTable().delete(pending.workspaceId)
    await this.setState({ ...state, pendingMutation: undefined })
  }

  private async bootstrap(headers: readonly SessionHeader[]): Promise<void> {
    const table = this.requireTable()
    const state = this.requireState()
    const groupsByPath = new Map<string, SessionHeader[]>()
    for (const header of headers) {
      const entry = this.index.get(header.id)
      if (entry?.kind !== 'directory') continue
      const group = groupsByPath.get(entry.path)
      if (group === undefined) groupsByPath.set(entry.path, [header])
      else group.push(header)
    }
    const groups: BootstrapGroup[] = [...groupsByPath].map(([path, groupHeaders]) => {
      groupHeaders.sort(compareHeaders)
      const newest = groupHeaders[0] as SessionHeader
      return { path, headers: groupHeaders, newestAt: newest.createdAt }
    }).sort((left, right) =>
      right.newestAt - left.newestAt || left.path.localeCompare(right.path))

    const byPath = new Map<string, WorkspaceId>()
    const accounted = new Map<SessionId, WorkspaceId>()
    for (const [id, record] of table.entries()) {
      byPath.set(record.path, id)
      for (const sessionId of record.sessionIds) accounted.set(sessionId, id)
    }

    for (const group of groups) {
      let id = byPath.get(group.path)
      if (id === undefined) {
        const sessionIds = group.headers
          .map(header => header.id)
          .filter(sessionId => !accounted.has(sessionId))
        if (sessionIds.length === 0) continue
        id = brandString<WorkspaceId>(randomUUID())
        const createdAt = new Date(group.newestAt).toISOString()
        const record: WorkspaceRecord = {
          path: group.path,
          title: defaultWorkspaceTitle(group.path),
          sessionIds,
          createdAt,
          updatedAt: createdAt,
        }
        await table.put(id, record)
        byPath.set(group.path, id)
        for (const sessionId of sessionIds) accounted.set(sessionId, id)
        continue
      }

      const current = table.get(id) as WorkspaceRecord
      const historical = group.headers
        .map(header => header.id)
        .filter(sessionId => accounted.get(sessionId) === undefined || accounted.get(sessionId) === id)
      const historicalSet = new Set(historical)
      const sessionIds = [
        ...historical,
        ...current.sessionIds.filter(sessionId => !historicalSet.has(sessionId)),
      ]
      if (sameSessionIds(current.sessionIds, sessionIds)) continue
      await table.update(id, record => ({
        ...record,
        sessionIds,
        updatedAt: new Date().toISOString(),
      }))
      for (const sessionId of historical) accounted.set(sessionId, id)
    }

    const groupRank = new Map(groups.map(group => [group.path, group.newestAt]))
    const priorRank = new Map(state.workspaceIds.map((id, index) => [id, index]))
    const workspaceIds = [...table.entries()]
      .sort(([leftId, left], [rightId, right]) => {
        const leftTime = groupRank.get(left.path) ?? Date.parse(left.createdAt)
        const rightTime = groupRank.get(right.path) ?? Date.parse(right.createdAt)
        return rightTime - leftTime
          || (priorRank.get(leftId) ?? Number.MAX_SAFE_INTEGER)
            - (priorRank.get(rightId) ?? Number.MAX_SAFE_INTEGER)
          || String(leftId).localeCompare(String(rightId))
      })
      .map(([id]) => id)

    if (!sameIds(state.workspaceIds, workspaceIds)) {
      await this.setState({
        initialized: false,
        workspaceIds,
        archivedSessionIds: state.archivedSessionIds,
        pinnedSessionIds: state.pinnedSessionIds,
      })
    }
    await this.setState({
      initialized: true,
      workspaceIds,
      archivedSessionIds: state.archivedSessionIds,
      pinnedSessionIds: state.pinnedSessionIds,
    })
  }

  private validateStoredState(state: WorkspaceDomainState): void {
    const table = this.requireTable()
    const order = new Set<WorkspaceId>()
    for (const id of state.workspaceIds) {
      if (order.has(id)) {
        throw new Error(`workspace domain is inconsistent: registry order repeats workspace '${id}'`)
      }
      if (table.get(id) === undefined) {
        throw new Error(`workspace domain is inconsistent: registry order references missing workspace '${id}'`)
      }
      order.add(id)
    }
    if (state.initialized && order.size !== table.size) {
      const orphan = [...table.keys()].find(id => !order.has(id))
      throw new Error(
        `workspace domain is inconsistent: workspace '${orphan as WorkspaceId}' is absent from registry order`,
      )
    }

    const paths = new Map<string, WorkspaceId>()
    const accounted = new Map<SessionId, WorkspaceId>()
    for (const [id, record] of table.entries()) {
      const pathHolder = paths.get(record.path)
      if (pathHolder !== undefined) {
        throw new Error(
          `workspace domain is inconsistent: path '${record.path}' is claimed `
          + `by both workspace '${pathHolder}' and workspace '${id}'`,
        )
      }
      paths.set(record.path, id)
      for (const sessionId of record.sessionIds) {
        const holder = accounted.get(sessionId)
        if (holder !== undefined) {
          throw new Error(
            `workspace domain is inconsistent: session '${sessionId}' is accounted `
            + `by both workspace '${holder}' and workspace '${id}'`,
          )
        }
        accounted.set(sessionId, id)
      }
    }
  }

  private rebuildEntities(): void {
    this.entities.clear()
    for (const id of this.requireState().workspaceIds) {
      const record = this.requireTable().get(id) as WorkspaceRecord
      this.entities.set(id, new WorkspaceEntity(this.host, id, record))
    }
  }

  private async replaceHeaderIndex(headers: readonly SessionHeader[]): Promise<void> {
    this.index.clear()
    this.publishHeaders(await this.inspectHeaders(headers))
  }

  /**
   * Observe headers in order without publishing. Each distinct cwd resolves once
   * per call through `indexLimit`, so the index observes one filesystem state
   * per directory; nothing is retained after the call.
   */
  private async inspectHeaders(headers: readonly SessionHeader[]): Promise<IndexedSession[]> {
    const resolutions = new Map<string, Promise<ObservedCwd>>()
    const resolutionOf = (cwd: string): Promise<ObservedCwd> => {
      let resolution = resolutions.get(cwd)
      if (resolution === undefined) {
        resolution = this.indexLimit(() => inspectCwd(cwd))
        resolutions.set(cwd, resolution)
      }
      return resolution
    }
    return await Promise.all(headers.map(async (header): Promise<IndexedSession> => ({
      header,
      ...(header.cwd === undefined ? { kind: 'invalid' as const, reason: 'header has no cwd' } : await resolutionOf(header.cwd)),
    })))
  }

  private publishHeaders(observed: readonly IndexedSession[]): void {
    for (const entry of observed) this.index.set(entry.header.id, entry)
  }

  /** Every stored session's header, projected from the persistence snapshot listing. */
  private async listStoredHeaders(): Promise<SessionHeader[]> {
    const snapshots = await this.ctx.sessionPersistence.list()
    return snapshots.map(snapshot => snapshot.header)
  }

  private async indexLiveSessions(): Promise<void> {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) return
    this.publishHeaders(await this.inspectHeaders(sessions.list().map(session => session.header)))
  }

  private reportFilteredCandidates(): void {
    for (const entity of this.entities.values()) {
      const record = this.requireTable().get(entity.id) as WorkspaceRecord
      for (const sessionId of record.sessionIds) {
        const entry = this.index.get(sessionId)
        if (candidateMatches(entry, record)) continue
        const reason = filteredCandidateReason(entry, record.path)
        this.ctx.logger.warn(
          `workspace '${entity.id}' filtered session '${sessionId}' from membership: ${reason}`,
        )
      }
    }
  }

  /**
   * Pre-fetch stored headers at most once when any accounted member in `entities`
   * is neither live nor already indexed.
   */
  private async storedHeaderMapFor(
    entities: readonly WorkspaceEntity[],
  ): Promise<ReadonlyMap<SessionId, SessionHeader> | undefined> {
    const sessions = this.ctx.get('sessions')
    const needsPersistence = entities.some(entity =>
      entity.snapshot.sessionIds.some(id => sessions?.get(id) === undefined && !this.index.has(id)))
    if (!needsPersistence) return undefined
    const headers = await this.listStoredHeaders()
    return new Map(headers.map(header => [header.id, header]))
  }

  private async readSessionHeader(
    id: SessionId,
    storedHeaders?: ReadonlyMap<SessionId, SessionHeader>,
  ): Promise<SessionHeader | undefined> {
    const live = this.ctx.get('sessions')?.get(id)?.header
    if (live !== undefined) return live
    const indexed = this.index.get(id)?.header
    if (indexed !== undefined) return indexed
    if (storedHeaders !== undefined) return storedHeaders.get(id)
    const headers = await this.listStoredHeaders()
    return headers.find(header => header.id === id)
  }

  private requireTable(): KvTable<WorkspaceId, WorkspaceRecord> {
    if (this.table === undefined) throw new Error('workspace registry is not started yet')
    return this.table
  }

  private requireState(): WorkspaceDomainState {
    if (this.state === undefined) throw new Error('workspace registry is not started yet')
    return this.state
  }

  private async setState(state: WorkspaceDomainState): Promise<void> {
    await (this.global as DomainGlobal<WorkspaceDomainState>).set(state)
    this.state = state
  }

  private async setStateAndIndex(state: WorkspaceDomainState, observed: readonly IndexedSession[]): Promise<void> {
    if (observed.length === 0) return this.setState(state)
    await this.enqueueMembership(async () => {
      await this.setState(state)
      this.publishHeaders(observed)
    })
  }

  private enqueueRegistryMembership<T>(operation: () => Promise<T>): Promise<T> {
    return this.enqueueOperation(() => this.enqueueMembership(operation))
  }

  private enqueueState<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation)
    this.operationTail = result.then(() => {}, () => {})
    return result
  }

  private enqueueMembership<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.membershipTail.then(operation)
    this.membershipTail = result.then(() => {}, () => {})
    return result
  }

  private async enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.ctx.fiber.assertActive()
    return this.enqueueState(async () => {
      // A committed delete may leave only its marker cleanup pending. Retry
      // recovery before another create/delete can overwrite that pending operation record.
      await this.recoverPendingMutation()
      return await operation()
    })
  }
}

const sameSessionIds = (left: readonly SessionId[], right: readonly SessionId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

export default WorkspaceRegistry
