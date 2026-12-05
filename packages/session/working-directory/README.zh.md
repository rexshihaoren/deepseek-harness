---
description: "改变一个 Session 的工作目录，同时保留已有进程各自的目录。所选目录可通过回放恢复，并出现在用户上下文中。Workspace 搬迁后，Session 会随之切换到新目录，除非它仍有独立的工作目录，例如工作树。"
kind: "package-reference"
---

# @deepseek-ai/dsh-working-directory

[English](README.md) | 中文

## 概述

改变一个 Session 的工作目录，同时保留已有进程各自的目录。所选目录可通过回放恢复，并出现在用户上下文中。Workspace 搬迁后，Session 会随之切换到新目录，除非它仍有独立的工作目录，例如工作树。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

与 `fs`、`sessionProjections` 和 `systemPrompt` 一起挂载。`defaultDirectory` 为没有原始目录的 Session 指定绝对回退目录；省略时使用启动目录。参见[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-working-directory)。

```yaml
- name: '@deepseek-ai/dsh-working-directory'
```

-----

读取 `workingDirectory` 投影的 Client 程序从 `@deepseek-ai/dsh-working-directory/types` 导入其类型声明，该入口不加载运行时代码。

如果记录的目录仍存在，且不指向该 Session 所属 Workspace 的旧根目录，`ensure` 会保留它。否则，`ensure` 会尝试搬迁后的 Workspace 根目录；若 Workspace 未搬迁，则尝试原始项目目录。如果两者都不可用，`working-directory/recover` 监听器可依次提供其他候选路径；可选的 Workspace 注册表默认提供所属 Workspace 的路径。即使旧根目录重新出现，或候选路径通过符号链接指向它，服务也不会选用它。

`resolveDirectory` 在只读检查时按相同规则选择目录，不改写日志，也不将通知排入收件箱。若没有可用目录，它会返回搬迁后的 Workspace 路径；若未搬迁，则返回记录的回退路径。如果搬迁后的路径指回旧根目录，只读检查会失败。除路径不存在以外的文件系统错误会继续向上传递。

目录验证与发布通过 `working-directory/access` 委派，使正在删除某目录的所有者可以阻塞进入该目录的 `ensure` 与 `set`，直到其操作结束。监听器只为请求路径或当前路径上的操作等待，等待时遵守请求的 `signal`，其余情况立即调用 `next()`；拒绝会使本次访问失败并保持记录的目录不变，不做回退。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

Session 投影通过 Session observation 暴露已提交的目录；header 继续标识原始项目。服务记录的每次变更都是 `workspace-root/change`。折叠忽略早期版本存储的 `working-directory/change` 事件，现在没有写入方，因此模型曾选择的目录永远不会成为工作区。每个 Session 的变更串行执行，通过文件系统 provider 验证，并检查取消状态与 Agent 生命周期，提交事件后排入用户上下文通知。若提交后通知入队失败，操作仍返回已提交的目录并记录警告；下一次请求或恢复仍会收到必需的目录上下文。提示词组装在发布必需的上下文条目前验证当前目录。已有进程与沙箱授权继续由各自的服务拥有。[服务实现](src/index.ts) 定义 API。`WorkingDirectoryError` 区分无效路径（`WORKING_DIRECTORY_INVALID`）、显式切换时指定的目录不存在（`WORKING_DIRECTORY_NOT_FOUND`），以及验证时没有可用目录或服务已释放（`WORKING_DIRECTORY_UNAVAILABLE`）。

不发布 `./invariant` 伴生模块，因为服务从 Session 投影读取唯一的目录状态，并在使用时检查文件系统有效性。

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [工作目录](../../../docs/subsystems/working-directory.zh.md) — 共享运行时行为。
- [Session 包组](../README.zh.md) — 持久化 Session 服务。
- [测试](../../../docs/testing.zh.md) — 组合与回放验证。

-----

<a id="model-experience"></a>
## 模型体验

### 工作目录上下文

#### 模型可见内容

当前值为 `Current working directory: <JSON-quoted absolute path>.` 每次已提交变更（包括自动恢复）都会尝试通过普通 Agent 收件箱排入用户上下文通知。取消或销毁可能丢弃尚未进入请求的通知；持久化目录仍可供下一次请求使用。目录上下文不进入系统提示词，即使可选运行时上下文被禁用，也仍然保留。

#### Token 影响

初始快照与变更值增加用户上下文 token；未变化的快照不会重复。

#### KV Cache 影响

目录变更追加上下文，不替换稳定的系统提示词前缀。目录变化或恢复在保留的历史之后生成新上下文。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **已存储的目录变更** — 早期版本存储的 Session 在原始项目中恢复，即使它进入过工作树或模型切换过目录。`enter_worktree` 或其他 Host 移动可以让它回到工作树。
- **目录不可用** — 没有可用目录时，提示词组装会拒绝每个模型轮次。请恢复所选项目、搬迁 Workspace，或通过 SDK 的 `setWorkingDirectory`（Python 中为 `set_working_directory`）或 `ctx.workingDirectory.set` 选择现有的独立目录，再重试。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护工作上下文 — 点击展开</summary>

无。

</details>
