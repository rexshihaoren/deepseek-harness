---
kind: upgrade-guide
description: "The `workspace` storage domain advances to version 3 for relocation history, and creating a Session in a Workspace whose directory is missing now rejects with `workspace/directory-missing` instead of recreating an empty folder."
---

# Workspace relocation domain version 3 and missing-directory creation refusal

English | [中文](guide.zh.md)

## Change

The `workspace` storage domain (`workspaceDomainSpec` in `@deepseek-ai/dsh-workspace`) advances from version `2` to version `3` with `compatibleVersions: [2]` to store optional `previousPaths` on relocated Workspace records. Existing version-2 files open without rewriting on read and stamp version 3 on their first write. Older builds that only recognize version 2 refuse a version-3 unit with `version-mismatch` rather than stripping `previousPaths` on write.

Calling `session/create` with a `workspaceId` whose registered directory no longer exists on disk now rejects with `workspace/directory-missing` (`{ workspaceId, path }`) instead of silently creating an empty replacement directory at the stale path.

Affected: operators downgrading from a version-3 `workspace` store to an earlier DSH release, and callers that relied on `session/create({ workspaceId })` recreating a deleted Workspace folder.

## Migration

1. Back up `<DSH_HOME>/storages/workspace.json` (or the SQLite storage database) before upgrading if you may downgrade to a release prior to this change.
2. When a Workspace folder has moved or been renamed, call `workspace/relocate` (or `workspace/relocateBatch` after renaming a parent folder containing multiple Workspaces), or use **Relocate folder** in the Workspace menu, before starting a new Session in that Workspace.
3. Update clients and scripts that inspect `session/create` errors to handle `workspace/directory-missing` by prompting for relocation or restoring the directory.
4. Confirm migration succeeded by opening existing Sessions under the relocated Workspace and starting a turn or fork without `WORKING_DIRECTORY_UNAVAILABLE` or `session/workspace-attach-failed`.
