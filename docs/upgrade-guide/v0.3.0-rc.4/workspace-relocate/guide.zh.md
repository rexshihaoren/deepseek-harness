---
kind: upgrade-guide
description: "`workspace` 存储领域因记录迁移历史升级至版本 3；在目录已缺失的工作区中创建会话改为以 `workspace/directory-missing` 拒绝，而不再静默重建空文件夹。"
---

# 工作区迁移领域版本 3 与缺失目录创建拒绝

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-workspace` 中的 `workspace` 存储领域（`workspaceDomainSpec`）从版本 `2` 升级至版本 `3` 并声明 `compatibleVersions: [2]`，用于在已迁移的工作区记录上保存可选的 `previousPaths`。现有版本 2 数据在只读打开时不改写，首次写入时盖上版本 3 戳。仅识别版本 2 的旧版本会以 `version-mismatch` 拒绝版本 3 单元，而不会在写入时剥离 `previousPaths`。

使用 `workspaceId` 调用 `session/create` 时，若该工作区登记的目录在磁盘上已不存在，现在会以 `workspace/directory-missing`（`{ workspaceId, path }`）拒绝，而不再在旧路径上静默创建空替换目录。

受影响方：计划从版本 3 `workspace` 存储降级至早期 DSH 版本的运维人员，以及依赖 `session/create({ workspaceId })` 自动重建已删除工作区目录的调用方。

## 迁移

1. 若可能需要降级回本次变更前的版本，请在升级前备份 `<DSH_HOME>/storages/workspace.json`（或对应的 SQLite 存储数据库）。
2. 当工作区文件夹被移动或重命名后，在新建会话前先调用 `workspace/relocate`（若整个父目录重命名且包含多个工作区，调用 `workspace/relocateBatch`），或在工作区菜单中使用**更改文件夹**操作。
3. 更新处理 `session/create` 错误的客户端与脚本，遇到 `workspace/directory-missing` 时引导用户迁移工作区或恢复原目录。
4. 在迁移后的工作区下打开已有会话并执行新一轮对话或分叉，确认不再出现 `WORKING_DIRECTORY_UNAVAILABLE` 或 `session/workspace-attach-failed`。
