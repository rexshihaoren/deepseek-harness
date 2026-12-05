---
kind: upgrade-guide
description: "Workspace Remote 新增 relocate；working-directory 的 ensure 可经已搬迁的 Workspace 路径恢复。"
---

# Workspace 路径搬迁与 working-directory 恢复

[English](guide.md) | 中文

## 变更

Host 与 Remote 客户端可通过 `workspace/relocate`（`ctx.workspaceRegistry.relocate`、Client `workspaces.relocate`）将已有 Workspace 指向另一个目录。`rename` 仍只改标题。Session 保持原有归属；在旧路径注册的第二个 Workspace 不能接管这些 Session。目标已属于其他 Workspace 时返回 `workspace/path-conflict`，目标路径无效时返回 `workspace/invalid-path`。存储故障不属于路径错误。

原先使用 Workspace 旧根目录的成员 Session 会跟随新根目录，即使旧目录仍然存在或已被重建。单独选定且仍有效的工作树不受影响。冷态技能和文件读取不修改 Session 日志。下一个活态轮次会记录目录变更；派生会话保留继承的事件，若继承的目录是已被替换的根目录，则使用新根目录。

## 迁移

1. 项目目录在磁盘上移动后，对同一项目身份调用 `workspace/relocate`（或 `ctx.workspaceRegistry.relocate(id, path)`）并传入仍存在的绝对目录；不要在新路径再创建一个 Workspace 并丢弃旧注册。
2. 确认 `workspace.status()` 解析为 `'ok'`，且 `workspace.path` 是新目录。在原先使用旧根目录的 Session 中，检查文件视图或下一个轮次是否显示新目录。无需删除旧目录。
