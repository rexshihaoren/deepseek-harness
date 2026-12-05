/** Header-only observations used to validate an existing Workspace account. */

import { stat } from 'node:fs/promises'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { fullyQualifiedWorkspacePath, isInvalidDirectoryCode, realpathNormalize } from './paths.ts'
import type { WorkspaceRecord } from './spec.ts'

/** The immutable header and its last observed directory status are published together. */
export type IndexedSession = { readonly header: SessionHeader } & (
  | { readonly kind: 'directory'; readonly path: string }
  | { readonly kind: 'missing-directory' }
  | { readonly kind: 'invalid'; readonly reason: string }
)

/**
 * Observe a header's cwd without changing any published membership.
 * @param header - Stored or live Session header.
 * @param purpose - Relocation must abort on operational failures before pruning a durable member.
 * @returns its observed directory status.
 */
export async function inspectHeader(header: SessionHeader, purpose: 'index' | 'relocate' = 'index'): Promise<IndexedSession> {
  if (header.cwd === undefined) return { header, kind: 'invalid', reason: 'header has no cwd' }
  if (!fullyQualifiedWorkspacePath(header.cwd) || header.cwd.includes('\0')) {
    return { header, kind: 'invalid', reason: `cwd '${header.cwd}' does not resolve` }
  }
  try {
    const path = await realpathNormalize(header.cwd)
    if (!(await stat(path)).isDirectory()) {
      return { header, kind: 'invalid', reason: `cwd '${header.cwd}' is not a directory` }
    }
    return { header, kind: 'directory', path }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { header, kind: 'missing-directory' }
    if (purpose === 'relocate' && !isInvalidDirectoryCode(code)) throw error
    return { header, kind: 'invalid', reason: `cwd '${header.cwd}' does not resolve` }
  }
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
  return entry.kind === 'missing-directory'
    || (entry.kind === 'directory' && (entry.path === record.path || (record.previousPaths?.includes(entry.path) ?? false)))
}
