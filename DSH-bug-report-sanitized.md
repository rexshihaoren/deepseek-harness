# Workspace relocation wedges existing Sessions and hides their logs from listings

## Summary

When the directory a Session was created in is moved, renamed, or deleted, resuming that Session
aborts with `WORKING_DIRECTORY_UNAVAILABLE` and there is no supported way to recover it. The Session
is also absent from `sessionPersistence.list()`, so neither the resume path nor the listing path
tells the user what happened. Renaming the Workspace in the GUI does not help: it changes only the
display title and never relocates anything on disk.

## Environment

- DSH `0.2.2-rc.5` (reported); the same code paths are present on current `master` (`0.2.3-alpha.3`).
- macOS; default session storage root under the user's home directory.
- A Session created in a project directory, later moved or renamed outside DSH.

## Steps to reproduce

1. Open DSH in directory `A` and complete at least one turn so a Session is persisted.
2. Exit DSH.
3. Move or rename directory `A` on disk (for example `A` -> `B`), or delete it.
4. Reopen DSH and try to resume the Session from step 1.

## Current behavior

- Resume hard-aborts with `WorkingDirectoryError` / `WORKING_DIRECTORY_UNAVAILABLE`. The message is
  the `working-directory: directory does not exist: ...` form; the Session cannot be activated.
- The Session does not appear in the Session listing at all, so the failure is invisible from the
  UI and from the listing API.
- Renaming the Workspace through the controller (`rename`) changes only the label; the stored
  locations are unchanged, so the wedge persists.

## Expected behavior

- The Session should remain discoverable, and either resolve to a usable directory or fail with a
  visible, actionable report. A single unreadable Session log should never be silently hidden.

## Root-cause chain

1. `session.header.cwd` records the original project directory and is immutable; the Session
   projection (`workspace-root/change`) carries the *effective* directory, but the header keeps
   identifying the original project
   ([working-directory README](packages/session/working-directory/README.md)).
2. `WorkingDirectory.ensure()` falls back to `agent.session.header.cwd ?? this.defaultDirectory`; when
   that directory also does not exist it aborts with `WORKING_DIRECTORY_UNAVAILABLE`
   ([src/index.ts](packages/session/working-directory/src/index.ts#L168-L188)).
3. The `workspace-write` sandbox root is derived from the Session working directory, so a relocated
   project also invalidates the write root.
4. JSONL storage paths are derived from the header cwd: `projectKey(cwd)` / `projectDir(root, cwd)` /
   `sessionDir(...)` / `generationLogPath(root, cwd, ...)`
   ([format.ts](packages/session/session-persistence-jsonl/src/format.ts#L227-L306)). There is no
   supported operation that updates a recorded cwd, so the log stays under the old key forever.
5. Renaming a Workspace is title-only by design
   ([workspace-controller](packages/api/workspace-controller/src/index.ts#L95-L122)), which is why the
   GUI rename does not unblock the Session.

## Secondary finding: unreadable logs are dropped from listings with no trace

When a listed generation cannot be read because its header is unsupported or corrupt, the listing
path returns `undefined` and omits the Session, which is intentional so one bad log cannot fail an
entire root. The omission was silent, however: nothing recorded the path or the reason, so the
Session disappeared from every surface with no diagnostic
([src/index.ts](packages/session/session-persistence-jsonl/src/index.ts#L1273-L1290)).

## Impact

- Sessions become unreachable after an ordinary filesystem move, with no recovery path and no
  message explaining the state.
- The failure mode is undiagnosable: the listing silently omits the affected Session.

## Proposed fix

1. Report skipped logs. Before omitting an unsupported or corrupt generation from a listing, log its
   path and the refusal reason through the plugin logger. This keeps listing resilient while making
   the omission visible. Implemented in
   [src/index.ts](packages/session/session-persistence-jsonl/src/index.ts) with a matching assertion
   in the stored-format refusal test.
2. Follow-up (not in this change): give a relocated project a supported recovery path — for example,
   resolving the recorded cwd to a moved directory, or offering an explicit "relocate/reopen in a new
   directory" operation — rather than only documenting the stub. Today this is a documented
   limitation ("The service does not choose or recreate a repository").
