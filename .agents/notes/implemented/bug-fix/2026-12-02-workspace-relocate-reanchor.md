# Agent Note: Workspace relocate after directory moves

Status: implemented

English | [中文](2026-12-02-workspace-relocate-reanchor.zh.md)

## Problem

Moving a Workspace directory on disk (Finder rename, `mv`, or an agent-approved relocation) left Sessions unable to start another turn: `workingDirectory.ensure` threw `WORKING_DIRECTORY_UNAVAILABLE` during prompt assembly before the model could act, Continue forks inherited the dead header cwd, and title-only Workspace `rename` could not rewrite the stored path. Operators had only out-of-band edits or temporary symlinks.

## Decision

**Workspace path rewrite is a serialized registry operation, and both live and cold directory reads recover through it.**

- `WorkspaceRegistry.relocate(id, path)` runs inside the registry's serialized operation queue, canonicalizes an existing directory, rejects unknown ids with `WorkspaceNotFoundError` and collisions with `WorkspacePathConflictError`, refreshes accounted Session indexes, and records displaced canonical paths in `previousPaths` so accounted Sessions keep membership even if the old directory still exists or reappears after restart. `Workspace` itself does not expose an unsynchronized `relocate` method.
- The Workspace Controller exposes Remote `workspace/relocate` with typed `workspace/not-found`, `workspace/path-conflict`, and `workspace/invalid-path` error mapping; Client `workspaces.relocate` mirrors it.
- When current and origin directories are both missing, `WorkingDirectoryService.ensure` and read-only `WorkingDirectoryService.resolveDirectory` consult the `working-directory/recover` waterfall (defaulting to the Session's current Workspace path when the optional `workspaceRegistry` accounts the Session) and adopt the first existing directory; `ensure` commits `workspace-root/change` and a recovery notice, while cold surfaces (`SessionSkillCatalog.list` and `WorkspaceFiles.scopeOf`) resolve without mutating the log or activating an Agent.
- `SessionController.fork` seeds a forked child's `header.cwd` with the owning Workspace's current `path` so forking a Session inside a relocated Workspace attaches cleanly.
- Header `cwd` on existing Sessions remains the original project identity; storage project keys derived from it are unchanged.

## Alternatives considered

**Soft-fail `ensure` and let the model call a recovery tool.** The model must not move the workspace-write boundary; directory changes stay Host-owned (`set` / relocate).

**Delete the old Workspace and `create` at the new path.** That drops stable Workspace id, order, and Session accounting, and attach still requires header cwd to match the new path while the origin is missing.

**Auto-detect moves via `realpath` of a remembered inode.** Portable identity across platforms and network mounts is unreliable; an explicit Host path choice is the supported repair.

**Only document SDK `setWorkingDirectory`.** That recovers one live Session but leaves the registry pointing at a missing directory and does not help cold Sessions until each is opened and set.

## Consequences

A Host that learns the new path can relocate once; accounted Sessions keep membership across copy-then-relocate, directory reappearance, and restarts, cold skill catalogs and file views follow the relocated root immediately, live turns recover on the next `ensure` without rewriting header `cwd`, and forks attach cleanly to the relocated Workspace. UI relocate affordances remain a separate follow-up. Corrupt single-frame zstd Session logs stay a separate diagnosability gap.
