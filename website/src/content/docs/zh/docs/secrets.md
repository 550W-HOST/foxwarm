---
title: 密钥与隐私
description: 把 API Key 和令牌存进 Foxwarm 的密钥库，让 Agent 按名称使用；了解哪些地方会自动遮盖密钥，以及怎样在发给模型之前替换个人信息。
---

API Key、令牌这类凭据可以存进 Foxwarm 的密钥库。配置里只写名称，Foxwarm 在真正连接模型、渠道或 MCP 服务器时才取出值。Agent 也按名称使用密钥，看不到值。

## 保存密钥

在**管理 › 密钥**里点**添加密钥**，填写名称和值。名称只能用小写字母、数字、`.`、`_` 和 `-`。值可以有多行，私钥和证书直接粘贴就行。已保存的值可以替换，但不会再显示出来。配置模型时勾选**保存到密钥库**，API Key 也会存到这里。

值是加密保存的，加密用的密钥文件位置显示在密钥页面底部。备份时要另外保存这个文件：恢复出来的实例没有它，就读不出已保存的密钥。

## 在配置里引用

在配置里写 `${secret:名称}`，不要写明文：

```yaml
# state/models.yaml
providers:
  gateway:
    providerType: openai-responses
    baseUrl: https://api.example.com/v1
    apiKey: ${secret:gateway-key}
    models:
      - fast-model
```

引用可以写在需要凭据的字段里，常用的有：模型和服务商的 `apiKey` 与 `extraHeaders`，渠道的凭据字段，MCP 服务器的 `token`、`headers`、`env`、`args`、`url` 和 `oauth.clientSecret`，[实时通话](/zh/docs/webui/#实时通话)的 `live.apiKey` 和 `live.iceServers` 里的 `credential`，以及下文文本脱敏的 `apiKey`。写在不是凭据的字段里会报配置错误。

引用的名称还没有值时，只有用到它的模型、渠道或 MCP 服务器不能用，其他功能照常。密钥页面会列出每个名称被哪些配置引用。修改密钥后，用到它的渠道会自动重启。

## Agent 怎样使用密钥

- **运行命令。** Agent 运行命令时，可以把密钥作为环境变量交给这条命令。值只进入命令的环境，不出现在命令文本、对话、执行记录和日志里。`master`、用命令行客户端或 Foxwarm Node 应用连接的节点，以及声明支持它的 Provider 执行环境可以这样用；其他节点会直接拒绝。
- **向你要。** Agent 需要一个还没有的密钥时，可以发一个问题请你填写。你在 WebUI 的回答框里输入，值直接存进密钥库，对话里只记下名称。这类问题只能在 WebUI 里回答，聊天软件里的消息不算回答。
- **自己添加。** Agent 可以把拿到的值存成新的密钥，比如把配置文件里的明文 key 移进密钥库，原处换成引用。它只能添加新名称，不能读取、替换或删除已有的值。

Agent 添加的密钥，以及它请你填写的密钥，都属于这个 Agent，**管理 › 密钥**里会标出来。没有规则限制的 Agent 可以使用所有密钥。受限的 Agent（例如在 `master` 上不能随意运行命令的 Agent）只能用自己的密钥；要让它使用别的密钥，在它的规则里加一条：

```yaml
# ci-runner Agent 的规则
- secrets: { anyOf: [deploy-token] }
  action: allow
- node: build-box
  action: allow
- action: deny
```

“看不到值”指的是 Agent 拿不到工具来读取它。能在 `master` 上运行任意命令的 Agent，仍然可以读到服务器上的文件，包括密钥库和它的加密密钥。要让 Agent 完全碰不到它们，见[让凭据远离 Agent](/zh/docs/access-control/#让凭据远离-agent)。

## 自动遮盖

Foxwarm 知道哪些值是密钥：密钥库里的值、配置里看起来像凭据的明文（`apiKey`、`token`、认证相关的请求头等）、实例令牌、访问身份的令牌，以及节点配对令牌。这些值出现在以下地方时，会被替换成 `[[FW_SECRET:名称]]`：

- 工具输出，包括 MCP 工具和节点上的工具；
- 会话记录；
- 发给模型的请求；
- Foxwarm 自己的日志。

替换是不可逆的，记录里保存的就是这个标记。**管理 › 密钥**下方的**检测到的值**列出了在哪里发现过密钥明文；如果某个密钥可能已经泄露，请到提供方更换。

这是防止意外泄露的保护，不是隔离边界：

- 只认得原样出现的值和常见的编码形式，被拆开、反转或者用别的方式改写过的值认不出来。
- 少于 12 个字符的值不会被遮盖，密钥页面会提示。
- 换掉的旧值在 90 天内仍会被遮盖。
- 命令打印出的值在工具结果里会被遮盖，但命令自己写到节点上的文件和日志保持原样。
- 模型的推理内容不会被改写；里面出现的密钥会记在**检测到的值**里。

## 文本脱敏（可选）

文本脱敏在把请求发给模型服务商之前，把检测到的个人信息，例如邮箱、电话、地址和人名，换成 `[[PRIVATE_…]]` 形式的占位符。模型的回复和工具参数里出现这些占位符时，Foxwarm 再把它们还原成原文，所以你看到的回复和实际执行的工具调用用的都是原来的值。本地的会话记录保持不变。

Foxwarm 不自带检测模型，你需要自己运行一个检测服务。这项功能默认关闭，在 `state/models.yaml` 里打开：

```yaml
defaults:
  textRedaction:
    enabled: true
    endpoint: http://127.0.0.1:8090/v1/classify
providers:
  gateway:
    providerType: openai-responses
    baseUrl: https://api.example.com/v1
    apiKey: ${secret:gateway-key}
    models:
      - fast-model
      - id: local-model
        textRedaction: false
```

- 写在 `defaults` 下对所有模型生效，也可以写在某个服务商或某个模型下。`textRedaction: false` 为单个模型关掉。
- 检测服务需要凭据时，加上 `apiKey: ${secret:名称}`。
- `excludeLabels` 列出不替换的类别，默认是日期和网址（`private_date`、`private_url`）。`keepValues` 列出永远不替换的词，比如被误认成人名的项目名。
- 检测到的邮箱、电话和地址会被记住：之后在任何会话里原样出现，即使检测服务这次没认出来，也会被替换。
- 检测失败时，请求不会发出去，也不会切换到没有开启脱敏的模型。

打开之后，消息旁边的**发送版本**按钮会标出哪些文字被替换过，**管理 › 用量**里有文本脱敏的统计。

以下内容不经过文本脱敏，只做密钥遮盖：用于历史搜索的向量请求、Claude Code 这类外部运行时自己发出的模型请求、音频，以及模型的推理内容。

### 检测服务的接口

Foxwarm 向 `endpoint` 发送 `POST` 请求，请求体是 JSON：

```json
{ "text": "Mail alice@example.com", "threshold": 0.5 }
```

服务返回：

```json
{
  "entities": [{ "start": 5, "end": 22, "score": 0.98, "label": "private_email" }],
  "offset_unit": "utf8_bytes",
  "input_bytes": 22,
  "input_tokens": 6
}
```

`start` 和 `end` 是按 UTF-8 字节计算的左闭右开区间，`input_bytes` 必须等于收到的文本的字节数。文本超过服务的上限时返回 HTTP 413。

其他可选设置：`threshold`（判定阈值，默认 0.5）、`timeoutMs`（每次检测的超时，默认 30000）、`maxConcurrency`（同时发给这个服务的检测请求数，默认 1）和 `batchBytes`（把短文本合并成一次检测，默认 0，即不合并）。
