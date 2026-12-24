# Agent Note: Workspace relocation, directory recovery, and unreadable log warnings

Status: implemented

English | [中文](2026-12-20-workspace-relocate-reanchor.zh.md)

## Problem

Moving or renaming a Workspace folder (or its parent directory, or a worktree origin directory) caused live Sessions to fail prompt assembly with `WORKING_DIRECTORY_UNAVAILABLE`, prevented Continue/fork children from attaching, broke cold skill and file views, left scheduled task creation paths and worktree `repositoryRoot` metadata pointing at stale paths, recreated empty twin directories when starting new Sessions in a moved Workspace, and dropped corrupt single-frame Zstandard Session logs from listings with no diagnostic.

## Decision

**Workspace relocation is a serialized registry operation that keeps displaced roots in version-3 durable records, and every live, cold, fork, schedule, worktree, and UI consumer follows it cleanly.**

- `WorkspaceRegistry.relocate` and `WorkspaceRegistry.relocateBatch` serialize on the registry and membership queues, validate destinations with `relocationDirectory`, reject collisions with `WorkspacePathConflictError`, stage accounted Session header observations before writing, roll back prior records in reverse order on mid-batch write failure, and publish `workspace/relocated` after commit. `WorkspaceRecord.previousPaths` lives under `workspaceDomainSpec` version `3` with `compatibleVersions: [2]` so version-2 stores upgrade cleanly on write while older version-2 readers refuse version 3 instead of stripping `previousPaths`.
- `WorkspaceEntity.attachSession` enforces single-owner accounting across all durable records and adopts the canonical target when a Workspace directory was replaced by a symlink or junction pointing to an unclaimed canonical directory. `defaultWorkspaceId` stays bound to the Workspace id across relocations.
- `WorkingDirectoryService.ensure` and read-only `resolveDirectory` treat displaced Workspace roots and the directories under those roots as ineligible even when the old directory still exists or reappears, keep independent worktrees, preserve selected execution hosts on commit, query the `working-directory/recover` waterfall, and support opt-in `missingOriginalFallback: 'ancestor'` for headless deleted-worktree recovery without weakening default `workspace-write` confinement. An unattached descendant such as a subagent child inherits that displaced-root ownership from its parent lineage, keeps an independent checkout, and otherwise fails with `WORKING_DIRECTORY_UNAVAILABLE` instead of resuming in a reused former root.
- `SessionCommandController.create` rejects a Workspace whose directory is missing with `workspace/directory-missing` instead of creating an empty twin folder. `forkSession` seeds the child `header.cwd` with the owning Workspace's current path. Cold `SessionSkillCatalog.list` and `workspaceFiles.scopeOf` resolve directories through `workingDirectory.resolveDirectory`.
- `ScheduleService` listens to `workspace/relocated` to rewrite stored `new` / `new_once` task creation paths and follows uniquely displaced Workspaces at delivery time. `WorktreeService` rebases displaced `repositoryRoot` and in-repo checkout paths on `exit`, `restore`, and archive cleanup, clearing stale pre-move Git worktree registrations.
- `WorkspaceController` exposes `workspace/relocate` and `workspace/relocateBatch` (`owner-only` in liveshare), and `ui-workspace` provides a **Relocate folder** menu action and modal with automatic sibling batch relocation when a parent directory moves.
- `JsonlSessionPersistence.readListedHeader` logs a warning naming the file path and failure reason before omitting an unsupported or corrupt Session log (including single-frame Zstandard recompression) from `list()`.

## Alternatives considered

**Keep `workspaceDomainSpec` at version 2 with an optional `previousPaths` field.** Zod strips unknown keys on parse, so an older version-2 build opening and writing a relocated Workspace record would silently erase `previousPaths` and drop accounted Sessions on the next restart.

**Enable ancestor directory fallback unconditionally by default.** `sandboxPolicy` uses `workingDirectory.get(session)` as the `workspace-write` boundary; automatically walking up to parent directories without opt-in would widen the writable root if a Session directory disappeared. Keeping `'error'` as the default and exposing `missingOriginalFallback: 'ancestor'` lets headless workflows opt in safely.

**Rewrite stored Session headers and move project storage buckets during relocation.** Session logs are immutable append-only generations whose physical directories derive from `header.cwd`; preserving `header.cwd` and re-anchoring through `previousPaths` plus `workspace-root/change` avoids rewriting historical logs.

## Consequences

Relocating one Workspace or a renamed parent folder of sibling Workspaces preserves Workspace identity, order, `defaultWorkspaceId`, and Session ownership across restarts and recreated old paths. Live turns, cold reads, forks, scheduled tasks, and worktree exits/restorations follow the relocated root immediately. Missing Workspace directories fail explicitly on Session creation instead of creating empty twins, and corrupt single-frame Zstandard Session logs report a warning on listing.
