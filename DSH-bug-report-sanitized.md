---
domain: tools/dsh
type: bug-report
date: 2026-12-02
status: proposed
confidence: high
---

# Sanitized Bug Report — DSH workspace-relocation failure (DSH 0.2.2-rc.5)

> **Sanitization note:** usernames, personal folder/project names, session and workspace UUIDs, cloud-folder names, and the reporter's timezone have been replaced or removed. Nothing in this report identifies the reporter or their files. DSH-internal facts (version, package paths, line numbers, error text) are preserved verbatim.

## Sanitization key

| Category | Placeholder used |
|---|---|
| macOS username / home | `<user>`, `~` |
| Personal vault name (old & new location) | `<vault>` → `~/Documents/<vault>` (old), `~/vaults/<vault>` (new) |
| User's personal project name (in session titles) | `<project>` |
| Setup session (the one that broke) | `S-MAIN` |
| Sibling session in the same workspace | `S-SIB` |
| Subagent session of S-MAIN | `S-SUB` |
| Continuation forks (clicking "Continue") | `F1`, `F2` |
| Reporter session | `S-REPORT` |
| Workspace records | `WS-OLD` (old path), `WS-NEW` (new path), `WS-DEFAULT`, `WS-ICLOUD` |
| iCloud folder with personal folder names | `<icloud>/<project-folder>` (mentioned once, then omitted) |
| Backup directory timestamps | `~/.dsh-repair-backup-<ts>` |
| Timezone (Asia/Shanghai, UTC+8) | removed → "local time" |

## 1. Summary

A DSH session whose **workspace directory is moved or deleted cannot ever run another turn**: the turn is aborted by a hard error *before the model can act*, "Continue" forks a new session that inherits the dead working directory and fails identically, and a session file that violates DSH's on-disk frame-layout rule is **silently omitted** from the session list.

Trigger in the real incident: the session's own agent executed an approved, successful relocation of its own workspace (`mv` of the workspace folder, 1091 files moved, verified). The operation succeeded — but the session itself became unusable, because DSH has no supported way to change a session's or workspace's recorded path.

## 2. Verbatim error log (sanitized)

Core error, repeated 3× (S-MAIN turns 118 & 119, and fork F1):

```
working-directory: directory does not exist: "~/Documents/<vault>";
the current working directory "~/Documents/<vault>" is also unavailable
```

### S-MAIN (original session)

```
[local time 20:04:57] turn/start turn=118
[20:04:57] user/message: "do step 2"                       (execute the planned workspace move)
[20:05:34] assistant/message (model acted)
[20:05:34] tool/call: bash
[20:05:34] approval/asked: escalate sandbox to danger-full-access (approved 20:05:39, allowed-once)
[20:05:42] tool/result:
   === preflight ===        Obsidian not running
   === move ===             moved
   === verify ===           new path exists: 1091 entries / old path gone
   === record updates ===   records updated
[20:05:42] turn/end 118 → ERROR (first occurrence of the message above)
[20:06:32] turn/start 119
[20:06:32] turn/end 119 → ERROR (second occurrence; the user had asked to
            "reload the workspace from the new directory" — the model never ran,
            so it could not even attempt a cd)
```

### F1 (fork created by "Continue" at 20:07:33)

Header: `{"isSeeded":true, "cwd":"~/Documents/<vault>", ...}` — the dead path is inherited.

```
[20:06:32] turn/end 119 → ERROR (third occurrence, identical message)
[20:06:32] session/end-seed {"inherited":true}
```

### F2 (second fork, 20:46:42, archived by the user)

```
[20:46:42] session/title {"title":"Setting Up DSH from <project> Notes (1)", ...}
```

## 3. Root cause chain (verified against installed DSH source)

Source paths are inside the packaged app: `.../app.asar/dsh/node_modules/`. Package names and line numbers are exact.

1. **Session cwd lives in the session log header, not the registry.**
   `@deepseek-ai/dsh-working-directory/lib/index.js` — working-directory projection initialized from `header.cwd`.
2. **Missing cwd aborts the turn before the model acts.**
   Same file — `ensure(agent, signal)` L110–L133; error text L126. It runs during `system-prompt/assemble`. Its documented recovery ("restore the original project when it disappeared") only falls back to the *same* header cwd — useless when the original project itself moved.
3. **The sandbox workspace root is the header cwd, by design immutable.**
   `@deepseek-ai/dsh-sandbox-policy/lib/index.js` — `sessionWorkspaceRoot(session)` L186 reads `session.header.cwd`; comment L112: "mode log and immutable cwd travel together". A later `cd` cannot move the workspace-write boundary; the session cannot re-anchor itself.
4. **Session storage directories derive from the header cwd string.**
   `@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js` — `projectKey` L880, `projectDir` L907, `sessionDir` L919.
5. **No supported operation changes a workspace's path.**
   `@deepseek-ai/dsh-api-workspace-controller/lib/index.js` — workspace `rename` is title-only; `register/create` keys on the canonical path. No path-update method exists.

## 4. Secondary finding — storage-format invariant and silent session drop

DSH stores sessions as zstd-compressed JSONL written with **Node's `node:zlib` zstd**, as **concatenated frames**: the first frame must contain **exactly one header record**; later frames hold event rows.

- `@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js` L16 — zstd APIs imported from `node:zlib`.
- `decodeStreamingMigration()` L1773–L1796 — the first decoded frame must pass `assertIndependentHeaderFrame`; remaining frames stream as rows; frames must end on record boundaries.
- `assertIndependentHeaderFrame(plaintext)` L1897–L1899 — throws:
  `"corrupt Zstandard session log: first frame is not exactly one header line"`
- **Failure mode:** a session file violating this rule is rejected at load and the session is **silently omitted** from the sidebar — no error is surfaced to the user.

Reproduced in memory with DSH's own runtime (no files touched):

```
[PASS] DSH layout  (first frame = header line only)          -> session loads
[FAIL] single-frame recompress (header + rows in one frame)
       -> "corrupt Zstandard session log: first frame is not exactly one header line"
       -> session silently disappears from the sidebar
```

This is what happened during the recovery: an out-of-band repair recompressed session files into one frame; after reboot the sessions vanished with no error. Re-splitting into header-frame + rows-frames restored them.

## 5. Reproduction recipe

1. Open a DSH session in a workspace folder `A`; have a conversation.
2. Move folder `A` elsewhere (Finder rename/move, or the agent itself running an approved `mv A A2`).
3. Send any message. **Actual:** hard `WORKING_DIRECTORY_UNAVAILABLE` error; no model output; every subsequent turn fails the same way. **Expected:** the session stays usable or offers a recovery path (e.g., re-anchor to `A2`).
4. Click "Continue". **Actual:** a new seeded session inherits the dead cwd and fails identically. **Expected:** continuation is usable or asks for the new workspace location.
5. Optional secondary bug: repair tooling that recompresses the session file into a single zstd frame makes the session silently disappear from the sidebar at next boot.

No data loss occurs at any step (transcripts and files remain intact); the failure is availability and UX, not data.

## 6. Recovery used (summary, sanitized)

Out-of-band, with the app quit and full backups taken: (1) repointed the recorded cwd in the session headers to the new path; (2) moved session storage dirs to the new project dir; (3) removed both accidental forks; (4) merged the workspace registry (deleted the old-path record, attached sessions to the new-path record); (5) removed the temporary symlink; (6) restored the header-frame + rows-frames layout. Verified end state: one workspace, sessions grouped correctly, no leftovers.

## 7. Impact and open questions for maintainers

1. Workspace relocation has no supported product flow → wedged sessions with no in-product recovery. Consider a *relocate workspace / re-anchor session* operation (registry path update + session re-anchor, validated against canonical paths).
2. `ensure()` fails before the model can act — consider a model-visible recovery path (notice + re-anchor tool call) instead of a hard throw, with the header-cwd sandbox boundary updated accordingly.
3. The continue/fork flow orphans forks when the source workspace path is missing — defer attachment until the cwd resolves, or let the user pick a workspace.
4. Boot-time reconciliation could detect workspace records whose stored path ≠ `realpath(stored path)` and offer repair instead of silently filtering members.
5. Diagnosability: sessions that fail to load are silently hidden — surface an error entry (session id + reason) in the UI or logs.
6. Storage contract: the frame-layout rule (first frame = exactly one header record; record-aligned frames; `node:zlib` zstd) is undocumented — out-of-band repairs break sessions invisibly.

---

**What was sanitized:** macOS username, home-directory paths, vault and project names (including the personal project name inside session titles), all session/workspace UUIDs (aliased), the personal iCloud folder names, backup timestamps, and the reporter's timezone. **Kept intentionally:** DSH version, DSH package paths and line numbers, error text, generic tool names, and event timings (local time only).

## Proposed fix

The single defect in this report that is both real and safely fixable without changing the documented design is item 7.5: a Session that fails to load is dropped from listings with no trace. Listing resilience itself is intentional — one bad log must not fail an entire root — but the omission was silent.

- `packages/session/session-persistence-jsonl/src/index.ts` — `readListedHeader` now logs the skipped log's path and the refusal reason through the plugin logger before it omits the generation from the listing.
- `packages/session/session-persistence-jsonl/tests/jsonl.spec.ts` — the stored-format refusal test asserts that diagnostic.

The remaining items (1–4, 6) are genuine product gaps but are design changes, not defects; section 3 shows that the immutable header cwd, the sandbox boundary, and the storage-path derivation are all deliberate, so fixing them requires a supported relocate/re-anchor flow rather than a local patch.
