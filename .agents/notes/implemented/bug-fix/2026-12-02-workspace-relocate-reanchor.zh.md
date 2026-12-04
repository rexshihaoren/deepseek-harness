# Agent Note: 目录移动后的 Workspace 路径搬迁

Status: implemented

[English](2026-12-02-workspace-relocate-reanchor.md) | 中文

## Problem

在磁盘上移动 Workspace 目录（Finder 重命名、`mv`，或经批准的代理搬迁）后，Session 无法再开新一轮：`workingDirectory.ensure` 在提示词组装阶段抛出 `WORKING_DIRECTORY_UNAVAILABLE`，模型来不及行动；Continue 派生会话继承失效的 header cwd；仅改标题的 Workspace `rename` 无法改写存储路径。运维只能做带外修补或临时符号链接。

## Decision

**Workspace 路径改写是串行化的注册表操作，活态与冷态目录读取均经其恢复。**

- `WorkspaceRegistry.relocate(id, path)` 在注册表串行操作队列内运行，规范化现存目录，对未知 id 抛出 `WorkspaceNotFoundError`、对路径冲突抛出 `WorkspacePathConflictError`，刷新已计入 Session 的索引，并将被替换的规范路径记录到 `previousPaths`，使已计入 Session 即使旧目录仍在磁盘上或重启后重建仍维持归属。`Workspace` 接口本身不暴露未串行化的 `relocate` 方法。
- Workspace Controller 暴露 Remote `workspace/relocate`，将错误类型化映射为 `workspace/not-found`、`workspace/path-conflict` 与 `workspace/invalid-path`；Client `workspaces.relocate` 与之对应。
- 当当前目录与原点都不存在时，`WorkingDirectoryService.ensure` 与只读的 `WorkingDirectoryService.resolveDirectory` 经由 `working-directory/recover` 瀑布查找候选路径（当可选 `workspaceRegistry` 计入该 Session 时默认回退到该 Workspace 的当前路径）并采用首个现存目录；`ensure` 提交 `workspace-root/change` 与恢复通知，而冷态读取面（`SessionSkillCatalog.list` 与 `WorkspaceFiles.scopeOf`）在不改写日志、不激活 Agent 的前提下直接解析。
- `SessionController.fork` 使用所属 Workspace 的当前 `path` 初始化子会话 `header.cwd`，使已搬迁 Workspace 内的 Fork 能够正常挂接。
- 既有 Session 的 header `cwd` 仍标识原始项目；由其派生的存储项目键不变。

## Alternatives considered

**让 `ensure` 软失败并由模型调用恢复工具。** 模型不得移动 workspace-write 边界；目录变更仍由 Host 拥有（`set` / relocate）。

**删除旧 Workspace 并在新路径 `create`。** 会丢掉稳定的 Workspace id、顺序与 Session 记账，且在原点缺失时 attach 仍要求 header cwd 与新路径一致。

**靠记住的 inode 的 `realpath` 自动发现搬迁。** 跨平台与网络挂载的身份不可靠；显式 Host 选路径才是支持的修复方式。

**仅文档化 SDK `setWorkingDirectory`。** 这只能恢复一个活 Session，注册表仍指向缺失目录，冷 Session 仍需逐个打开并 set。

## Consequences

Host 得知新路径后可一次 relocate；已计入 Session 在复制后搬迁、旧目录重建及重启后仍保留归属，冷态技能目录与工作区文件视图立即跟随新根路径，活态轮次在下一次 `ensure` 恢复而不改写 header `cwd`，Fork 也能顺利挂接到搬迁后的 Workspace。UI 搬迁入口仍是独立后续工作。损坏的单帧 zstd Session 日志仍是独立的可诊断性缺口。
