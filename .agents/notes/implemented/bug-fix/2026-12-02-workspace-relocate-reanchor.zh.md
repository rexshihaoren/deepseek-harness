# Agent Note: 目录移动后的 Workspace 路径搬迁

Status: implemented

[English](2026-12-02-workspace-relocate-reanchor.md) | 中文

## Problem

在磁盘上移动 Workspace 目录（Finder 重命名、`mv`，或经批准的代理搬迁）后，Session 无法再开新一轮：`workingDirectory.ensure` 在提示词组装阶段抛出 `WORKING_DIRECTORY_UNAVAILABLE`，模型来不及行动；Continue 派生会话继承失效的 header cwd；仅改标题的 Workspace `rename` 无法改写存储路径。运维只能做带外修补或临时符号链接。

## Decision

**Workspace 路径改写是一等 Host 操作，且 `ensure` 经它恢复。**

- `Workspace.relocate` / `WorkspaceRegistry.relocate` 将仍存在的目录规范化，拒绝与其他 Workspace 路径冲突，刷新已计入 Session 的索引使刚消失的原点保留为缺目录成员，然后持久化新路径。
- Workspace Controller 暴露 Remote `relocate`；Client `workspaces.relocate` 与之对应。
- 当当前目录与原点都不存在时，`WorkingDirectoryService.ensure` 查阅可选的 `workspaceRegistry.workspaceForSession`，若该 Workspace 路径存在则恢复到该路径，并提交常规的 `workspace-root/change` 与恢复通知。
- header cwd 仍标识原始项目；由其派生的存储项目键不变。

## Alternatives considered

**让 `ensure` 软失败并由模型调用恢复工具。** 模型不得移动 workspace-write 边界；目录变更仍由 Host 拥有（`set` / relocate）。

**删除旧 Workspace 并在新路径 `create`。** 会丢掉稳定的 Workspace id、顺序与 Session 记账，且在原点缺失时 attach 仍要求 header cwd 与新路径一致。

**靠记住的 inode 的 `realpath` 自动发现搬迁。** 跨平台与网络挂载的身份不可靠；显式 Host 选路径才是支持的修复方式。

**仅文档化 SDK `setWorkingDirectory`。** 这只能恢复一个活 Session，注册表仍指向缺失目录，冷 Session 仍需逐个打开并 set。

## Consequences

Host 得知新路径后可一次 relocate；被计入的 Session 在下一次 `ensure` 即可恢复，无需改写 header cwd。原点缺失期间创建的 fork 在 cwd 可解析前仍无法 attach；UI 搬迁入口与 Continue 播种仍是后续工作。损坏的单帧 zstd Session 日志仍是独立的可诊断性缺口。
