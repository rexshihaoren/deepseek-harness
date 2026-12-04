---
kind: upgrade-guide
description: "Workspace Remote 新增 relocate；working-directory 的 ensure 可经已搬迁的 Workspace 路径恢复。"
---

# Workspace 路径搬迁与 working-directory 恢复

[English](guide.md) | 中文

## 变更

Host 与 Remote 客户端可通过 `workspace/relocate`（`ctx.workspaceRegistry.relocate`、Client `workspaces.relocate`）将已有 Workspace 指向另一个绝对目录。仅改标题的 `rename` 不变。搬迁会在 `previousPaths` 中保留历史规范路径，使已计入 Session 在旧目录仍存在或之后重建时仍维持归属；目标路径已被其他 Workspace 占用时以 `workspace/path-conflict`（`WorkspacePathConflictError`）拒绝。当 Session 的当前目录与原始项目目录均不可用时，`ctx.workingDirectory.ensure` 以及只读的 `ctx.workingDirectory.resolveDirectory`（供冷态技能目录与工作区文件视图使用）经由 `working-directory/recover` 瀑布恢复，默认回退到可选 Workspace 注册表中该 Session 的当前 Workspace 路径。在已搬迁的 Workspace 中 Fork Session 时，子会话的 header `cwd` 会写入 Workspace 的当前路径，确保挂接成功。

## 迁移

1. 项目目录在磁盘上移动后，对同一项目身份调用 `workspace/relocate`（或 `ctx.workspaceRegistry.relocate(id, path)`）并传入仍存在的绝对目录；不要在新路径再创建一个 Workspace 并丢弃旧注册。
2. 用 `workspace.status() === 'ok'`、匹配的 `workspace.path`，以及对原始路径已不存在但仍被计入的 Session 成功跑通下一轮（或 SDK `getWorkingDirectory`）来确认。
