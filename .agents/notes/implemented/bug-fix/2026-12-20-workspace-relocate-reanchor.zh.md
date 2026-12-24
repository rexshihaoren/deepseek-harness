# Agent Note：工作区迁移、目录恢复与不可读日志告警

状态：已实现

[English](2026-12-20-workspace-relocate-reanchor.md) | 中文

## 问题

移动或重命名工作区文件夹（或其父目录，或工作树原始目录）后，实时会话会在提示词组装阶段因 `WORKING_DIRECTORY_UNAVAILABLE` 中止，Continue/分叉子会话无法挂接，冷态技能与文件视图仍读取旧路径，定时任务创建路径与工作树 `repositoryRoot` 元数据滞留旧路径，在已移动工作区中新建会话会静默重建空目录，且损坏的单帧 Zstandard 会话日志会从列表中静默消失且无任何诊断输出。

## 决策

**工作区路径迁移作为串行注册表操作，通过版本 3 持久记录保留被替代根路径，所有实时、冷态、分叉、定时任务、工作树与 UI 消费方一致跟随新路径。**

- `WorkspaceRegistry.relocate` 与 `WorkspaceRegistry.relocateBatch` 在注册表与成员队列上串行执行，使用 `relocationDirectory` 校验目标目录，以 `WorkspacePathConflictError` 拒绝路径冲突，在写入前暂存已记账会话的头部观测，批量写入中途失败时按逆序回滚已写记录，提交后派发 `workspace/relocated`。`WorkspaceRecord.previousPaths` 位于 `workspaceDomainSpec` 版本 `3`（`compatibleVersions: [2]`）下，使版本 2 存储能在写入时平滑升级，同时旧版版本 2 读取方拒绝版本 3 而不剥离 `previousPaths`。
- `WorkspaceEntity.attachSession` 在全部持久账本上强制单一归属；当工作区目录被替换为指向未占领规范目录的符号链接或目录联接时，自动采纳规范路径。`defaultWorkspaceId` 在迁移后继续绑定原工作区 id。
- `WorkingDirectoryService.ensure` 与只读 `resolveDirectory` 即使旧目录仍在磁盘或被重建，也视被替代根路径及其子目录为不合格；保留独立工作树，提交时保持已选执行主机，查询 `working-directory/recover` 瀑布事件，并提供显式配置的 `missingOriginalFallback: 'ancestor'` 以支持无头场景下删除工作树后的祖先目录恢复，同时不削弱默认的 `workspace-write` 边界约束。未挂接的后代 Session（例如子代理）通过父会话谱系继承该旧根归属，若仍使用独立检出目录则保持该目录，否则以 `WORKING_DIRECTORY_UNAVAILABLE` 拒绝，而不会在被复用的旧根中恢复。
- `SessionCommandController.create` 在工作区目录缺失时以 `workspace/directory-missing` 拒绝，不再静默创建空目录。`forkSession` 以所属工作区当前路径初始化子会话 `header.cwd`。冷态 `SessionSkillCatalog.list` 与 `workspaceFiles.scopeOf` 通过 `workingDirectory.resolveDirectory` 解析目录。
- `ScheduleService` 监听 `workspace/relocated` 改写已存 `new` / `new_once` 任务的创建路径，并在投递时跟随唯一被替代的工作区。`WorktreeService` 在 `exit`、`restore` 与归档清理中重定被替代的 `repositoryRoot` 及仓内检出路径，并清理迁移前残留的 Git 工作树登记。
- `WorkspaceController` 暴露 `workspace/relocate` 与 `workspace/relocateBatch`（liveshare 中标记为 `owner-only`），`ui-workspace` 提供**更改文件夹**菜单项与对话框，并在父目录重命名时自动提供同级工作区批量迁移选项。
- `JsonlSessionPersistence.readListedHeader` 在从 `list()` 省略不支持或损坏的会话日志（包括单帧 Zstandard 重压缩文件）之前，先记录包含文件路径与失败原因的告警日志。

## 考虑过的替代方案

**保持 `workspaceDomainSpec` 为版本 2 并仅添加可选 `previousPaths` 字段。** Zod 解析默认剥离未知字段，旧版版本 2 程序打开并写入已迁移工作区记录后会静默丢弃 `previousPaths`，导致下次重启丢失已记账会话。

**默认无条件启用祖先目录回退。** `sandboxPolicy` 以 `workingDirectory.get(session)` 作为 `workspace-write` 边界；若在会话目录消失时未经部署 opt-in 自动向上回退到父目录，会静默扩大可写范围。保持默认 `'error'` 并通过 `missingOriginalFallback: 'ancestor'` 显式启用可兼顾无头工作流与沙箱安全。

**迁移时改写已存会话头部并搬移项目存储目录。** 会话日志是不可变追加代际，物理目录由 `header.cwd` 派生；保持 `header.cwd` 不变并通过 `previousPaths` 与 `workspace-root/change` 回锚可避免改写历史日志。

## 后果

单个工作区或重命名父目录下的多个同级工作区迁移后，工作区身份、顺序、`defaultWorkspaceId` 与会话归属在重启与旧路径重现后均保持一致。实时回合、冷态读取、分叉、定时任务以及工作树退出/恢复立即使用新路径。目录缺失的工作区在新建会话时明确报错而不再生成空目录，损坏的单帧 Zstandard 会话日志在列举时会输出明确告警。
