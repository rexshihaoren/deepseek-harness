---
kind: upgrade-guide
description: "Workspace Remote gains relocate; working-directory ensure recovers through a relocated Workspace path."
---

# Workspace relocate and working-directory recovery

English | [中文](guide.zh.md)

## Change

Hosts and Remote clients can point an existing Workspace at another absolute directory through `workspace/relocate` (`ctx.workspaceRegistry.relocate`, Client `workspaces.relocate`). Title-only `rename` is unchanged. When a Session's current and original directories are both missing, `ctx.workingDirectory.ensure` recovers to that Session's Workspace path when the optional Workspace registry accounts the Session and the directory exists.

## Migration

1. Call `workspace/relocate` (or `ctx.workspaceRegistry.relocate(id, path)`) with an existing absolute directory after a project folder moves; do not create a second Workspace at the new path and abandon the old registration when the same project identity should continue.
2. Confirm with `workspace.status() === 'ok'`, matching `workspace.path`, and a successful next turn (or SDK `getWorkingDirectory`) on an accounted Session whose origin path no longer exists.
