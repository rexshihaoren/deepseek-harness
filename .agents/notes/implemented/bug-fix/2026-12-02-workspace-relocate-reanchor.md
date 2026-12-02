# Agent Note: Workspace relocate after directory moves

Status: implemented

English | [中文](2026-12-02-workspace-relocate-reanchor.zh.md)

## Problem

Moving a Workspace directory on disk (Finder rename, `mv`, or an agent-approved relocation) left Sessions unable to start another turn: `workingDirectory.ensure` threw `WORKING_DIRECTORY_UNAVAILABLE` during prompt assembly before the model could act, Continue forks inherited the dead header cwd, and title-only Workspace `rename` could not rewrite the stored path. Operators had only out-of-band edits or temporary symlinks.

## Decision

**Workspace path rewrite is a first-class Host operation, and `ensure` recovers through it.**

- `Workspace.relocate` / `WorkspaceRegistry.relocate` canonicalize an existing directory, refuse collisions with another Workspace path, refresh accounted Session indexes so a just-removed origin stays a missing-directory member, then persist the new path.
- The Workspace Controller exposes Remote `relocate`; Client `workspaces.relocate` mirrors it.
- When current and origin directories are both missing, `WorkingDirectoryService.ensure` consults the optional `workspaceRegistry.workspaceForSession` and recovers to that Workspace path when it exists, committing the usual `workspace-root/change` and recovery notice.
- Header cwd remains the original project identity; storage project keys derived from it are unchanged.

## Alternatives considered

**Soft-fail `ensure` and let the model call a recovery tool.** The model must not move the workspace-write boundary; directory changes stay Host-owned (`set` / relocate).

**Delete the old Workspace and `create` at the new path.** That drops stable Workspace id, order, and Session accounting, and attach still requires header cwd to match the new path while the origin is missing.

**Auto-detect moves via `realpath` of a remembered inode.** Portable identity across platforms and network mounts is unreliable; an explicit Host path choice is the supported repair.

**Only document SDK `setWorkingDirectory`.** That recovers one live Session but leaves the registry pointing at a missing directory and does not help cold Sessions until each is opened and set.

## Consequences

A Host that learns the new path can relocate once; accounted Sessions resume on the next `ensure` without rewriting header cwd. Forks created while the origin was missing still fail attach until their cwd resolves; UI relocate affordances and Continue seeding remain follow-ups. Corrupt single-frame zstd Session logs stay a separate diagnosability gap.
