---
title: 外部 MCP 客户端
description: 开启 Foxwarm 的 MCP 端点，允许外部客户端访问指定的工具、节点或会话。
---

Foxwarm 在 `/mcp` 提供一个 Streamable HTTP MCP 端点，和 WebUI 使用**同一个 HTTP 端口**。访问身份和 WebUI 共用，但每个身份要明确声明自己可以使用哪些入口。身份能用哪些 MCP 工具由工具规则决定。只有至少一个已配置的身份声明了 `mcp` 入口时，这个端点才会开启。

本页讲的是**调用 Foxwarm** 的客户端。要让 Foxwarm 连接其他工具服务器，请看[出站 MCP](/zh/docs/tools-skills-mcp/#接入-mcp-工具服务器)。

## 配置身份

在数据目录的 `state/config.yaml` 中加入：

```yaml
access:
  identities:
    editor:
      token: REPLACE_WITH_A_LONG_PRIVATE_TOKEN
      surfaces:
        mcp: {}
```

保存之前先替换令牌。需要更多身份时，再添加一个使用不同令牌的命名条目；一个身份可以同时声明 `webui` 和 `mcp` 入口。不要复用实例的管理员令牌或节点配对令牌。这些凭据从 YAML 读取，不从环境变量读取。

在**管理 › 配置文件**里保存，身份会立即生效。直接修改磁盘上的文件，或者安装关闭了 WebUI、HTTP 服务器还没有运行时，需要重启 Foxwarm。使用默认端口时，端点是 `http://localhost:3001/mcp`。在反向代理后面时，请保留部署前缀，例如 `https://your-host.example/foxwarm/mcp`。在不可信的网络上传输凭据时请使用 HTTPS。

让客户端在每个请求中发送 `Authorization: Bearer <token>`。MCP 认证不使用 WebUI 的 cookie。

## 授予能力

在 `state/tool-authorization.yaml` 中添加规则。如果已有策略，请保留其中的规则和默认动作，不要用示例策略整个替换它。

下面这个完整示例只允许 `editor` 在名为 `worker-one` 的就绪节点上使用 `read` 工具。对没有匹配规则的**内部**调用，默认动作仍是 `allow`；没有匹配规则的**外部**调用一律拒绝。

```yaml
version: 1
defaultAction: allow
rules:
  - id: editor-read-worker
    match:
      externalId: editor
      tool: { source: node, name: read }
      targetNode: worker-one
    action: allow
```

规则以第一条匹配的为准。已有的宽泛 allow 规则也可能匹配外部调用者，所以开启端点前请检查整个策略。没有策略文件时，外部客户端没有任何权限；策略文件无法读取时，一律拒绝。

MCP 入口本身不是单独的权限身份。通过 `foxwarm_call` 发起的调用，会按具体的工具、参数和目标来检查。节点工具按实际的 `targetNode` 检查；会话操作和配对管理没有节点目标。

## 连接并调用工具

下面的示例使用 `@modelcontextprotocol/sdk`。请在客户端应用里填入你自己的基础地址和令牌：

```js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = new URL('http://localhost:3001/');
const token = 'REPLACE_WITH_THE_EDITOR_TOKEN';
const transport = new StreamableHTTPClientTransport(new URL('mcp', base), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
});
const client = new Client({ name: 'example-client', version: '1.0.0' });
await client.connect(transport);
try {
  const found = await client.callTool({
    name: 'foxwarm_discover',
    arguments: { sources: ['node'], nodeId: 'worker-one', query: 'read', limit: 5 },
  });
  if (found.isError) throw new Error('Tool discovery failed');
  const read = found.structuredContent?.tools?.find(tool => tool.name === 'read');
  if (!read) throw new Error('No permitted read tool found');

  const result = await client.callTool({
    name: 'foxwarm_call',
    arguments: { toolId: read.toolId, args: { filePath: 'README.md' } },
  });
  console.log(result);
} finally {
  await client.close();
}
```

基础地址末尾的斜杠要保留，包括带部署前缀的情况。把 `worker-one` 换成你的节点 ID，并选择该节点上的一个文件。查到的 `toolId` 请原样传入；能查到某个工具，并不保证换了参数的调用也会被授权。

## 可用的入口

| MCP 工具 | 用途 |
| --- | --- |
| `foxwarm_discover` | 查找支持的工具，查看它们的输入 |
| `foxwarm_call` | 按 `toolId` 调用具体工具 |
| `foxwarm_node` | 列出节点、查看当前选择，或选择节点 |
| `foxwarm_exec_result` | 读取当前 MCP 上下文中命令的状态和有限长度的输出 |
| `foxwarm_session` | 列出内部会话、读取有限长度的预览，或者把消息加入队列 |
| `ctl` | 以命令形式执行同样的操作，例如 `session view <id>`、`tool call <tool-id> --args @args` 或 `exec result <exec-id>`；`help` 列出所有命令 |

`ctl` 接受 `command` 文本，以及为 `@name` 参数提供值的可选 `values`。每条命令执行的都是上面某个工具的对应操作，权限和结果完全相同。

`foxwarm_discover` 接受 `sources: ['node']`、`['mcp']` 或 `['builtin']`。支持的内置工具是两个节点配对操作；策略用 `skillRunGrants` 授权这个身份运行技能时，还有 `run_skill`、`continue_script` 和 `get_toolscript_run`。

### 其他规则示例

下表每一行是一条单独的规则。把列出的字段和 `externalId` 一起放在 `match` 下，再把规则的 `action` 设为 `allow`。只授予客户端需要的操作。

| 操作 | 具体工具匹配 | 其他匹配字段 |
| --- | --- | --- |
| 列出节点 | `{ source: builtin, name: node }` | `args: { action: list }` |
| 选择节点 | `{ source: builtin, name: node }` | `targetNode: worker-one`、`args: { action: select, nodeId: worker-one }` |
| 查看当前节点 | `{ source: builtin, name: node }` | `targetNode: worker-one`、`args: { action: status }` |
| 运行命令 | `{ source: node, name: exec }` | `targetNode: worker-one` |
| 调用出站 MCP 工具 | `{ source: mcp, server: configured-server, name: allowed_tool }` | 没有节点目标 |
| 列出会话 | `{ source: builtin, name: session }` | `args: { action: list }` |
| 读取会话 | `{ source: builtin, name: view_session }` | `args: { sessionId: existing-session-id }` |
| 向会话发送 | `{ source: builtin, name: send_to_session }` | `args: { sessionId: existing-session-id }` |
| 列出待处理的配对 | `{ source: builtin, name: node_pair_list }` | 没有节点目标 |
| 批准配对 | `{ source: builtin, name: node_pair_approve }` | `args: { nodeId: new-worker }`；没有节点目标 |

列出会话的权限看到的是一份有上限的全局目录，不会按各个会话的读取权限过滤。批准配对相当于信任一个节点，应只留给运维人员。它并不会自动授予调用该节点工具的权限。

## 读取会话

为目标会话授予 `builtin:view_session` 后，调用：

```js
const result = await client.callTool({
  name: 'foxwarm_session',
  arguments: { action: 'read', sessionId: 'existing-session-id' },
});
const page = result.structuredContent;
```

读取默认按时间顺序返回最新的 10 条符合条件的源记录。用 `start` 向后读（可以用负数表示从末尾往前数），或者用不包含边界的 `before` 往前读，两者不要同时使用。预览里带有可直接调用的 `foxwarm_session` 上一页、下一页描述，保留你的选项和 `historyVersion`。继续读取已有范围时，请传入这个版本。如果历史结构发生变化，结果会是 MCP `isError: true`，结构化的 `error: 'stale_history_boundary'`，其中保留分页和版本信息，并附上重新读取的说明；追加新消息不会让已有的边界失效。

结果包含 `sessionId`、`start`、不包含在内的 `end`、`count`、`total`、`historyVersion`、`executionState` 和有长度上限的文本 `preview`。`count` 是在文本筛选和预览截断之前选中的源记录数。会话工作时，`executionState` 还包含 `generating`、`tool` 或 `retry`；最新一页的 `preview` 末尾是还没写完的消息。读取接受非负的安全整数作为数量，没有单独的 50 条上限；`count: 0` 只返回执行状态和分页信息。列出会话的结果仍限制在 1 到 50 条。

可选的 `parts` 在计数之前选择 `text`、`tools` 和/或 `images`。字面量的 `contentFilter` 和不区分大小写的 `includeRegex`/`excludeRegex` 只作用于选中的这一页，所以没有匹配结果并不说明更早的历史里也没有。`toolDetail` 默认是 `names`，还可以用 `snippets` 和 `full`。`previewLength` 省略或为 0 时使用 6,000 个字符；其他数值取整后限制在 1,000 到 20,000 之间。只用于读取的选项用在 list 或 send 上会被拒绝。

这个端点不提供归档原文、内部的 `recall`、原始历史、提示词快照或排队中的输入。要看更多当前内容，可以缩小范围，或者增大预览长度、提高工具详细程度。

## 向会话发送工作

为目标会话授予发送规则后，调用：

```js
await client.callTool({
  name: 'foxwarm_session',
  arguments: {
    action: 'send',
    sessionId: 'existing-session-id',
    message: 'Please check the build.',
  },
});
```

成功的结果只说明消息已进入队列，并不说明会话已经读到或回复了它。会话按它自己的 Agent 和已有权限运行。你可以另外授予读取权限，用 `action: 'read'` 调用 `foxwarm_session` 查看历史，或者通过支持的接收连接请求显式回复。

### Foxwarm 实例之间的显式回复

在发起调用的实例上，加载内置的 [mcp-management 技能](https://github.com/550W-HOST/foxwarm/blob/main/skills/mcp-management/SKILL.md)，把接收方配置为 `streamable-http` 服务器，并在当前会话里启动 `mcp_notifications`，然后带上 `reply: true` 发送：

```js
await client.callTool({
  name: 'foxwarm_session',
  arguments: {
    action: 'send',
    sessionId: 'existing-session-id',
    message: 'Please check the build and send an explicit text reply.',
    reply: true,
  },
});
```

这里的 `client` 指的是那个持续存在的接收连接，而不是前面示例里用完就关闭的客户端。双方都必须协商支持 Foxwarm 的通知功能；对于发起调用的 Foxwarm 会话，托管的 `mcp_notifications` 工具会处理这件事。发送结果和接收方会话的服务器元数据里都会带一个临时的 `channelTargetId`。有权限回复的会话使用 `send_to_channel` 把文字发送到这个目标。普通的助手输出、MCP 日志和进度都不会转发。目标不需要发起方实例的反向地址或凭据。

回复会进入发起方会话的普通队列。只在连接在线时接收，不会离线重放；停止或替换上下文后，旧的目标随即失效。普通的渠道授权仍然适用，包括隔离会话必须是自己的接入这一要求；临时端点没有接入。完整的设置、状态查看和停止流程，见该技能的[显式回复参考](https://github.com/550W-HOST/foxwarm/blob/main/skills/mcp-management/references/instance-replies.md)（英文）。身份和安全的规则更新，请加载 [access-control](https://github.com/550W-HOST/foxwarm/blob/main/skills/access-control/SKILL.md) 技能。

## 后台命令

`exec` 调用会返回实际的 `execId`。在同一个 MCP 上下文存活期间，把这个 ID 传给 `foxwarm_exec_result` 可以查看输出；不传 ID 则列出保留的命令。读取结果时会针对原来的命令和节点重新检查权限。

每个上下文最多保留 20 条命令记录。启动新命令可能会挤掉最早一条已完成的记录；20 条都未结束时，无法再启动新命令。上下文闲置 15 分钟后过期。删除上下文或重启 Foxwarm 也会失去对结果的归属。

HTTP 连接断开并不表示命令被取消。上下文被删除时，已经启动的命令不会被终止。如果某个修改操作的结果不确定，不要自动重试。

## 不带 WebUI 运行

对于无界面的安装，在同一份应用配置中加入：

```yaml
bot:
  enableWebUI: false
  enableTrigger: false
```

只要有身份声明了 `mcp` 或 [`webhook`](/zh/docs/webhooks/) 入口，即使关闭了 WebUI，Foxwarm 仍会启动 HTTP 服务器和节点连接。`enableTrigger` 只决定在没有 WebUI、也没有这类身份时是否仍启动 HTTP 服务器；设为 `false` 就完全不启动 HTTP 服务器。MCP 和正常的 WebUI 安装共用时，两项都可以保持开启。只声明了 `webui` 的身份不能通过 `/mcp` 认证。

要配对 CLI 节点，管理员把实例私有的 `state/node_token` 文件中现有的令牌提供给该节点。之后，有权限的 MCP 运维方可以查找并调用 `node_pair_list` 和 `node_pair_approve`。MCP 端点从不返回这个引导令牌。客户端的设置见[节点](/zh/docs/nodes/)。

## 支持的执行环境

- **官方 CLI 节点**：必须协商协议 v3，并声明支持外部归属。通过 MCP 使用前，请先更新旧版客户端。
- **已配置的出站 MCP 服务器**：只提供外部身份的规则所允许的工具。

支持的节点工具有 `read`、`write`、`edit` 和 `exec`；要提交补丁，用 `edit` 的 `apply_patch` 参数。这个端点目前不提供在 `master` 或可执行 Provider 上执行、浏览器标签页、跨节点复制、节点生命周期变更，也不提供一般的内部会话或 Agent 工具。模型托管的搜索不属于节点能力。

工具规则不提供操作系统层面的隔离。授予 `exec` 就允许在选中的环境里运行命令，请相应地检查那里的文件、挂载、凭据和网络访问。
