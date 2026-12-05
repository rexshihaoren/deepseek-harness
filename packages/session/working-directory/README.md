---
description: "Change one Session’s working directory while existing processes retain theirs. The selected directory survives replay and appears in user context. A Session follows its relocated Workspace unless it still has an independent directory, such as a worktree."
kind: "package-reference"
---

# @deepseek-ai/dsh-working-directory

English | [中文](README.zh.md)

## Summary

Change one Session’s working directory while existing processes retain theirs. The selected directory survives replay and appears in user context. A Session follows its relocated Workspace unless it still has an independent directory, such as a worktree.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount alongside `fs`, `sessionProjections`, and `systemPrompt`. `defaultDirectory` selects an absolute fallback for Sessions without an original directory; omission uses the launch directory. See the [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-working-directory).

```yaml
- name: '@deepseek-ai/dsh-working-directory'
```

-----

Client programs that read the `workingDirectory` projection import its type declarations from `@deepseek-ai/dsh-working-directory/types`, which loads no runtime code.

`ensure` keeps an existing recorded directory unless it identifies a former root of the Session's Workspace. Otherwise it tries the Workspace's relocated root, or the original project if the Workspace has not moved. If neither candidate is usable, `working-directory/recover` listeners can supply ordered alternatives; the optional Workspace registry supplies the owning Workspace's path by default. Former Workspace roots remain ineligible even if they reappear or a candidate names one through a symlink.

`resolveDirectory` makes the same choice for read-only inspection without changing the log or queuing a notice. When no eligible directory exists, it returns the relocated Workspace path, or the recorded fallback spelling if there was no relocation. If the relocated path points back to a former root, the read fails instead. Filesystem failures other than a missing path propagate.

Directory validation and publication delegate through `working-directory/access`, so the owner of a directory being removed can hold `ensure` and `set` into that directory until its operation settles. A listener waits only for an operation on the requested or current path, honours the request's `signal` while waiting, and otherwise calls `next()` at once; a rejection fails that access and leaves the recorded directory unchanged, with no fallback.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Session projection exposes the committed directory in Session observations; the header continues to identify the original project. Every change the service records is a `workspace-root/change`. The fold ignores the `working-directory/change` events earlier releases stored, which no writer records now, so a directory the model once chose never becomes the workspace. Changes serialize per Session, validate through the filesystem provider, check cancellation and Agent lifetime, commit an event, and queue a user-context notice. If notice queuing fails after commit, the operation returns the committed directory and logs a warning; the next request or resume still receives the required directory context. Prompt assembly validates the current directory before publishing its required context contribution. Existing processes and sandbox grants keep their independent ownership. The [service implementation](src/index.ts) defines the API. `WorkingDirectoryError` distinguishes an invalid path (`WORKING_DIRECTORY_INVALID`), an explicit change naming no existing directory (`WORKING_DIRECTORY_NOT_FOUND`), and failed validation with no usable directory or a disposed service (`WORKING_DIRECTORY_UNAVAILABLE`).

No runtime invariant companion is published because the service reads its only directory state from the Session projection and checks filesystem validity at use.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Working directories](../../../docs/subsystems/working-directory.md) — shared runtime behavior.
- [Session group](../README.md) — durable Session services.
- [Testing](../../../docs/testing.md) — composition and replay verification.

-----

<a id="model-experience"></a>
## Model Experience

### Working directory context

#### What the model sees

The current value is `Current working directory: <JSON-quoted absolute path>.` Each committed change, including automatic recovery, attempts to queue a user-context notice through the ordinary Agent inbox. Cancellation or disposal may discard unadmitted notices; the durable directory remains available to the next request. Directory context stays outside the system prompt and remains enabled when optional runtime context is disabled.

#### Token effect

The initial snapshot and changed values add user-context tokens; unchanged snapshots are not repeated.

#### KV Cache effect

Directory transitions append context without replacing the stable system-prompt prefix. A changed directory or recovery creates new context after retained history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Stored directory changes** — a Session stored by an earlier release resumes in its original project, even when it had entered a worktree or its model had changed directory. `enter_worktree` or another Host move returns it to the worktree.
- **Unavailable directory** — when no eligible directory exists, prompt assembly rejects every model turn. Restore the selected project, relocate the Workspace, or use SDK `setWorkingDirectory` (`set_working_directory` in Python) or `ctx.workingDirectory.set` to select an existing independent directory before retrying.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
