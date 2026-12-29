---
title: 在编辑器中使用 Foxwarm（ACP）
description: 把支持 ACP 的编辑器接入自建的 Foxwarm，让 Agent 直接处理编辑器里打开的项目，之后在 WebUI 里接着用同一个会话。
---

Foxwarm 可以作为 [Agent Client Protocol](https://agentclientprotocol.com/)（ACP）Agent 使用。把支持 ACP 的编辑器接进来以后，你在编辑器里对话的就是自己实例上的某个 Agent，它的模型、记忆、技能、子会话和远程节点都照常可用。编辑器连着的时候，它所在的电脑会成为这个项目的临时节点，Agent 可以直接在项目目录里读写文件、运行命令。这段对话本身是一个普通的 Foxwarm 会话，关掉编辑器以后，可以在 WebUI 或手机上接着聊。

JetBrains IDE、Neovim、Emacs 和 Zed 都能使用 ACP Agent，其中一些要先装插件。其他编辑器和需要安装的插件，见[官方客户端列表](https://agentclientprotocol.com/get-started/clients)。

:::note
目前只在 Zed 上完整验证过。其他 ACP 客户端用同样的命令接入，但行为可能不同。
:::

```text
编辑器（ACP 客户端）
 │ ACP（stdio）
Foxwarm.CliNode acp：编辑器所在电脑上的临时节点
 │ WebSocket
Foxwarm 服务器：Agent、会话、模型和记忆
```

编辑器把 `Foxwarm.CliNode acp` 当作外部 Agent 启动。这个程序用专门的编辑器身份连接你的服务器，并在运行期间把项目提供给对应的会话。

## 准备

- 一个自建的 Foxwarm 服务器。[Foxwarm Cloud](/zh/docs/cloud/) 暂时还不支持编辑器接入。
- 编辑器所在电脑能访问到的服务器地址。请使用 HTTPS；只有服务器就在同一台电脑上（`localhost`）时才能用 HTTP。
- 编辑器所在电脑上的原生 CLI 客户端：从[发布页面](https://github.com/550W-HOST/foxwarm/releases/latest)下载对应平台的 `native-cli-node-*` 包，支持 Linux x64、Apple Silicon 的 macOS 和 Windows x64，不需要安装任何运行时。Node.js 版客户端没有 `acp` 命令。如果这台电脑上已经在运行同一版本的原生 CLI 节点，直接用它的程序即可。
- 支持 ACP、并且可以添加自定义 Agent 的编辑器或编辑器插件。

## 1. 配对编辑器

每台用来接入的电脑各自配对，这样撤销其中一台不会影响别的。

1. 在编辑器所在的电脑上运行 `acp pair`，地址用你打开 WebUI 时的地址，包括部署前缀：

   ```sh
   ~/foxwarm-cli/Foxwarm.CliNode acp pair --profile home --url https://foxwarm.example.com/
   ```

   Windows 上用 `Foxwarm.CliNode.exe`，参数相同。终端会显示这台电脑的名称和一个六位配对码，五分钟内有效。
2. 以管理员身份打开 WebUI 的**管理 › 节点**，在**编辑器配对**下找到这个请求，核对设备名称和配对码。
3. 选择编辑器可以在哪些 Agent 下创建会话。编辑器可以指挥这些 Agent，包括它们的工具、记忆、技能和其他节点，所以只选你愿意交给编辑器使用的 Agent。
4. 按需要勾选**切换模型**（允许编辑器修改会话的模型和推理强度）和**查看用量**（允许编辑器显示会话的上下文用量和上限），然后点**批准**。

批准后，地址和令牌会作为一个 profile 保存到用户数据目录下的 `Foxwarm/acp/profile-home.json`，只有你的账户能读取。不写 `--profile` 时，profile 名为 `default`。

如果服务器在反向代理后面，配对和连接分别使用同一前缀下的 `acp_pair` 和 `acp_ws`，例如 `https://your-host.example/foxwarm/acp_ws`。和 WebUI 一样，代理需要转发 WebSocket。

要更换令牌，运行 `acp rotate --profile home`，再到同一个地方批准。Agent、权限和已有会话保持不变，旧令牌随即失效；在编辑器里重启这个 Agent 后就会用新令牌连接。

## 2. 手动添加身份（可选）

配对完成后可以跳过这一步。想自己管理令牌时，在 `state/config.yaml` 中加入：

```yaml
access:
  identities:
    laptop-editor:
      token: REPLACE_WITH_A_LONG_PRIVATE_TOKEN
      surfaces:
        acp:
          agents: [main]
          grantId: laptop-editor-2026-12
```

- **token**：一段足够长的随机值，可以用 `openssl rand -hex 32` 生成。它不能和其他身份、WebUI 令牌或节点配对令牌重复。
- **acp**：这个身份唯一的入口。编辑器身份不能同时用来登录 WebUI 或调用 `/mcp`。
- **agents**：允许编辑器在哪些 Agent 下创建会话，写 Agent 的完整 ID。拿到这个令牌的人可以指挥这些 Agent，包括它们的工具、记忆、技能和其他节点，所以只列出你愿意交给编辑器使用的 Agent。
- **modelSelection** 和 **usage**（可选，默认 `false`）：设为 `true` 时，允许编辑器切换模型、显示上下文用量。
- **grantId**：标识这一次接入的唯一字符串，内容自定。从编辑器创建的会话归属于它：同一个 `grantId` 下更换令牌，编辑器仍能打开原来的会话；换一个新的 `grantId`，就从零开始。把身份挪到另一台电脑上用时，请换一个新的 `grantId`。

在**管理 › 配置文件**里保存，不需要重启就会生效；也可以直接改文件，然后重启 Foxwarm。Agent 不能通过配置工具添加或修改编辑器身份，这一步需要你以管理员身份完成。

然后在编辑器所在的电脑上登录：

```sh
~/foxwarm-cli/Foxwarm.CliNode acp login --profile home --url https://foxwarm.example.com/
```

命令会提示输入令牌（输入内容不显示），先连接服务器验证，再保存成 profile。在配置里换了令牌后，再运行一次 `acp login`。

## 3. 在编辑器中添加 Foxwarm

在编辑器的自定义 Agent（或外部 Agent）设置里新增一项，填写程序和参数：

- **命令**：程序的完整路径，例如 `/home/you/foxwarm-cli/Foxwarm.CliNode`，Windows 上是 `C:\Tools\foxwarm-cli\Foxwarm.CliNode.exe` 这样的形式。
- **参数**：`acp --profile home --agent main --live-updates`。如果设置要求填列表，每个词单独一项。

各参数的含义：

- `acp`：作为 ACP Agent 运行，必须写在最前面。
- `--profile`：用哪个由 `acp pair` 或 `acp login` 保存的 profile，默认 `default`。
- `--agent`：新会话属于哪个 Agent，必须是配对时选择的 Agent，或在身份的 `agents` 列表里，默认 `main`。
- `--live-updates`：编辑器这一轮结束后，Agent 继续做的事情会实时发过来，比如后台命令完成、子会话回报、从 WebUI 发来的消息引起的回复。不加这个参数时，这些内容要等编辑器下次打开会话才看得到。在 Zed 中建议加上；其他客户端不一定会显示两轮之间收到的消息。

要用多个 Agent，就为每个 Agent 各加一项。配置好后，打开一个项目，新建一个 Foxwarm 对话，发一条消息试试。每新建一个对话，都会在 Agent 下创建一个会话，工作目录就是项目目录。如果编辑器支持通过 ACP 列出和重新打开对话，也可以重新打开用这个身份创建的会话。

### 示例：Zed

在 Zed 的 `settings.json` 里，在 `agent_servers` 下加一项：

```json
{
  "agent_servers": {
    "Foxwarm": {
      "type": "custom",
      "command": "/home/you/foxwarm-cli/Foxwarm.CliNode",
      "args": ["acp", "--profile", "home", "--agent", "main", "--live-updates"]
    }
  }
}
```

Windows 上路径写成 `"C:\\Tools\\foxwarm-cli\\Foxwarm.CliNode.exe"`。然后在 Agent 面板里新建一个 Foxwarm 对话。

在 Zed 里还要知道：

- **Reload Agent** 会重启程序并重新打开当前对话。本页说到“重启这个 Agent”时，点它就行。
- 只关闭某个对话不一定会断开连接，退出 Zed 才会。
- 本地 MCP 服务来自 `context_servers` 中带 `command` 的条目。
- 工作区包含多个文件夹时，第一个是会话的工作目录。

## 断开与撤销

- **退出编辑器**，或在编辑器里停止这个 Agent，就会断开连接，临时节点随之离线，编辑器带来的 MCP 服务也会停止。只关闭某个对话时，程序可能还在运行，这取决于编辑器。
- **`Foxwarm.CliNode acp disconnect --profile home`** 会断开这台电脑上该 profile 的所有连接。比如会话还开着，但你想让 Agent 先离开这台电脑时可以用它。之后在编辑器里重启这个 Agent 即可重新连接。
- **撤销**：在**管理 › 节点 › 编辑器配对**的**已配对的编辑器**里点**撤销…**，或者在配置里删除这个身份并保存。它的连接会立即断开，涉及这台电脑的待审批调用会被取消。会话仍留在 Foxwarm 里，已经执行过的操作也不会回滚。如果这台电脑不再归你使用，记得删掉本地的 profile 文件。

## 工作时的行为

### 工具在哪里运行

临时节点的名称形如 `acp-workspace/…`，提供 `read`、`write`、`edit`、`exec` 和查询默认工作目录的 `get_default_cwd`。项目目录是起始目录，也是相对路径的基准；命令里的 `cd` 或单独指定的工作目录只对那一条命令有效。Agent 读取的是磁盘上的文件，有未保存的修改时，先保存再提问。在提示里提到的文件会以引用的形式传过去，由 Agent 从磁盘读取。

Agent 仍然可以切换到或明确指定其他节点，比如一台构建服务器。子会话从父会话当前的节点开始，所以也能在项目里工作。你或 Agent 把会话切到别的节点后，只要编辑器还连着，就可以再切回来；在编辑器里重新打开这个会话时，也会自动重新选中项目节点。

### 审批

新安装的实例运行工具时不会先询问。想在编辑器里逐个审批，就加一条 `ask` 规则，并把编辑器身份列为审批人（名称见**已配对的编辑器**）：

```yaml
version: 1
defaultAction: allow
rules:
  - id: confirm-editor-changes
    tool: { source: node, name: [write, edit, exec] }
    node: { provider: acp-workspace }
    action: ask
    reason: Changes on the editor's computer
    approval:
      approvers: [laptop-editor]
```

`node: { provider: acp-workspace }` 匹配所有编辑器项目的临时节点。审批请求会发给编辑器，有 **Allow once**（允许一次）和 **Reject once**（拒绝一次）两个选项，显示成什么样取决于编辑器。请求同时也出现在 WebUI 里，以先做出的决定为准。如果要求询问的规则没有把编辑器身份列为审批人，或者请求内容太多、无法安全完整地展示，它就只在 WebUI 里等待处理。规则写法见[工具运行前先询问](/zh/docs/access-control/#工具运行前先询问)。

### 编辑器配置的 MCP 服务

如果编辑器会把自己的本地 MCP 服务交给 ACP Agent，这些服务会在打开对话时，在编辑器所在电脑上、以项目目录为工作目录启动。它们的命令、参数和环境变量都留在这台电脑上，Foxwarm 只收到工具列表和调用结果。Agent 通过工具搜索找到这些工具，名称形如 `mcp:editor-<服务名>/<工具名>`；调用照常受工具规则约束，例如 `tool: { source: mcp, server: editor-github }`。和 Foxwarm 上已配置的服务重名的会被拒绝。这里不支持通过 URL 配置的远程 MCP 服务，请直接[添加到 Foxwarm](/zh/docs/tools-skills-mcp/)。

### 提问

编辑器支持 ACP 表单时，Agent 提出的问题会以表单显示；不支持时，以文字加选项的形式出现。可以在编辑器里回答，也可以去 WebUI 回答。需要输入密钥的问题和共享窗口的请求只能在 WebUI 里处理。

### 模型和用量

配对时勾选了**切换模型**，就可以在编辑器里修改会话的模型和推理强度；勾选了**查看用量**，编辑器可以显示会话的上下文用量和上限，不包括费用。编辑器是否显示这些，取决于它自己的支持情况。没有勾选时，到 WebUI 里修改和查看。

### 停止

在编辑器里点停止，会结束这条提示启动的那一段工作。如果期间有从 WebUI 发来的消息并入了这段工作，它们也会一起停下。后台命令、子会话，以及之后由定时器或等待结束触发的新工作不受影响。如果会话正在执行别处启动的工作，你的消息会被拒绝，并提示会话正忙，这时请到 WebUI 查看或停止。

### 等待

Agent 等待后台命令或子会话时，编辑器的这一轮会先结束，输入框可以继续使用。加了 `--live-updates` 时，Agent 继续工作后的结果会发到同一个对话里。

### 重新加载

在编辑器里重新打开会话时，会完整回放可见的历史：消息、工具卡片和压缩标记。不会重新执行任何操作，也不会再次弹出以前的审批。如果在 WebUI 里删除了消息或清空了会话，你会收到提示，要求在编辑器里重新加载这个会话。一个会话同一时间只能在一个编辑器里打开，另一个编辑器会收到提示，要求先断开前一个。

### 换个地方继续

这个会话和 Agent 的其他会话没有区别，随时可以在 WebUI 或手机上打开，编辑器连着的时候也可以。编辑器断开后，会话的当前节点仍是那个已经离线的项目节点，在它上面调用工具会失败。要继续使用工具，请切换到其他节点，或者在编辑器里重新打开会话。编辑器断开时仍在那台电脑上运行的命令会尽量被停止，Agent 会收到结果已丢失的通知；正在写入的文件会报告为可能已经写入。

## 权限

临时节点的权限和 [Foxwarm Node 应用](/zh/docs/nodes/#客户端的选择)一样：以你当前登录的用户身份运行，这个账户能读写和运行的东西它都能访问。项目目录只是工作的起点，目录之外的路径和符号链接也照常可用。

只有和编辑器绑定的会话及其下级会话能使用它，包括子会话和分叉出来的会话，在 WebUI 里分叉的也算。至于这一轮是由什么触发的（编辑器里的提示、WebUI 里的消息、定时器或等待结束），并不影响。编辑器一断开，所有会话都无法再使用它。其他会话，即使属于同一个 Agent，也看不到、选不了这个节点；外部 MCP 客户端以及 Code 和终端也一样。

这个范围按会话树的当前结构计算。把某个会话挂到绑定会话下面，或者创建时把它指定为父会话，这个会话就能使用；移出去就不能用了。会话树限定的是哪些会话能用这台电脑，并不提供隔离。能调整会话父子关系的 Agent 可以把会话挂进这棵树；这和同一实例里不受限制的 Agent 本来就能使用已配对的 Node 应用是同一个道理。

真正起作用的边界是 Agent 的[工具规则](/zh/docs/access-control/)。可以从这几方面考虑：

- 让编辑器使用专门为这类工作准备的 Agent，身份的 `agents` 列表尽量短。
- 想逐个确认改动时，像上面的例子那样，对 `acp-workspace` 节点上的 `write`、`edit` 和 `exec` 设为询问。
- 如果这个 Agent 只应该在你的电脑上工作，用规则拒绝它使用其他节点，以及它用不到的会话管理工具。
- 运行编辑器的系统账户决定了 Agent 能碰到什么。需要隔离时，在单独的账户、容器或虚拟机里运行编辑器。

## 当前限制

- 只支持 ACP v1。目前只在 Zed 上完整验证过，其他客户端的行为可能不同。
- 只支持自建的服务器，暂不支持 Foxwarm Cloud。
- 子会话的活动显示在父会话的对话里，不会单独成为一个对话。
- 提示里只能包含文字和文件引用，不会发送图片。
- 临时节点只提供 `read`、`write`、`edit`、`exec` 和 `get_default_cwd`，终端、浏览器、节点预览、文件复制和 `secretEnv` 都不可用。
- 每个对话只有一个工作目录。编辑器还传来其他文件夹时，Agent 会知道它们的位置，但相对路径仍以工作目录为准。
