/** Header-only observations used to validate an existing Workspace account. */

import { stat } from 'node:fs/promises'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { fullyQualifiedWorkspacePath, isInvalidDirectoryCode, realpathNormalize } from './paths.ts'
import type { WorkspaceRecord } from './spec.ts'

/** Observed directory state of one Session cwd without the owning header. */
export type ObservedCwd =
  | { readonly kind: 'directory'; readonly path: string }
  | { readonly kind: 'missing-directory' }
  | { readonly kind: 'invalid'; readonly reason: string }

/** The immutable header and its last observed directory status are published together. */
export type IndexedSession = { readonly header: SessionHeader } & ObservedCwd

/**
 * Observe one cwd spelling without changing any published membership.
 * @param cwd - Stored or live Session cwd spelling.
 * @param purpose - Relocation aborts on operational failures before pruning a durable member.
 * @returns its observed directory status.
 */
export async function inspectCwd(cwd: string, purpose: 'index' | 'relocate' = 'index'): Promise<ObservedCwd> {
  if (!fullyQualifiedWorkspacePath(cwd) || cwd.includes('\0')) {
    return { kind: 'invalid', reason: `cwd '${cwd}' does not resolve` }
  }
  try {
    const path = await realpathNormalize(cwd)
    if (!(await stat(path)).isDirectory()) {
      return { kind: 'invalid', reason: `cwd '${cwd}' is not a directory` }
    }
    return { kind: 'directory', path }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'missing-directory' }
    if (purpose === 'relocate' && !isInvalidDirectoryCode(code)) throw error
    return { kind: 'invalid', reason: `cwd '${cwd}' does not resolve` }
  }
}

/**
 * Observe a header's cwd without changing any published membership.
 * @param header - Stored or live Session header.
 * @param purpose - Relocation aborts on operational failures before pruning a durable member.
 * @returns its observed directory status paired with the header.
 */
export async function inspectHeader(header: SessionHeader, purpose: 'index' | 'relocate' = 'index'): Promise<IndexedSession> {
  if (header.cwd === undefined) return { header, kind: 'invalid', reason: 'header has no cwd' }
  return { header, ...(await inspectCwd(header.cwd, purpose)) }
}

/**
 * Validate an already-accounted Session; a missing directory alone does not release ownership.
 * @param entry - Latest indexed observation, or undefined when the header is absent.
 * @param record - Owning Workspace's current and historical paths.
 * @returns whether this candidate belongs in the membership projection.
 */
export function candidateMatches(entry: IndexedSession | undefined, record: WorkspaceRecord): boolean {
  if (entry === undefined) return false
  const { cwd } = entry.header
  if (cwd !== undefined && record.previousPaths?.includes(cwd)) return true
  if (entry.kind === 'missing-directory') return true
  if (entry.kind !== 'directory') return false
  return entry.path === record.path || (record.previousPaths?.includes(entry.path) ?? false)
}
