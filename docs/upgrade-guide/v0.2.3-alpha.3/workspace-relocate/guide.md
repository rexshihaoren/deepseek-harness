---
kind: upgrade-guide
description: "Workspace Remote gains relocate; working-directory ensure recovers through a relocated Workspace path."
---

# Workspace relocate and working-directory recovery

English | [中文](guide.zh.md)

## Change

Hosts and Remote clients can point an existing Workspace at another absolute directory through `workspace/relocate` (`ctx.workspaceRegistry.relocate`, Client `workspaces.relocate`). Title-only `rename` is unchanged. Relocating preserves prior canonical paths in `previousPaths`, so accounted Sessions keep membership even if the old directory still exists or reappears later; target collisions fail with `workspace/path-conflict` (`WorkspacePathConflictError`). When a Session's current and original directories are both missing, `ctx.workingDirectory.ensure` and read-only `ctx.workingDirectory.resolveDirectory` (used by cold skill catalogs and workspace file scopes) recover through the `working-directory/recover` waterfall, defaulting to the Session's current Workspace path when the optional Workspace registry accounts it. Forking a Session inside a relocated Workspace seeds the child's header `cwd` with the Workspace's current path so attachment succeeds.

## Migration

1. Call `workspace/relocate` (or `ctx.workspaceRegistry.relocate(id, path)`) with an existing absolute directory after a project folder moves; do not create a second Workspace at the new path and abandon the old registration when the same project identity should continue.
2. Confirm with `workspace.status() === 'ok'`, matching `workspace.path`, and a successful next turn (or SDK `getWorkingDirectory`) on an accounted Session whose origin path no longer exists.
