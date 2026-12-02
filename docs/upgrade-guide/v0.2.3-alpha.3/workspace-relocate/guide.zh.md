---
kind: upgrade-guide
description: "Workspace Remote 新增 relocate；working-directory 的 ensure 可经已搬迁的 Workspace 路径恢复。"
---

# Workspace 路径搬迁与 working-directory 恢复

[English](guide.md) | 中文

## 变更

Host 与 Remote 客户端可通过 `workspace/relocate`（`ctx.workspaceRegistry.relocate`、Client `workspaces.relocate`）将已有 Workspace 指向另一个绝对目录。仅改标题的 `rename` 不变。当 Session 的当前目录与原始项目目录都不存在时，若可选的 Workspace 注册表仍将该 Session 计入且目录存在，`ctx.workingDirectory.ensure` 会恢复到该 Workspace 路径。

## 迁移

1. 项目目录在磁盘上移动后，对同一项目身份调用 `workspace/relocate`（或 `ctx.workspaceRegistry.relocate(id, path)`）并传入仍存在的绝对目录；不要在新路径再创建一个 Workspace 并丢弃旧注册。
2. 用 `workspace.status() === 'ok'`、匹配的 `workspace.path`，以及对原始路径已不存在但仍被计入的 Session 成功跑通下一轮（或 SDK `getWorkingDirectory`）来确认。
