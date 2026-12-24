/**
 * Session working directories, durable changes, and change notices.
 * @module @deepseek-ai/dsh-working-directory
 */

import { dirname, isAbsolute, relative, sep } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { FsError, type FsInfo, type FsTarget } from '@deepseek-ai/dsh-fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-query'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { WorkingDirectoryError } from './error.ts'
import type { WorkingDirectoryHost } from './types.ts'

export type * from './types.ts'
export { WorkingDirectoryError, type WorkingDirectoryErrorCode } from './error.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Coordinate directory validation and publication with a resource operation
     * on the directory, such as a checkout being removed, and let a listener
     * refuse the execution host an access would select. A listener that must
     * wait awaits that operation, then calls `next()`; every other listener
     * calls `next()` at once. A rejection fails this access and leaves the
     * recorded directory and the selected execution host unchanged; it is not
     * a fallback.
     * @param request - owner, requested path (null validates the current directory), the access's cancellation, and
     *   the execution host the access would select.
     * @param next - perform validation and commit.
     * @mode waterfall
     */
    'working-directory/access'(
      request: {
        agent: Agent
        path: string | null
        signal: AbortSignal
        /**
         * Execution host the access would select for the Session's following tool calls: `null` for the local
         * machine, and absent when the access names none.
         */
        host?: WorkingDirectoryHost | null
      },
      next: () => Promise<string>,
    ): Promise<string>
    /**
     * Supply fallback directories when neither the recorded directory nor the
     * project root is usable. A listener prepends absolute paths to the result
     * of `next()`, which defaults to the owning Workspace's path or an empty
     * list. The first existing candidate wins, excluding former roots of that
     * Workspace. A rejection fails recovery without changing the Session.
     * @param request - Session identity, immutable header, unavailable current directory, and cancellation.
     * @param next - delegate to the remaining recovery providers.
     * @mode waterfall
     */
    'working-directory/recover'(
      request: { sessionId: SessionId; header: SessionHeader; current: string; signal: AbortSignal },
      next: () => Promise<readonly string[]>,
    ): Promise<readonly string[]>
  }
  interface Context {
    workingDirectory: WorkingDirectoryService
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * A committed change of the directory the Session's tool calls use, which on an execution host is the host's own
     * directory; a change that leaves them there queues none.
     * @persistenceAttribution
     */
    'working-directory': { kind: 'working-directory' }
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Directory change recorded by releases whose model could move the directory. Readers ignore it: a
     * Session that holds one resumes in its original project, or in the directory of its last
     * `workspace-root/change`.
     * @deprecated No writer records this event. `WorkingDirectoryService.set` records
     * `workspace-root/change`.
     */
    'working-directory/change': {
      /** Absolute directory the Session worked in after the change. */
      cwd: string
    }
    /**
     * Host move of the Session's directory, a selection of the execution host its Agent's following
     * calls target, or both; the immutable Session header retains the original project. An event
     * without `host` selects the local host, so a Host move that names no host returns tool calls to it.
     */
    'workspace-root/change': {
      /** Absolute local directory the Session works in from this event on. */
      cwd: string
      /**
       * Non-local execution host that the Agent's following tool calls target, and the absolute directory
       * on it that their relative paths resolve against. Directory readers ignore it.
       */
      host?: {
        /** Execution host handle. */
        id: string
        /** Absolute directory on the host. */
        cwd: string
      }
    }
  }
}

/** Recovery policy when neither the current directory, the project root, nor any recovery candidate exists. */
export type MissingOriginalFallback = 'error' | 'ancestor'

/** Deployment default for Sessions without an original project directory. */
export interface Config {
  /** Absolute execution-world fallback directory; omitted values use the launch directory. */
  defaultDirectory?: string
  /**
   * Recovery policy when neither the current directory, the original project directory, nor any
   * `working-directory/recover` candidate exists. `'error'` (default) rejects with
   * `WORKING_DIRECTORY_UNAVAILABLE` to preserve `workspace-write` confinement; `'ancestor'` walks
   * `dirname()` ancestors of the missing project root and then tries `defaultDirectory`.
   */
  missingOriginalFallback?: MissingOriginalFallback
}

type DirectorySelection =
  | { kind: 'current' | 'relocated' | 'recovered'; path: string }
  | { kind: 'unavailable'; path: string; project: string }

/** Failure used when neither the current directory nor the project root can be selected. */
function unavailableDirectory(project: string, current: string): WorkingDirectoryError {
  return new WorkingDirectoryError(
    `working-directory: directory does not exist: ${JSON.stringify(project)}; the current working directory ${JSON.stringify(current)} is also unavailable`,
    'WORKING_DIRECTORY_UNAVAILABLE',
  )
}

/** Walk `dirname()` ancestors of `path` up to the filesystem root without repeating `path` itself. */
function ancestorDirectories(path: string): string[] {
  const ancestors: string[] = []
  let current = path
  while (true) {
    const parent = dirname(current)
    if (parent === current) break
    ancestors.push(parent)
    current = parent
  }
  return ancestors
}

/**
 * Whether `path` is `root` or a directory inside it.
 * @param path - candidate directory.
 * @param root - directory that may contain `path`.
 * @returns true when the two paths name the same directory or `path` is nested under `root`.
 */
function isSameOrWithin(path: string, root: string): boolean {
  if (path === root) return true
  const nested = relative(root, path)
  return nested !== '' && nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested)
}

/**
 * Whether `path` names a former Workspace root or a directory that lived under one.
 * The Workspace's current path stays eligible even when it sits under a former root.
 * @param path - directory spelling or canonical path under inspection.
 * @param workspace - relocated Workspace that owns the Session or one of its ancestors.
 * @returns true when the path must not be reused as the Session directory.
 */
function isDisplacedPath(path: string, workspace: Workspace): boolean {
  if (isSameOrWithin(path, workspace.path)) return false
  return workspace.previousPaths.some(root => isSameOrWithin(path, root))
}

/**
 * One owner for each Session's directory and its model-visible changes.
 *
 * A Session works in one directory. Relative paths resolve from it, and it is the workspace root that
 * the write boundary, file views, and discovery follow. Only Host operations move it, through {@link set}
 * or the recovery of {@link ensure}. The `working-directory/change` events of a log written while the
 * model could move the directory do not move it. The service also records the execution host a Session's
 * tool calls run on, which {@link set} and {@link setHost} select.
 */
export class WorkingDirectoryService extends Service {
  static inject = ['fs', 'sessionProjections']

  static Config: z<Config> = z.object({
    defaultDirectory: z.string(),
    missingOriginalFallback: z.union(['error', 'ancestor']),
  })

  /** Absolute deployment fallback for Sessions with no recorded original directory. */
  readonly defaultDirectory: string
  /** Recovery policy when no recorded, relocated, or provider-supplied directory exists. */
  readonly missingOriginalFallback: MissingOriginalFallback
  private readonly pending = new WeakMap<Session, Promise<void>>()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly lifecycle = new AbortController()

  private workingDirectoryProjectionHandle!: ProjectionHandle<string | null>
  private hostProjectionHandle!: ProjectionHandle<{ readonly id: string; readonly cwd: string } | null>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'workingDirectory')
    const directory = config.defaultDirectory ?? process.cwd()
    if (!isAbsolute(directory)) throw new Error('working-directory: defaultDirectory must be absolute')
    this.defaultDirectory = directory
    this.missingOriginalFallback = config.missingOriginalFallback ?? 'error'
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    const directorySchema = zod.string().min(1).refine(isAbsolute).nullable()
    this.workingDirectoryProjectionHandle = await ctx.sessionProjections.register({
      key: 'workingDirectory',
      stateVersion: 3,
      stateSchema: directorySchema,
      init: header => header.cwd ?? null,
      apply: (state, event) => event.type === 'workspace-root/change' ? event.data.cwd : state,
      wire: { viewSchema: directorySchema, view: state => state },
    })
    const hostSchema = zod.object({ id: zod.string().min(1), cwd: zod.string() }).nullable()
    this.hostProjectionHandle = await ctx.sessionProjections.register({
      key: 'workingDirectoryHost',
      stateVersion: 1,
      stateSchema: hostSchema,
      init: () => null,
      apply: (state, event) => {
        if (event.type !== 'workspace-root/change') return state
        const { host } = event.data
        if (host === undefined) return null
        return state?.id === host.id && state.cwd === host.cwd ? state : { id: host.id, cwd: host.cwd }
      },
      // `apply` keeps the state's reference while the selection is unchanged, so the view publishes only real changes.
      wire: { viewSchema: hostSchema, view: state => state, summary: false },
    })
    ctx.effect(() => async () => {
      this.lifecycle.abort(new WorkingDirectoryError('working-directory service disposed', 'WORKING_DIRECTORY_UNAVAILABLE'))
      await Promise.allSettled(this.operations)
    })
  }

  /**
   * Read the committed directory without filesystem I/O: where relative paths resolve, and the workspace
   * root of everything that follows the Session's checkout.
   * @param session - Session whose directory is requested.
   * @returns the directory of the last Host move, the original project before any, or the deployment
   * default when none is recorded.
   */
  get(session: Session): string {
    return this.workingDirectoryProjectionHandle.stateOf(session) ?? this.defaultDirectory
  }

  /**
   * Read the execution host the Session's last `workspace-root/change` selected, without I/O. Project
   * discovery that follows the Agent's tool calls reads its files there instead of in {@link get}.
   * @param session - Session whose selection is requested.
   * @returns the execution host handle and its absolute directory, or undefined while the local host is
   *   selected.
   */
  host(session: Session): { readonly id: string; readonly cwd: string } | undefined {
    return this.hostProjectionHandle.stateOf(session) ?? undefined
  }

  /**
   * Keep the recorded directory if usable. A relocated Workspace replaces its
   * former roots and the directories under those roots, not an independent
   * Session directory such as a worktree. An unattached descendant, such as a
   * subagent child, keeps an independent directory and otherwise rejects
   * instead of resuming in a former root. If the directory is missing, try the
   * project root (relocated when applicable), then `working-directory/recover`
   * candidates, and when configured with `missingOriginalFallback: 'ancestor'`,
   * walk up to the nearest existing ancestor and `defaultDirectory`.
   * @param agent - live or unpublished Agent owning the Session.
   * @param signal - cancellation for filesystem inspection.
   * @returns the existing directory; a recovery or relocation is committed before fulfillment in one event,
   *   which keeps the execution host the Session selected. A commit on an execution host queues no notice,
   *   because the notice would report local directories the Session's tool calls do not use. A notice failure
   *   is warned without reverting the committed state.
   * @throws {@link WorkingDirectoryError} `WORKING_DIRECTORY_UNAVAILABLE` when no eligible directory
   *   exists, an unattached descendant would resume in a former Workspace root, or the service is
   *   disposed, or the rejection of a `working-directory/access` or `working-directory/recover`
   *   listener. Filesystem faults and cancellation propagate.
   */
  ensure(agent: Agent, signal?: AbortSignal): Promise<string> {
    return this.serialize(agent, signal, control => this.ctx.waterfall('working-directory/access', { agent, path: null, signal: control }, async () => {
      const current = this.get(agent.session)
      const selected = await this.selectDirectory(agent.session.header, current, control, agent)
      control.throwIfAborted()
      agent.ctx.fiber.assertActive()
      if (selected.kind === 'unavailable') {
        throw unavailableDirectory(selected.project, current)
      }
      if (selected.kind === 'current') {
        if (this.workingDirectoryProjectionHandle.stateOf(agent.session) === null) {
          agent.session.append('workspace-root/change', { cwd: current })
        }
        return current
      }
      // Recovery and relocation keep the selected execution host, so a Session whose calls run on a host is not
      // returned to this machine by a local directory change.
      this.commit(agent, selected.path, selected.kind === 'recovered', control, this.host(agent.session) ?? null)
      return selected.path
    }))
  }

  /**
   * Select the same directory as {@link ensure} for read-only inspection without
   * committing a change or queuing a notice.
   * @param header - immutable Session header.
   * @param recorded - last projected working directory, when known.
   * @param signal - cancellation for filesystem inspection.
   * @returns the selected directory. If none exists, returns the relocated Workspace's
   *   current path, or `recorded ?? header.cwd ?? this.defaultDirectory` without relocation.
   * @throws {@link WorkingDirectoryError} `WORKING_DIRECTORY_UNAVAILABLE` instead of returning
   *   a relocated path that now points back to a former root, or a former root that an unattached
   *   descendant would otherwise reuse.
   */
  async resolveDirectory(
    header: SessionHeader,
    recorded?: string | null,
    signal?: AbortSignal,
  ): Promise<string> {
    const control = signal === undefined
      ? this.lifecycle.signal
      : AbortSignal.any([this.lifecycle.signal, signal])
    const current = recorded ?? header.cwd ?? this.defaultDirectory
    const selected = await this.track(this.selectDirectory(header, current, control))
    control.throwIfAborted()
    return selected.path
  }

  /**
   * Move one Session's directory to `path`. Existing processes keep their directories. Callers are
   * Host operations that chose the directory; a model-supplied path would move the workspace-write
   * boundary with it.
   * @param agent - live or unpublished Agent owning the Session.
   * @param path - absolute path or a path relative to its current directory.
   * @param signal - cancellation before the durable change.
   * @param host - execution host the Session's following tool calls target, recorded as given in the
   *   same `workspace-root/change` as the directory; `null` selects the local host. When omitted, a move
   *   selects the local host and a request for the current directory keeps the selection. The service
   *   checks neither that the host is registered nor that the Session may use it; the caller decides
   *   both. The value applies when the call commits, in call order with the Session's other {@link set},
   *   {@link setHost}, and {@link ensure} calls.
   * @returns the canonical absolute directory, committed before fulfillment. A request that changes
   * neither the directory nor the selection records nothing. One that changes only the selection queues no
   * notice, and neither does a move whose commit leaves the Session's tool calls on an execution host.
   * A notice failure logs a warning and leaves the committed directory available to subsequent requests.
   * @throws {@link WorkingDirectoryError} `WORKING_DIRECTORY_INVALID` for an empty path and
   *   `WORKING_DIRECTORY_NOT_FOUND` when the path is not an existing directory, or the rejection of a
   *   `working-directory/access` listener.
   */
  set(agent: Agent, path: string, signal?: AbortSignal, host?: WorkingDirectoryHost | null): Promise<string> {
    return this.serialize(agent, signal, control => this.ctx.waterfall('working-directory/access', {
      agent, path, signal: control, ...host === undefined ? {} : { host },
    }, async () => {
      if (path.length === 0) throw new WorkingDirectoryError('working-directory: path must not be empty', 'WORKING_DIRECTORY_INVALID')
      const previous = this.get(agent.session)
      const directory = await this.directory(path, previous, control)
      // A path that names the directory the Session is in moves nothing, also when the recorded directory is
      // spelled differently. A recorded directory that cannot be resolved is another one: the request moves.
      const move = await this.namesAnother(previous, directory, control)
      this.commit(agent, directory, false, control, host, move)
      return directory
    }))
  }

  /**
   * Select the machine that one Session's following tool calls run on, and keep its directory. The call is ordered
   * with {@link set} and {@link ensure} of the same Session, reads no file, and queues no notice. It fulfills once
   * the selection is committed in a `workspace-root/change` that carries the Session's directory as recorded; a
   * selection equal to the recorded one records nothing. The call must not be made from a `working-directory/access`
   * listener of the same Session, where it would wait for the access it runs in.
   * @param agent - live or unpublished Agent owning the Session.
   * @param host - execution host the Session's following tool calls target, or `null` for the local host. It is
   *   recorded as given: the service checks neither that the host is registered nor that the Session may use it,
   *   so the caller decides both.
   * @param signal - cancellation before the durable change.
   * @throws the rejection of a `working-directory/access` listener; the reason of `signal` when it aborts before
   *   the change; {@link WorkingDirectoryError} `WORKING_DIRECTORY_UNAVAILABLE` when the service is disposed; or the
   *   inactive-context error of an Agent that was disposed.
   */
  async setHost(agent: Agent, host: WorkingDirectoryHost | null, signal?: AbortSignal): Promise<void> {
    // oxlint-disable-next-line typescript/require-await -- async keeps a refused commit a rejection of `next()`, not a synchronous throw
    await this.serialize(agent, signal, control => this.ctx.waterfall('working-directory/access', { agent, path: null, signal: control, host }, async () => {
      const directory = this.get(agent.session)
      this.commit(agent, directory, false, control, host, false)
      return directory
    }))
  }

  private async probeDirectory(path: string, signal: AbortSignal, cwd = path): Promise<string | undefined> {
    signal.throwIfAborted()
    let target: FsTarget
    let info: FsInfo | undefined
    try {
      target = await this.ctx.fs.resolve(path, { cwd, signal })
      signal.throwIfAborted()
      info = await this.ctx.fs.stat(target, signal)
    } catch (error) {
      if (!(error instanceof FsError) || error.code !== 'FS_NOT_FOUND') throw error
      signal.throwIfAborted()
      return undefined
    }
    signal.throwIfAborted()
    return info?.type === 'directory' ? this.ctx.fs.processPath(target) : undefined
  }

  private async selectDirectory(
    header: SessionHeader,
    current: string,
    signal: AbortSignal,
    agent?: Agent,
  ): Promise<DirectorySelection> {
    const assertActive = () => {
      signal.throwIfAborted()
      agent?.ctx.fiber.assertActive()
    }
    assertActive()
    const workspaces = this.ctx.get('workspaceRegistry')?.list()
    const owner = await this.relocationOwner(header, workspaces, signal)
    const relocated = owner !== undefined && owner.workspace.previousPaths.length > 0 ? owner.workspace : undefined
    const descendant = relocated !== undefined && owner !== undefined && owner.descendant
    const project = relocated?.path ?? header.cwd ?? this.defaultDirectory
    const seen = new Set<string>()
    const probe = async (path: string) => {
      assertActive()
      if (path.length === 0 || seen.has(path)) return undefined
      seen.add(path)
      // A displaced spelling stays displaced even if the old directory is recreated or replaced by a link.
      const displacedSpelling = relocated !== undefined && isDisplacedPath(path, relocated)
      const canonical = displacedSpelling ? path : await this.probeDirectory(path, signal)
      if (canonical === undefined) return undefined
      // An accounted header names its Workspace, not a worktree selected independently of the project.
      const headerAlias = relocated !== undefined && !descendant && path === header.cwd && path !== project
      return {
        path: canonical,
        displaced: (relocated !== undefined && isDisplacedPath(canonical, relocated))
          || (headerAlias && canonical !== project),
      }
    }

    const recorded = await probe(current)
    if (recorded !== undefined && !recorded.displaced) return { kind: 'current', path: current }
    if (descendant) {
      if (recorded?.displaced === true) {
        throw new WorkingDirectoryError(
          `working-directory: directory ${JSON.stringify(current)} belongs to a former Workspace root and cannot be reused by this Session`,
          'WORKING_DIRECTORY_UNAVAILABLE',
        )
      }
      throw unavailableDirectory(project, current)
    }
    const kind = recorded === undefined ? 'recovered' : 'relocated'
    const restored = current === project ? recorded : await probe(project)
    if (restored !== undefined && !restored.displaced) return { kind, path: restored.path }

    assertActive()
    const candidates = await this.ctx.waterfall(
      'working-directory/recover',
      { sessionId: header.id, header, current, signal },
      () => {
        const workspace = relocated ?? workspaces?.find(candidate => candidate.sessionIds.includes(header.id))
        return Promise.resolve(workspace === undefined ? [] : [workspace.path])
      },
    )
    for (const candidate of candidates) {
      const resolved = await probe(candidate)
      if (resolved !== undefined && !resolved.displaced) return { kind, path: resolved.path }
    }
    assertActive()
    if (restored?.displaced) {
      throw new WorkingDirectoryError(
        `working-directory: relocated Workspace directory ${JSON.stringify(project)} points to former root ${JSON.stringify(restored.path)}`,
        'WORKING_DIRECTORY_UNAVAILABLE',
      )
    }
    if (this.missingOriginalFallback === 'ancestor') {
      for (const fallback of [...ancestorDirectories(project), this.defaultDirectory]) {
        const resolved = await probe(fallback)
        if (resolved !== undefined && !resolved.displaced) return { kind: 'recovered', path: resolved.path }
      }
    }
    return { kind: 'unavailable', project, path: relocated === undefined ? current : project }
  }

  /**
   * Find the relocated or owning Workspace for a Session, including an unattached descendant.
   * Direct members resolve from `sessionIds`. Descendants resolve from `parentSession`, then from
   * `sessionQuery` lineage when that service is mounted.
   * @param header - Session whose Workspace ownership is requested.
   * @param workspaces - current Workspace list, or undefined when the registry is absent.
   * @param signal - cancellation for lineage inspection.
   * @returns the owning Workspace and whether the Session is an unattached descendant, or undefined.
   */
  private async relocationOwner(
    header: SessionHeader,
    workspaces: readonly Workspace[] | undefined,
    signal: AbortSignal,
  ): Promise<{ workspace: Workspace; descendant: boolean } | undefined> {
    if (workspaces === undefined || workspaces.length === 0) return undefined
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(header.id))
    if (direct !== undefined) return { workspace: direct, descendant: false }
    const parentSession = header.parentSession
    if (parentSession === undefined) return undefined
    for (const ancestorId of await this.ancestorSessionIds(header, parentSession, signal)) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestorId))
      if (workspace !== undefined) return { workspace, descendant: true }
    }
    return undefined
  }

  /**
   * Collect ancestor Session ids from the immediate parent outward.
   * When `sessionQuery` is absent, only the header's direct `parentSession` is available.
   * @param header - descendant Session header.
   * @param parentSession - direct parent already read from `header`.
   * @param signal - cancellation for lineage inspection.
   * @returns ancestor ids, nearest first.
   */
  private async ancestorSessionIds(
    header: SessionHeader,
    parentSession: SessionId,
    signal: AbortSignal,
  ): Promise<readonly SessionId[]> {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return [parentSession]
    const trace = await query.traceSession(header.id, signal)
    return trace.ancestors.map(ancestor => ancestor.header.id)
  }

  private async directory(path: string, cwd: string, signal: AbortSignal): Promise<string> {
    const resolved = await this.probeDirectory(path, signal, cwd)
    if (resolved !== undefined) return resolved
    throw new WorkingDirectoryError(
      `working-directory: directory does not exist: ${JSON.stringify(path)}`,
      'WORKING_DIRECTORY_NOT_FOUND',
    )
  }

  private commit(
    agent: Agent,
    directory: string,
    recovered: boolean,
    signal: AbortSignal,
    host?: WorkingDirectoryHost | null,
    move = true,
  ): void {
    signal.throwIfAborted()
    agent.ctx.fiber.assertActive()
    const previous = this.get(agent.session)
    if (!move && (host === undefined || sameHost(this.host(agent.session), host))) return
    // A commit that moves no directory keeps the recorded spelling; a move records the canonical directory.
    const cwd = move ? directory : previous
    agent.session.append('workspace-root/change', host === undefined || host === null
      ? { cwd }
      : { cwd, host: { id: host.id, cwd: host.cwd } })
    if (!move) return
    // A notice reports a change of the directory the Session's tool calls use, which on an execution host is the
    // host's own directory.
    if (host !== undefined && host !== null) return
    const notice = createUserMessage({
      content: [{
        type: 'text',
        text: recovered
          ? `The working directory ${JSON.stringify(previous)} is unavailable. The working directory is now ${JSON.stringify(directory)}.`
          : `The working directory changed from ${JSON.stringify(previous)} to ${JSON.stringify(directory)}.`,
      }],
      source: { kind: 'working-directory' },
    })
    try {
      agent.inject(notice)
    } catch (error) {
      this.ctx.logger.warn(`working-directory: committed ${JSON.stringify(directory)}, but could not queue its notice: ${String(error)}`)
    }
  }

  /**
   * Whether a requested directory names another directory than the recorded one, comparing canonical forms.
   *
   * The recorded directory may be a spelling of the directory the request names, such as a symbolic link, a
   * trailing separator, or a `..` segment, which moves nothing.
   * @param previous - the recorded directory, as it was spelled when it was recorded.
   * @param directory - the canonical directory the request resolves to.
   * @param signal - cancellation of the comparison's filesystem inspection.
   * @returns whether the request moves the Session; a recorded directory that cannot be resolved counts as another.
   */
  private async namesAnother(previous: string, directory: string, signal: AbortSignal): Promise<boolean> {
    if (previous === directory) return false
    let canonical: string
    try {
      canonical = this.ctx.fs.processPath(await this.ctx.fs.resolve(previous, { signal }))
    } catch {
      // The recorded directory names no directory the request could match; the access moves it.
      return true
    }
    return canonical !== directory
  }

  private serialize<T>(agent: Agent, signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const session = agent.session
    const control = signal === undefined
      ? this.lifecycle.signal
      : AbortSignal.any([this.lifecycle.signal, signal])
    const operation = (this.pending.get(session) ?? Promise.resolve()).then(() => {
      control.throwIfAborted()
      agent.ctx.fiber.assertActive()
      return action(control)
    })
    const settled = this.track(operation)
    this.pending.set(session, settled.then(() => {}, () => {}))
    return settled
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.finally(() => this.operations.delete(settled))
    this.operations.add(settled)
    return settled
  }
}

/** Whether a recorded host selection names the host and directory of one target; `null` selects the local host. */
function sameHost(recorded: WorkingDirectoryHost | undefined, target: WorkingDirectoryHost | null): boolean {
  if (target === null) return recorded === undefined
  return recorded !== undefined && recorded.id === target.id && recorded.cwd === target.cwd
}

export default WorkingDirectoryService
