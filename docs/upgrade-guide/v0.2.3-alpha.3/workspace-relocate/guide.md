---
kind: upgrade-guide
description: "Workspace Remote gains relocate; working-directory ensure recovers through a relocated Workspace path."
---

# Workspace relocate and working-directory recovery

English | [中文](guide.zh.md)

## Change

Hosts and Remote clients can point an existing Workspace at another directory through `workspace/relocate` (`ctx.workspaceRegistry.relocate`, Client `workspaces.relocate`). `rename` still changes only the title. Sessions keep their Workspace membership. A second Workspace registered at the old path cannot claim them. A destination owned by another Workspace returns `workspace/path-conflict`; an invalid destination returns `workspace/invalid-path`. Storage failures are not path errors.

An accounted Session that was using the old Workspace root follows the new root even if the old directory still exists or is recreated. A valid independently selected worktree stays selected. Cold skill and file reads do not change the Session log. The next live turn records the directory change; a fork retains its inherited events and uses the new root if its inherited directory was the displaced root.

## Migration

1. Call `workspace/relocate` (or `ctx.workspaceRegistry.relocate(id, path)`) with an existing absolute directory after a project folder moves; do not create a second Workspace at the new path and abandon the old registration when the same project identity should continue.
2. Check that `workspace.status()` resolves to `'ok'` and `workspace.path` is the new directory. In a Session that used the displaced root, verify that the Files view or the next turn shows the new directory. You do not need to remove the old directory.
