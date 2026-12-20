/** Detect sibling Workspaces sharing a moved parent folder for batch relocation. */

import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'

/** One sibling Workspace that can be relocated alongside a primary moved Workspace. */
export interface SiblingRelocation {
  readonly workspaceId: WorkspaceId
  readonly title: string
  readonly fromPath: string
  readonly toPath: string
}

/** Parent-folder rename inferred from a Workspace's old and new paths, plus matching siblings. */
export interface SiblingRelocationPlan {
  readonly oldParent: string
  readonly newParent: string
  readonly siblings: readonly SiblingRelocation[]
}

/** Trim trailing path separators without stripping a POSIX root (`/`) or Windows drive root (`C:\`). */
function trimTrailingSeparators(path: string): string {
  if (/^(?:[A-Za-z]:[/\\]|[/\\])$/.test(path)) return path
  return path.replace(/[/\\]+$/, '')
}

/** Split an absolute path into its parent prefix, separator, and leaf segment. */
function splitParentAndLeaf(path: string): { readonly parent: string; readonly sep: '/' | '\\'; readonly leaf: string } | null {
  const trimmed = trimTrailingSeparators(path)
  const sep: '/' | '\\' = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/'
  const cut = trimmed.lastIndexOf(sep)
  if (cut <= 0) return null
  return {
    parent: trimmed.slice(0, cut),
    sep,
    leaf: trimmed.slice(cut + 1),
  }
}

/**
 * Infer sibling Workspaces under the same renamed parent directory when `oldPath` and `newPath`
 * keep the same leaf folder name under different parents.
 * @param targetWorkspaceId - Workspace the user is relocating.
 * @param oldPath - Current registered path of the target Workspace.
 * @param newPath - Proposed destination path for the target Workspace.
 * @param workspaces - All registered Workspaces in display order.
 * @returns matching sibling relocations, or `null` when no sibling shares the moved parent.
 */
export function computeSiblingRelocations(
  targetWorkspaceId: WorkspaceId,
  oldPath: string,
  newPath: string,
  workspaces: readonly WorkspaceView[],
): SiblingRelocationPlan | null {
  const oldParts = splitParentAndLeaf(oldPath)
  const newParts = splitParentAndLeaf(newPath)
  if (oldParts === null || newParts === null) return null
  if (oldParts.leaf !== newParts.leaf || oldParts.parent === newParts.parent) return null
  const prefix = `${oldParts.parent}${oldParts.sep}`
  const siblings: SiblingRelocation[] = []
  for (const workspace of workspaces) {
    if (workspace.workspaceId === targetWorkspaceId) continue
    const candidate = trimTrailingSeparators(workspace.path)
    if (!candidate.startsWith(prefix)) continue
    const rest = candidate.slice(prefix.length)
    siblings.push({
      workspaceId: workspace.workspaceId,
      title: workspace.title,
      fromPath: workspace.path,
      toPath: `${newParts.parent}${newParts.sep}${rest}`,
    })
  }
  return siblings.length > 0
    ? { oldParent: oldParts.parent, newParent: newParts.parent, siblings }
    : null
}
