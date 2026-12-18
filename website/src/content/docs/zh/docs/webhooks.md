---
title: Webhook
description: 让 GitHub、Cloudflare 和监控工具在事件发生时通知某个会话。
---

Webhook 让外部服务在事件发生时立刻通知 Foxwarm：CI 运行失败了、有人开了 pull request、网站宕机了。每个 Webhook 都投递到你指定的一个会话。要么由那里的 Agent 把投递内容当作来自该服务的数据，自己决定怎么处理；要么由你配置的脚本处理，不经过 Agent。

和每隔几分钟检查一次服务的[定时器](/zh/docs/timers/)相比，Webhook 几秒内就能响应，而且没有事情发生时不发出任何请求。

## 开始之前

发送方服务必须能通过互联网访问到 Foxwarm，通常是经过反向代理或隧道的 HTTPS。把 `state/config.yaml` 中的 `url` 设为这个公开地址，Foxwarm 显示的 Webhook 地址才会正确。只能在局域网内访问的 Foxwarm 实例收不到云服务发来的 Webhook，这种情况请改用定时器。

为每个 Webhook 生成一个足够长的随机密钥，例如：

```sh
openssl rand -hex 32
```

## 添加 Webhook

每个 Webhook 都是 `state/config.yaml` 里的一个身份，只声明 `webhook` 这一个入口。在**管理 › 配置文件**中保存后，不需要重启即可生效。

```yaml
access:
  identities:
    github-ci:
      token: REPLACE_WITH_THE_SECRET_YOU_GAVE_GITHUB
      surfaces:
        webhook:
          session: ops/main
          verify: github
          events: [workflow_run, pull_request]
    cloudflare-alerts:
      token: REPLACE_WITH_THE_CLOUDFLARE_SECRET
      surfaces:
        webhook:
          session: ops/main
          verify: { header: cf-webhook-auth }
    uptime:
      token: REPLACE_WITH_A_LONG_PRIVATE_TOKEN
      surfaces:
        webhook:
          session: ops/main
          verify: bearer
```

| 字段 | 含义 |
| --- | --- |
| 身份名称 | Webhook 地址的一部分。可以使用字母、数字、`.`、`_` 和 `-`。 |
| `token` | 共享密钥，不要挪作他用。 |
| `session` | 接收所有投递的已有会话。会话改名后仍然有效；会话不存在时不会自动创建。 |
| `verify` | 发送方如何证明它知道这个密钥（见下文）。 |
| `events` | 可选，仅限 GitHub：要投递的事件类型。其他事件会被确认接收后丢弃。 |
| `action` | 可选：`message`（默认）投递给 Agent；`toolscript` 改为运行 `script`。见[选择投递后做什么](#选择投递后做什么)。 |
| `wake` | 可选，仅限 `message`：设为 `false` 时只投递，不启动 Agent。 |
| `script` | `toolscript` 必填：处理每次投递的脚本。 |

每个 Webhook 的地址是 `<你的 url>/webhooks/<身份名称>`，例如 `https://foxwarm.example.com/webhooks/github-ci`。

Webhook 身份不能用来登录 WebUI，也不能调用 MCP 端点，因为它的密钥是和另一个服务共享的。

### 验证方式

| `verify` | 适用于 | Foxwarm 检查什么 |
| --- | --- | --- |
| `github` | GitHub 仓库、组织和 GitHub App 的 Webhook | 请求体的 `X-Hub-Signature-256` 签名。密钥本身从不在网络上传输。 |
| `{ header: <name> }` | Cloudflare（`cf-webhook-auth`）、GitLab（`X-Gitlab-Token`）等 | 指定的请求头恰好等于密钥。 |
| `bearer` | 你自己的脚本和监控工具 | `Authorization: Bearer <secret>`。 |

## 选择投递后做什么

默认情况下，每次投递都会在目标会话里启动 Agent；如果它正在忙，就并入它当前的工作。有两个选项可以改变这一点。

### 只投递，不唤醒 Agent

有些事件值得知道，但不值得每次都启动一轮模型对话，比如你参与的仓库里的推送。设置 `wake: false` 后，投递内容会保存到会话里，但不启动 Agent。等 Agent 下次因为别的原因工作时（你的消息、定时器或另一个 Webhook），会按顺序读到它们。

```yaml
    github-activity:
      token: REPLACE_WITH_THE_SECRET_YOU_GAVE_GITHUB
      surfaces:
        webhook:
          session: ops/main
          verify: github
          events: [push]
          wake: false
```

每个 Webhook 最多完整保留 32 条或 256 KiB 的未读投递。超出后，投递只保存事件、投递 ID 和时间，不保存内容，直到 Agent 读完积压的投递。未读投递达到 1,000 条时，后续投递会以 `429` 拒绝。所以 `wake: false` 只适合数量由你控制的来源。外人也能触发的事件，例如公开仓库里的 issue 和评论，更适合交给脚本处理，或者使用会唤醒 Agent 的 Webhook，并配上精简的 `events` 列表。

### 用脚本处理投递

设置 `action: toolscript` 后，每次投递都会运行一段 [ToolScript](/zh/docs/tools-skills-mcp/#用-toolscript-组合调用)，而不是交给 Agent。脚本以目标会话的身份、用该会话的工具和权限运行，不启动模型对话，和[定时器脚本](/zh/docs/timers/#不启动模型的脚本)一样。常见的处理脚本会先检查投递内容，只在需要处理时才给会话发消息，例如主分支上的 CI 运行失败时。脚本可以让 Agent 帮你写。

```yaml
    github-ci:
      token: REPLACE_WITH_THE_SECRET_YOU_GAVE_GITHUB
      surfaces:
        webhook:
          session: ops/main
          verify: github
          events: [workflow_run]
          action: toolscript
          script:
            filePath: hooks/ci-failures.py
            args: { branch: main }
            timeoutSecs: 60
```

`script` 接受 `code` 或 `filePath`，以及可选的 `node`（从哪个节点读取 `filePath`）、`args` 和 `timeoutSecs`。脚本文件每次投递都会重新读取，所以修改从下一次投递开始生效。你的 `args` 会原样传入，`args['webhook']` 描述这次投递：

| 键 | 值 |
| --- | --- |
| `id` | Webhook 的身份名称。 |
| `event`、`action`、`deliveryId` | GitHub 投递时为事件名、内容中的 `action` 和投递 ID，其他情况为 `None`。 |
| `receivedAt` | Foxwarm 收到投递的时间，ISO 8601 格式的 UTC 时间。 |
| `contentType` | 请求体的媒体类型，例如 `application/json`。 |
| `payload` | 请求体：JSON 为解析后的值，其他为文本。 |

同一个 Webhook 的投递按顺序逐个处理，最多可以排队 32 个。投递一进入队列，Foxwarm 就回复 `202`，所以发送方并不知道脚本是否成功。结果在**管理 › Webhook** 中查看。Foxwarm 停止时仍在排队的投递不会运行。脚本失败的 GitHub 投递可以在 GitHub 上重新投递，再运行一次。

## 接入 GitHub

在仓库的 **Settings → Webhooks → Add webhook** 中：

- **Payload URL**：Webhook 地址。
- **Content type**：`application/json`。
- **Secret**：该身份的 `token`。
- **Events**：只选需要的事件。在 Foxwarm 里还可以用 `events` 进一步筛选。

保存时 GitHub 会发送一个 `ping`，Foxwarm 会确认接收，不会打扰 Agent。重复投递的事件只接收一次。

投递失败时（例如 Foxwarm 正在重启），GitHub 不会自动重试。你可以在该 Webhook 的 **Recent Deliveries** 页面重新投递最近的事件。如果漏掉事件会有影响，再配一个低频的定时器，检查 Webhook 有没有漏掉什么。

## 接入 Cloudflare

在 **Notifications → Destinations → Webhooks** 中新建一个 Webhook，URL 填 Webhook 地址，密钥填该身份的 `token`，然后在通知策略里选择这个目标。使用 `verify: { header: cf-webhook-auth }`。

## 查看投递情况

**管理 › Webhook**（完整模式；配置了 Webhook 后才会出现这个分区）列出每个 Webhook 的地址、投递到的会话，以及最近收到的内容：已投递、已忽略和重复的投递、被拒绝的请求、脚本结果（每次运行都有链接）、有多少请求未通过验证，以及有多少投递因为未读过多而被拒绝。目标会话不存在时也会提示。要测试新建的 GitHub Webhook，在 GitHub 上保存后看看有没有收到 `ping`。列表只包含 Foxwarm 上次启动以来的投递。

## 从你自己的工具调用

```sh
curl -X POST https://foxwarm.example.com/webhooks/uptime \
  -H "Authorization: Bearer $UPTIME_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"monitor": "api", "status": "down"}'
```

请求体可以是 JSON 或纯 UTF-8 文本，最大 1 MiB。

## Agent 收到什么

除非 Webhook 运行的是脚本，每次投递都会作为一条标明来自该 Webhook 的输入进入会话；GitHub 投递还会带上事件名。Agent 看到的是原样发来的请求体，最多前 64 KiB，超出部分被截断时会附上说明。唯一的改动是：模仿 Foxwarm 自己的 `<foxwarm-…>` 标签的文本，其中的 `<` 会写成 `&lt;`，这样请求体就无法冒充 Foxwarm 发出的消息。会话正忙时，投递会排队，等它空闲后一起读取。

投递不会让发送方在 Foxwarm 中获得任何权限。Agent 据此采取的任何行动，都使用它自己 Agent 的工具和规则。

请像对待任何来自外部的文本一样对待投递内容。在公开仓库里，标题、评论和分支名可能来自任何能开 pull request 的人，其中一些可能专门用来误导 Agent。请把这类事件发给一个只拥有必要工具的 Agent 的会话，见[访问控制](/zh/docs/access-control/)。用 `events` 挡掉嘈杂的事件类型。

## 响应

| 状态码 | 含义 |
| --- | --- |
| `202` | 已接受，并保存到会话中，或已进入该 Webhook 的脚本队列。 |
| `200` | 已确认但未投递：GitHub 的 `ping`、不在 `events` 中的事件，或已经接收过的投递。 |
| `401` | 未知的 Webhook、密钥或签名错误，或者请求无法验证。GitHub 会对整个请求体签名，所以超过 1 MiB、或请求体传输过慢的 GitHub 投递也会以这种方式被拒绝。 |
| `408` | 请求体没有在 10 秒内传完。 |
| `413` | 请求体超过 1 MiB。 |
| `415` | 请求体既不是 JSON 也不是 UTF-8 文本。 |
| `429` | 该 Webhook 的投递过多（同时超过 60 个，之后每分钟 10 个；`ping` 和被忽略的事件不计入），脚本队列中已有 32 个在等待，或 `wake: false` 下已有 1,000 条未读投递。请在 `Retry-After` 给出的时间之后重试。 |
| `503` | 目标会话不可用，或 Foxwarm 正在关闭。 |

## 替代 `/trigger`

仅限管理员使用的 `POST /trigger` 端点已在 0.9.6 移除。要把原来使用它的脚本迁移过来，为它原来使用的会话添加一个 `bearer` Webhook，把消息文本作为请求体发送。

Agent 会把 Webhook 的请求体当作来自外部服务的数据，而不是你的指令，所以原来用 `/trigger` 告诉 Agent 该做什么的脚本，迁移后结果可能不同。要从脚本向 Agent 下达指令，请改用 [MCP 身份](/zh/docs/mcp-inbound/)发送消息。
