---
title: Agent、会话和记忆
description: 给 Agent 长期有效的指令和知识，组织它的对话，了解上下文存放在哪里。
---

**Agent** 保存需要长期保留的东西：指令、项目知识、技能、规则和默认节点。它的**会话**是一段段具体的对话和任务。大多数人从内置的 `main` Agent 开始，等某个角色或项目需要单独的记忆或权限时，再添加新的 Agent。

## Agent 记忆

每个 Agent 都有一个记忆目录：

```text
agents/<agent>/memory/
```

直接放在这个目录下的 Markdown 文件都会加入该 Agent 所有会话的提示词。适合放跨对话都要遵守的内容：偏好、约定、项目事实、已经确认的决定。常见的文件名有 `MEMORY.md`、`SOUL.md`（性格和工作方式）和 `USER.md`（关于你），其他 `.md` 文件名也可以。只有 `00_SYSTEM.md` 和 `ONBOOT.md` 是保留名，不会加入提示词。

要在 WebUI 里查看这些文件，切换到完整模式，打开**管理 › Agent**，选中 Agent，再选**提示词**。这里按顺序列出该 Agent 的会话收到的全部内容：Foxwarm 框架提示词、你的实例附加内容（`agents/00_SYSTEM.local.md`）、从其他 Agent 继承的记忆，以及 Agent 自己的记忆文件。点记忆文件可以直接查看。编辑文件或打开文件夹要用 Code，服务器安装需要先[下载这个可选组件](/zh/docs/installing/#可选组件)。

你可以自己编辑这些文件，也可以让 Agent 来改，它有专门的记忆工具。想知道它对某件事记住了什么，或者要修改、删除某一条，也可以直接问它。日常的进展留在对话里就好，不必写进记忆。长对话会被[压缩，但仍然可以回溯](/zh/docs/history-search/)，所以记忆不需要当成日志来用。

用 frontmatter 可以让一个文件只对部分会话生效：

```markdown
---
include-session: ['main/*']
exclude-session: main/experiments
---
只对 main 的会话生效，experiments 这个会话除外。
```

模式匹配完整的会话 ID；两者冲突时以 `exclude-session` 为准。

`agents/00_SYSTEM.local.md` 会加在每个 Agent 的提示词里，位于 Foxwarm 自带的框架提示词之后。适用于实例里所有 Agent 的指令请写在这里，不要写进某一个 Agent 的记忆。

### 在 Agent 之间共享记忆

一个 Agent 可以**继承**另一个 Agent 的记忆。例如让 `reviewer` 继承 `main`，两者就共享同样的项目知识：

```text
/agent inherit reviewer main
```

继承只是合并记忆，不授予任何权限，也和哪个会话向哪个会话汇报无关。

### 修改何时生效

新会话，以及已有会话在下一次正常刷新时，会读到修改后的记忆。如果要让已有会话立刻用上修改，例如你在另一个会话里改了记忆：

```text
/session refresh-snapshot [session-id]
```

## 会话

**会话**是 Agent 的一段对话，有自己的历史、消息队列、模型选择和当前[节点](/zh/docs/nodes/)。一个 Agent 可以有一个主会话，再为代码审查、实验或定期任务分别开会话，它们共享这个 Agent 的记忆。

常用命令：

| 命令 | 作用 |
| --- | --- |
| `/session list` | 列出会话 |
| `/session new` | 在当前 Agent 中新建会话 |
| `/session fork [suffix]` | 以当前可见的上下文新建一个会话。新会话的 ID 是当前 ID 加上 `_<suffix>`；从主会话分叉时，直接用后缀作为会话名，例如从 `review/main` 得到 `review/<suffix>`。省略后缀时使用 `fork`，重名会自动编号。后缀只能用 ASCII 字母、数字、`_` 和 `-`。要给分叉起显示名称，打开它后用 `/session rename` |
| `/session rename <name>` | 修改显示名称 |
| `/session move --new-session-id <new-id>` | 修改会话 ID；加上 `--new-agent-name <agent>` 可以移到另一个 Agent |
| `/session set-parent <parent-id>` / `/session clear-parent` | 调整会话在树中的位置 |
| `/session archive` / `/session unarchive` | 隐藏或恢复已完成的会话，数据会保留；也可以在 WebUI 里[批量处理](#选-agent-还是会话) |
| `/session delete <id>` | 删除会话 |
| `/model [name\|default]` | 查看或切换会话的模型 |
| `/node list` / `/node select <node-id>` | 查看节点，或切换会话的当前节点 |

会话 ID 只能使用 ASCII 字母、数字、`_` 和 `-`，显示名称可以随意。

在 WebUI 里，`/session new`、`/session create` 和 `/session fork --attach` 会在新标签页中打开新会话。在简洁模式下，只有新会话能作为话题时才会切换过去。

要让会话从某个目录开始，点侧栏**新建会话**（**+**）旁的箭头，在**更多选项**里填写**工作目录**。如果 Agent 设置了默认目录，这里会预先填好；没有设置时留空，会话就从节点的默认目录开始。之后要修改，点会话标题栏里的工作目录。把会话切换到另一个节点时，工作目录会改成新节点的默认目录。

## 选 Agent 还是会话

- **新会话**：同样的项目知识和规则，单独的一段对话。
- **分叉**：新开一段对话，从当前会话能看到的内容开始。
- **新 Agent**：单独的记忆、工作区、规则、默认节点或角色。
- **归档**：已完成、想从列表里拿掉但不想删除的工作。

在 WebUI 里，归档的会话在**管理 › 会话**的**已归档**里，可以在那里逐个**取消归档**。要一次处理多个，点**选择**（手机上长按一个会话），勾选会话，再归档或取消归档。

## 由 Agent 创建 Agent

Agent 可以创建另一个 Agent，比如一个只在某台构建服务器上工作的帮手。Foxwarm 会记录创建者。新 Agent 的[规则](/zh/docs/access-control/#每个-agent-的规则)叠加在创建者的规则之上，创建者的规则又叠加在它自己的创建者之上，所以任何 Agent 的调用都要通过上层每个 Agent 的规则。创建者可以修改它的规则，它也可以收紧自己的规则；能修改实例规则的 Agent 则可以修改任何 Agent 的规则，默认所有 Agent 都能。要创建受限的帮手，先看[防止受限 Agent 解除限制](/zh/docs/access-control/#防止受限-agent-解除限制)。

Agent 还可以有一个**默认节点**，它的新会话从这里开始。这只决定位置，至于 Agent 能不能使用这个节点，由它的规则决定。

被创建的 Agent 只能继承它自己创建者的记忆。下面还有被创建的 Agent 时，必须先删除下级，才能删除这个 Agent。

你可以直接用自然语言让 Agent 来设置：

```text
创建一个叫 ci-runner 的 Agent，只能在 build-box 上运行命令，完成后向这个会话汇报。
```

Agent 会用 `create_agent` 工具，配上合适的规则和默认节点。不同 Agent 的会话如何协作见[委派与协作](/zh/docs/delegation/)，规则格式见[访问控制](/zh/docs/access-control/)。

## 导出 Agent

要保留某个 Agent 及其会话和文件的副本，或者把它搬到新的安装里，可以在**管理 › Agent 迁移**中导出。见[导出与转换 Agent](/zh/docs/agent-transfers/)。

## 上下文存放在哪里

| 上下文 | 用途 | 位置 |
| --- | --- | --- |
| Agent 记忆 | 长期有效的指令和知识 | `agents/<agent>/memory/` |
| 会话历史 | 当前对话和工具结果 | 会话时间线 |
| 归档与回溯 | 压缩摘要背后的早期消息 | 回溯工具和可展开的上下文块 |
| 语义检索 | 按主题查找早期上下文 | 可选的[历史检索](/zh/docs/history-search/) |
