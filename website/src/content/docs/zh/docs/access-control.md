---
title: 访问控制
description: 决定谁能访问你的 Agent、每个 Agent 能在哪个节点上使用哪些工具，以及如何让凭据远离 Agent。
---

新安装的实例默认信任它的 Agent：它们可以在你添加的每个节点上使用所有工具。对个人实例来说这很方便。如果 Agent 要为其他人工作、会读取不可信的内容，或者只应该接触某几台机器，Foxwarm 可以在几个相互独立的地方收紧权限。

| 问题 | 由什么控制 |
| --- | --- |
| 谁能登录或调用进来？ | WebUI 令牌、[身份](#限定范围的-webui-访问)、[Webhook](/zh/docs/webhooks/) 和渠道的[允许列表](/zh/docs/channels/#谁能和-agent-对话) |
| 这个 Agent 能在哪个节点上、用什么参数调用哪些工具？ | [实例规则](#实例规则)和[每个 Agent 的规则](#每个-agent-的规则) |
| 一条被允许的命令实际能访问到什么？ | 节点的操作系统用户、文件和网络 |

工具规则不是沙箱。被允许的 shell 命令能做节点用户能做的一切事情。请按工作内容选择节点、系统用户和网络权限。哪些限制靠得住、命令能绕过什么，见[哪些真正拦得住](/zh/docs/what-is-enforced/)。

## 实例规则

实例规则写在 `state/tool-authorization.yaml` 里：

```yaml
version: 1
defaultAction: allow
rules:
  - agent: support
    tool: { source: node, name: [read, exec] }
    node: support-box
    action: allow
  - agent: support
    action: deny
```

- 规则按顺序检查，**第一条匹配的规则生效**。前面的 allow 不会被后面的 deny 推翻。
- 一条规则里的所有条件都要满足。`agent` 和 `session` 选择**发起调用**的 Agent 或会话；`tool` 选择具体的工具（`source: builtin`、`node` 或 `mcp`）；`node` 选择工具在哪里运行；`args` 和 `path` 匹配参数和文件路径。
- `path` 里的绝对目录在规则匹配的每个节点上都生效，指的是那个节点自己的目录。只想管 `master` 时，加上 `node: { exact: master }`。在节点之间复制文件时，来源和目标都会检查。无法确定文件的实际位置时，例如节点客户端版本太旧，目录条件会匹配拒绝和询问规则，不会匹配允许规则。
- 没有匹配任何规则的调用使用 `defaultAction`。来自外部 MCP 客户端、没有匹配任何规则的调用一律拒绝。

在 WebUI 里，到**管理 › 工具授权**编辑这些规则。还没有策略时，可以点**选择管理 Agent…**，生成一份只允许所选 Agent 用工具修改配置、模型和工具授权的草稿；检查后点**保存策略**才会生效。这份策略只限制配置工具，能在 `master` 上运行命令或写文件的其他 Agent 仍可能直接改写配置文件，需要另外为它们加规则。

如果想自己写，编辑器里有三条加了注释的示例：节点只读、执行任何命令前审批、写入 `master` 上某个目录前审批。要启用某条示例，去掉 `rules:` 和这条示例各行开头的 `#`。已经有规则时，点**插入示例**可以把其中一条加进来，Agent 的**规则**页也有这个按钮；保存前它只是草稿。在**管理 › 节点**里节点那一行的菜单（**…**）中选**权限…**，会为这个节点打开编辑器。文件有错误时，报错会指出所在的行、列和字段。

要限制某个 Agent，先列出它可以做的事，最后为这个 Agent 加一条 deny，如上例所示。完整的匹配写法和安全的更新步骤，可以让 Agent 加载 `access-control` 技能查看。

## 工具运行前先询问

规则除了允许或拒绝，还可以要求先询问：

```yaml
version: 1
defaultAction: allow
rules:
  - id: confirm-production
    agent: ops
    tool: { source: node, name: exec }
    node: production
    action: ask
    reason: Commands on production
    approval:
      timeoutSeconds: 1800
      approvers: [alex]
```

匹配的调用会等待，直到有人批准或驳回。审批请求显示在 WebUI 的输入框上方，包括工具、参数、目标和规则给出的原因。要改文件时，会显示新内容或改动对比。无论批准还是驳回，都可以给 Agent 留一句说明。调用只在批准后运行；被驳回或超时的请求会给 Agent 返回错误，点停止会取消正在等待的调用。

- 作为管理员，你始终可以做决定。[受限身份](#限定范围的-webui-访问)只有在能看到这个会话、并且每条要求询问的规则都在 `approvers` 里列出了它时，才能做决定。能打开这个会话的人都能看到审批请求和参数，`approvers` 只限制谁可以做决定。
- 没有设置 `timeoutSeconds` 时，调用会一直等到有人决定或这一轮被停止。定时脚本和 Webhook 处理脚本在规则没有设置期限时，等待一小时后放弃。
- Foxwarm 重启时仍在等待的请求会被丢弃，这次调用之后也不会再运行。
- **批准一次**只允许当前调用。下次遇到同样的请求，Foxwarm 还会再问。
- 每一层的规则仍然都要满足：任何一层拒绝都以拒绝为准，只有没有任何一层拒绝时调用才会进入等待。`defaultAction: ask` 和 Agent 的规则列表同样可以要求询问。
- 外部 MCP 客户端无法等待，所以对它们来说，要求询问的规则等同于拒绝。
- 其他渠道会收到一条有调用在等待审批的通知，决定要在 WebUI 里做。QQ 机器人例外：通知下方有 **Approve** 和 **Reject** 按钮时，这个渠道允许的用户可以直接在聊天里决定。他们的决定等同于管理员，不受 `approvers` 限制，所以 `allowedUsers` 里只放你信任的人；设置了 `allowAllUsers: true` 时，任何能联系到机器人的人都能决定。

### 让同类调用免于重复审批

例如，你要让 Agent 反复运行 `npm run build`。在 WebUI 的审批卡片上选**以后直接允许…**，确认命令和节点，保留默认的**本会话**和 **1 小时**，再选**批准，以后直接允许**。这一小时内，同一会话在该节点上执行完全相同的命令，就能通过这条审批。命令可以在不同目录运行；如果 Agent 能修改构建脚本，也就能改变命令实际做的事。

只有 WebUI 管理员能添加规则。你可以把范围扩大到这个 Agent；全局策略触发的审批还可以选所有 Agent。有效期也可以选今天结束或一直有效。定时器、渠道消息或其他会话唤起原会话时，规则照样生效。子会话和分叉会话各有自己的身份，不继承本会话的规则。

写文件时，可以允许同一个工具写指定文件、目录及其子目录或任意文件。使用 `edit` 的 `apply_patch` 写法时，只能选择“任意文件”。同一条 `edit` 任意文件规则也适用于普通编辑。补丁还可以新建和删除文件。节点无法核实路径时，也只提供任意文件。用 Cloudflare 连接发布时，可以允许同一条命令，或允许声明同一项目名的任意命令。项目名只用来匹配规则，命令仍能修改或删除获授权账号里的其他 Worker。连接暂停、断开或重新授权后，需要重新审批。

新规则从下一次调用开始生效。已经在等待审批的请求仍需逐条处理。拒绝规则和其他审批要求仍然生效。一次调用同时触发多条审批要求时，只能批准一次。要查看规则的来源、到期时间或撤销规则，打开**管理 › 工具授权 › 审批规则**。撤销后，下次审批时可以重新选择有效期。

### 每条命令都先确认

新安装的实例运行命令时不会先问你。如果希望每条命令运行前都先经你批准，把下面这条规则加进 `state/tool-authorization.yaml`，或者让 Agent 替你添加：

```yaml
version: 1
defaultAction: allow
rules:
  - id: confirm-commands
    tool: { source: node, name: exec }
    action: ask
    reason: Confirm commands before they run
```

编辑文件和其他工具仍会直接运行，需要时可以用同样的方式为它们加规则。

## 每个 Agent 的规则

每个 Agent 还可以有自己的规则列表。格式相同，只是没有选择调用者的字段（`agent`、`session`、`externalId`）：这些规则总是作用于该 Agent 发起的调用。

每次工具调用，Foxwarm 先检查实例规则，再从最上层的 Agent 一直到发起调用的 Agent，依次检查链上每个 Agent 的规则列表。**每一层都必须允许这次调用。** 在单个 Agent 的列表里，没有匹配任何规则的调用会通过这一层，所以当你的意思是“只允许这些”时，请以 `{ action: deny }` 结尾：

```yaml
# ci-runner Agent 的规则
- node: build-box
  action: allow
- tool: { source: builtin, name: [send_to_session, wait] }
  action: allow
- action: deny
```

Agent 的规则在创建时设定（`create_agent` 的 `rules` 和可选的 `defaultNode`），之后可以用 `set_agent_rules` 提交完整的规则列表来替换。能调用这个工具的 Agent 可以这样修改规则：

- **能修改实例规则的 Agent**，可以替换任何 Agent 的规则，包括它自己和它的创建者。**默认情况下，所有内部 Agent 都有这项权限。**
- **创建者**可以替换自己直接或间接创建的 Agent 的规则。见[由 Agent 创建 Agent](/zh/docs/agents-sessions-memory/#由-agent-创建-agent)。
- **其他 Agent** 只能收紧自己：规则为空时可以设置初始规则；已有规则时，只能在开头添加 `deny`，原有规则和顺序不变。

作为管理员，你可以修改任何 Agent 的规则。

### 防止受限 Agent 解除限制

如果一个 Agent 只有几条 `deny`，末尾没有 `- action: deny`，它默认仍能修改实例规则，也就能清空自己和创建者的规则。要让限制保持有效，选一种做法：

- **把它的规则写成允许列表**：列出它需要的操作，以 `- action: deny` 结尾，并确认前面的规则没有放行 `set_agent_rules` 和 `set_config`。
- **在实例规则里禁止它修改规则**，放在其他 allow 之前。实例规则里的 `agent` 不包括它创建的 Agent，所以下级也要列出：

```yaml
- agent: [guest-bot, guest-helper]
  tool: { source: builtin, name: set_agent_rules }
  action: deny
- agent: [guest-bot, guest-helper]
  tool: { source: builtin, name: set_config }
  args: { target: tool-rules }
  action: deny
```

## 节点树

节点可以有父节点。在规则里授权一个节点，也就覆盖了它下面的节点，所以一条规则就能让某个 Agent 使用“build-box 以及在它下面创建的一切”。

| 选择器 | 匹配 |
| --- | --- |
| `node: build-box` | `build-box` 及其下级节点 |
| `node: { exact: build-box }` | 只匹配 `build-box` |
| `node: { current: true }` | 会话当前选中的节点 |
| `node: { provider: development }` | 某个节点 Provider 创建的节点 |

父节点在节点创建时设定：用某个父节点创建的配对凭据，或者 Provider 配置里的 `parentNode`。在某个父节点下创建节点需要有这个父节点的权限，所以只能使用 `build-box` 的 Agent 可以在它下面添加节点，但不能在别处添加。有子节点的节点，要先删除子节点，或者连同子节点一起删除。

给已有节点加上父节点，可能会改变之前规则的匹配结果，因为针对父节点的规则现在也覆盖了它。引入父节点时请检查规则顺序；只想授权单个节点时，用 `{ exact: ... }`。

## 让凭据远离 Agent

模型请求和 MCP 调用由 Foxwarm 服务器代表 Agent 发出，Agent 本身从来不需要看到密钥。你可以这样配置一个 Agent：它照常使用模型和 MCP 工具，却没有任何工具能读取存放这些密钥的文件：

```yaml
# helper Agent 的规则
- node: build-box                                  # 只在 build-box 上操作文件和运行命令
  action: allow
- tool: { source: mcp, server: project-tools }      # 使用这个 MCP 服务器的工具
  action: allow
- tool: { source: builtin, name: [send_to_session, wait] }
  action: allow
- action: deny                                     # 不能在 master 上做任何事，也没有配置类工具
```

有了这些规则，helper 无法在 `master` 上读取或运行任何东西，也就碰不到 `state/models.yaml`、`state/mcp.json` 或其他服务器文件；提示词注入也没法让它输出它读不到的内容。`build-box` 上没有 Foxwarm 的密钥。不过你自己放在那个节点上的东西，比如环境变量或文件，在那里仍然可以读到。

## 限定范围的 WebUI 访问

你的登录令牌是完整的管理员凭据。要让别人在浏览器里只和指定的会话聊天，在 `state/config.yaml` 里为对方添加一个身份：

```yaml
access:
  identities:
    alex:
      token: REPLACE_WITH_A_LONG_PRIVATE_TOKEN
      surfaces:
        webui:
          sessions:
            - support/main     # 一个会话
            - docs/*           # docs Agent 的所有会话
```

Alex 用这个令牌登录后，只能看到这些会话的对话、历史和工具结果，没有管理中心、Code、终端和斜杠命令。在**管理 › 配置文件**里保存这项修改，不需要重启就会生效。

这些会话仍按各自 Agent 的规则运行。不想让 Alex 看到的内容，就不要让这个会话的工具返回它。

### 成员

要让对方在整个 Agent 里工作，而不只是聊天，把身份设为成员：

```yaml
access:
  identities:
    sam:
      token: ANOTHER_LONG_PRIVATE_TOKEN
      surfaces:
        webui:
          role: member
          agents: [sam-assistant, frontend]   # 可在这些 Agent 的所有会话里工作
          sessions: [backend/api-review]      # 可选：只能对话
```

Sam 会看到普通的工作台，但只包含这些 Agent：可以新建、重命名、停止、继续和 Fork 其中的会话，搜索它们，处理它们的任务。`sessions` 里列出的会话和访客一样，只能对话。Agent 设置、规则、节点和实例配置仍然只有你能改。

在可以工作的会话里，Sam 还能在这个会话当前所在的节点上打开 Code 和终端。前提是会话的规则允许它在那里运行任意命令：只要有规则拒绝某些命令或要求审批，入口就不会出现。同一节点上的终端共用它的系统账号。

成员能做的事，以共享给他的 Agent 为上限。共享一个能在 `master` 上运行任意命令的 Agent，就等于给了对方管理员权限。要给某人配个人助手，先为他创建一个 Agent（比如继承某个模板 Agent），再把它写进 `agents`。

## 外部 MCP 客户端

其他程序和其他 Foxwarm 实例可以通过入站 MCP 端点，用自己的身份（`surfaces.mcp: {}`）调用进来。只有实例规则允许的工具它们才能用，没有匹配任何规则的调用一律拒绝。

**没有写明调用者的 `allow` 规则，对外部客户端也有效。** 例如，一条只写了 `tool` 和 `node`、允许在 `build-box` 上读文件的规则，本来是给你自己的 Agent 用的，但外部客户端接入后也能用它读 `build-box` 上的文件。

启用外部访问之前，逐条检查实例规则里的 `allow`：

- 只给内部 Agent 用的，加上 `agent`，写明是哪些 Agent。
- 给外部客户端用的，用 `externalId` 写明是哪个身份。

也可以把某个身份的规则放在最前面，并用一条 deny 收尾，这样后面的规则都不会对它生效：

```yaml
rules:
  - externalId: editor
    tool: { source: node, name: read }
    node: worker-one
    action: allow
  - externalId: editor      # editor 只能做上面这一件事
    action: deny
  # 其他规则写在后面
```

身份的配置和更多规则示例见[外部 MCP 客户端](/zh/docs/mcp-inbound/)。

## Webhook

GitHub、Cloudflare 和监控工具可以通过 Webhook 身份（`surfaces.webhook`）通知某一个会话。投递的内容只是给那个会话的数据，不会让发送方获得任何工具权限。见 [Webhook](/zh/docs/webhooks/)。

## 编辑器

支持 ACP 的编辑器通过编辑器身份（`surfaces.acp`）接入，可以在身份列出的 Agent 下创建会话。连接期间，编辑器所在的电脑是一个节点，只有这些会话及其下级会话能使用，并且照常受 Agent 工具规则的约束。见[在编辑器中使用 Foxwarm](/zh/docs/acp/#权限)。
