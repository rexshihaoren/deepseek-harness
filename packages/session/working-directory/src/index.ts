/**
 * Session working directories, durable changes, and model context.
 * @module @deepseek-ai/dsh-working-directory
 */

import { isAbsolute } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { FsError, type FsInfo, type FsTarget } from '@deepseek-ai/dsh-fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-workspace'
import { WorkingDirectoryError } from './error.ts'

export type * from './types.ts'
export { WorkingDirectoryError, type WorkingDirectoryErrorCode } from './error.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Coordinate directory validation and publication with a resource operation
     * on the directory, such as a checkout being removed. A listener that must
     * wait awaits that operation, then calls `next()`; every other listener
     * calls `next()` at once. A rejection fails this access and leaves the
     * recorded directory unchanged; it is not a fallback.
     * @param request - owner, requested path (null validates the current directory), and the access's cancellation.
     * @param next - perform validation and commit.
     * @mode waterfall
     */
    'working-directory/access'(
      request: { agent: Agent; path: string | null; signal: AbortSignal },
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
     * Committed working-directory transition notices.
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
    /** Host move of the Session's directory; the immutable Session header retains the original project. */
    'workspace-root/change': {
      /** Absolute directory the Session works in from this event on. */
      cwd: string
    }
  }
}

/** Deployment default for Sessions without an original project directory. */
export interface Config {
  /** Absolute execution-world fallback directory; omitted values use the launch directory. */
  defaultDirectory?: string
}

type DirectorySelection =
  | { kind: 'current' | 'relocated' | 'recovered'; path: string }
  | { kind: 'unavailable'; path: string; project: string }

/**
 * One owner for each Session's directory and its model-visible changes.
 *
 * A Session works in one directory. Relative paths resolve from it, and it is the workspace root that
 * the write boundary, file views, and discovery follow. Only Host operations move it, through {@link set}
 * or the recovery of {@link ensure}. The `working-directory/change` events of a log written while the
 * model could move the directory do not move it.
 */
export class WorkingDirectoryService extends Service {
  static inject = ['fs', 'sessionProjections', 'systemPrompt']

  static Config: z<Config> = z.object({
    defaultDirectory: z.string(),
  })

  /** Absolute deployment fallback for Sessions with no recorded original directory. */
  readonly defaultDirectory: string
  private readonly pending = new WeakMap<Session, Promise<void>>()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly lifecycle = new AbortController()

  private workingDirectoryProjectionHandle!: ProjectionHandle<string | null>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'workingDirectory')
    const directory = config.defaultDirectory ?? process.cwd()
    if (!isAbsolute(directory)) throw new Error('working-directory: defaultDirectory must be absolute')
    this.defaultDirectory = directory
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
    ctx.systemPrompt.context({
      name: 'working-directory:current',
      order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY'),
      required: true,
      interpolate: false,
      text: context => context.agent === undefined ? '' : this.contextText(context.agent.session),
    })
    ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      if (context.agent === undefined) return next()
      await this.ensure(context.agent, context.signal)
      const assembly = await next()
      this.lifecycle.signal.throwIfAborted()
      const text = this.contextText(context.agent.session)
      const contribution = assembly.contexts.find(entry => entry.name === 'working-directory:current')
      if (contribution === undefined) assembly.contexts.unshift({ name: 'working-directory:current', text, interpolate: false })
      else {
        contribution.text = text
        contribution.interpolate = false
      }
      return assembly
    }, { prepend: true })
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
   * Keep the recorded directory if usable. A relocated Workspace replaces its
   * former roots, not an independent Session directory such as a worktree.
   * If the directory is missing, try the project root (relocated when applicable)
   * and then `working-directory/recover` candidates.
   * @param agent - live or unpublished Agent owning the Session.
   * @param signal - cancellation for filesystem inspection.
   * @returns the existing directory; recovery is committed before fulfillment. A notice failure is
   * warned without reverting the committed state.
   * @throws {@link WorkingDirectoryError} `WORKING_DIRECTORY_UNAVAILABLE` when no eligible directory
   *   exists or the service is disposed. Filesystem faults, cancellation, and listener failures propagate.
   */
  ensure(agent: Agent, signal?: AbortSignal): Promise<string> {
    return this.serialize(agent, signal, control => this.ctx.waterfall('working-directory/access', { agent, path: null, signal: control }, async () => {
      const current = this.get(agent.session)
      const selected = await this.selectDirectory(agent.session.header, current, control, agent)
      control.throwIfAborted()
      agent.ctx.fiber.assertActive()
      if (selected.kind === 'unavailable') {
        throw new WorkingDirectoryError(
          `working-directory: directory does not exist: ${JSON.stringify(selected.project)}; the current working directory ${JSON.stringify(current)} is also unavailable`,
          'WORKING_DIRECTORY_UNAVAILABLE',
        )
      }
      if (selected.kind === 'current') {
        if (this.workingDirectoryProjectionHandle.stateOf(agent.session) === null) {
          agent.session.append('workspace-root/change', { cwd: current })
        }
      } else this.commit(agent, selected.path, selected.kind === 'recovered', control)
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
   *   a relocated path that now points back to a former root.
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
   * @returns the canonical absolute directory, committed before fulfillment.
   * A notice failure is warned; the next request still receives the committed directory.
   * @throws {@link WorkingDirectoryError} `WORKING_DIRECTORY_INVALID` for an empty path and
   *   `WORKING_DIRECTORY_NOT_FOUND` when the path is not an existing directory, or the rejection of a
   *   `working-directory/access` listener.
   */
  set(agent: Agent, path: string, signal?: AbortSignal): Promise<string> {
    return this.serialize(agent, signal, control => this.ctx.waterfall('working-directory/access', { agent, path, signal: control }, async () => {
      if (path.length === 0) throw new WorkingDirectoryError('working-directory: path must not be empty', 'WORKING_DIRECTORY_INVALID')
      const directory = await this.directory(path, this.get(agent.session), control)
      this.commit(agent, directory, false, control)
      return directory
    }))
  }

  private contextText(session: Session): string {
    return `Current working directory: ${JSON.stringify(this.get(session))}.`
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

  private async selectDirectory(header: SessionHeader, current: string, signal: AbortSignal, agent?: Agent): Promise<DirectorySelection> {
    const assertActive = () => {
      signal.throwIfAborted()
      agent?.ctx.fiber.assertActive()
    }
    assertActive()
    const workspaces = this.ctx.get('workspaceRegistry')?.list()
    const relocated = workspaces?.find(workspace => workspace.previousPaths.length > 0 && workspace.sessionIds.includes(header.id))
    const project = relocated?.path ?? header.cwd ?? this.defaultDirectory
    const displaced = new Set(relocated?.previousPaths)
    const seen = new Set<string>()
    const probe = async (path: string) => {
      assertActive()
      if (path.length === 0 || seen.has(path)) return undefined
      seen.add(path)
      // A displaced spelling stays displaced even if the old directory is recreated or replaced by a link.
      const canonical = displaced.has(path) ? path : await this.probeDirectory(path, signal)
      if (canonical === undefined) return undefined
      // An accounted header names its Workspace, not a worktree selected independently of the project.
      const headerAlias = relocated !== undefined && path === header.cwd && path !== project
      return { path: canonical, displaced: displaced.has(canonical) || (headerAlias && canonical !== project) }
    }

    const recorded = await probe(current)
    if (recorded !== undefined && !recorded.displaced) return { kind: 'current', path: current }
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
    return { kind: 'unavailable', project, path: relocated === undefined ? current : project }
  }

  private async directory(path: string, cwd: string, signal: AbortSignal): Promise<string> {
    const resolved = await this.probeDirectory(path, signal, cwd)
    if (resolved !== undefined) return resolved
    throw new WorkingDirectoryError(
      `working-directory: directory does not exist: ${JSON.stringify(path)}`,
      'WORKING_DIRECTORY_NOT_FOUND',
    )
  }

  private commit(agent: Agent, directory: string, recovered: boolean, signal: AbortSignal): void {
    signal.throwIfAborted()
    agent.ctx.fiber.assertActive()
    const previous = this.get(agent.session)
    if (previous === directory) return
    agent.session.append('workspace-root/change', { cwd: directory })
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

export default WorkingDirectoryService
