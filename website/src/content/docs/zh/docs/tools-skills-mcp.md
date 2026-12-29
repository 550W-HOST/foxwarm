---
title: 工具、技能和 MCP
description: 使用内置工具，加载可复用的技能，接入外部 MCP 工具服务器。
---

工具负责执行操作，例如读文件、运行命令或检索历史。技能为某类任务提供操作说明。MCP 服务器则从其他程序或服务添加工具。

## 使用工具

直接告诉 Agent 你想完成什么。它会查找可用的工具，并带上需要的参数调用它们。能用哪些工具，取决于 Agent、选中的节点、已配置的服务器和授权规则。Agent 在一次回复里发起多个互不依赖的调用时，它们会同时运行，例如几条命令；命令会等前面的文件修改完成后再运行。

处理文件或运行命令之前，先确认当前节点。把含有私人数据的工作区或服务交给 Agent 之前，先检查访问权限。工具授权控制的是能否调用，所选的环境决定了命令或外部服务实际能访问到什么。

## 加载技能

技能是写在 `SKILL.md` 里的一套工作流程，可以附带脚本和参考文件。Foxwarm 会把可见技能的目录放进每个会话的提示词，加载某个技能时再读取它的完整说明。

可以这样查看技能：

```text
/skill list
/skill load <skill>
```

也可以直接让 Agent 加载相关的技能。在 WebUI（完整模式）中，**管理 › Agent** › 某个 Agent › **技能**列出这个 Agent 能用的所有技能。

内置的 `about-foxwarm` 技能介绍整个系统；`mcp-management` 讲出站和入站连接以及实例之间的显式回复；`access-control` 讲入口身份、限定范围的 WebUI 访问和具体的工具策略；`agent-management` 讲 Agent 的生命周期、记忆、继承、规则和默认节点；`node-setup` 讲节点配对。加载技能不会授予工具权限，也不会改变操作系统权限。

### 发布网站

让 Agent 发布它做好的网站，内置的 `website-deploy` 技能会把网站发布到你自己的 Cloudflare 账号，并返回网址。网站所在的节点需要 Node.js 22.19 或更新版本。首次发布前 Agent 会先征求你的同意。如果实例支持连接 Cloudflare 账号，按对话里的卡片连接即可。否则 Agent 会使用已保存的 Cloudflare API 令牌，还没有时通过[密钥](/zh/docs/secrets/)提问向你索取，令牌不会出现在对话里。发布后的网站是公开的。

## 技能从哪里来

Agent 按下面的顺序查找技能：

1. **自己的技能**，在 `agents/<agent>/skills/` 里。
2. **继承的技能**，来自它[继承记忆](/zh/docs/agents-sessions-memory/#在-agent-之间共享记忆)的 Agent，越近的越优先。
3. **共享技能**，实例里所有 Agent 都能用。
4. **内置技能**，随 Foxwarm 提供。

几处都有同名技能时，以排在前面的为准。所以 Agent 自己的技能会替代同名的共享技能，共享技能也可以替代同名的内置技能。Agent 能否加载或运行某个技能，仍由它的[规则](/zh/docs/access-control/)决定。

### 共享技能

共享技能放在 Agent 目录下的 `@skills` 文件夹里，和 `00_SYSTEM.local.md` 位于同一层（默认是 `foxwarm-data/agents/@skills/`），每个技能一个子文件夹，里面是它的 `SKILL.md`。`@skills` 不能用作 Agent 名称。导出单个 Agent 时不包括共享技能；备份整个数据目录时会包括。

在**管理 › Agent** 中，每个 Agent 的**技能**标签页按上面的分组列出它的技能，自己的技能排在最前，被其他技能覆盖的会标出来。**新建技能**可以把技能建在这个 Agent 里或建在**共享**下；**打开**在 Code 中打开技能。

Agent 可以提议修改共享技能，但不能直接修改：

```text
ctl skill propose <skill> <path> (--content @text | --edits @edits) --reason @reason
```

`--content` 新建一个文件，`--edits` 修改已有文件。用这种方式修改已有的共享技能时，会话必须有加载这个技能的权限。提案会显示在侧栏顶部的**提案**里，等管理员接受或驳回；在此之前什么都不会改变。

## 接入 MCP 工具服务器

Foxwarm 支持 stdio、Streamable HTTP 和 SSE 服务器。在完整模式中打开**管理 › MCP**，点**添加服务器**，填写服务器名称、传输方式、地址和认证信息。简洁模式的设置里没有 MCP 页，请先点那里的**更多设置（完整模式）**，或者在 **Foxwarm** 菜单里选**切换到完整模式**。也可以让 Agent 加载 `mcp-management` 技能，用 Foxwarm 的 MCP 管理工具来配置。例如：

> 添加一个名为 project-tools 的 MCP 服务器，使用 Streamable HTTP，地址是我服务器的 MCP URL。然后列出它提供的工具。

对 stdio 服务器，提供它的可执行文件和参数。对 HTTP 服务器，提供地址，并通过你的私有配置提供所需的认证设置。不要把凭据保存在公开的技能文件或提交到仓库的示例里。

配置好的服务器保存在数据目录的 `state/mcp.json` 中。请在 Foxwarm 运行时用管理工具或上面的页面修改它们，这样实时连接和保存的配置才能保持一致。

接入后，先查看服务器提供的工具，再做一次小的、有权限的调用。如果查找工具失败，先检查服务器进程或端点、凭据和传输类型，再考虑修改工具规则。服务器自身的权限可能让它访问到 Foxwarm 之外的文件或账号。

要让 Foxwarm 本身作为 MCP 服务器被调用，请看[外部 MCP 客户端](/zh/docs/mcp-inbound/)。

## 用 ToolScript 组合调用

ToolScript 让 Agent 在一个脚本里协调多次工具调用，并处理它们返回的结构化结果。适合需要反复读取、转换数据，或者一连串相互依赖的操作。

Agent 在后台运行的脚本还可以创建子会话并收集它们的回复：先调用 `listen()`，再创建子会话，然后用 `receive()` 逐条取得消息和任务通知。定时器和 Webhook 运行的脚本不能这样做。

脚本的运行记录在结束 30 天后自动删除，会话历史不受影响。需要长期保留的输出，让脚本写入文件。

调用约定见 `toolscript-automation` 技能，也可以看仓库里的 [ToolScript 示例](https://github.com/550W-HOST/foxwarm/tree/main/skills/toolscript-automation/examples)（英文）。
