---
title: 模型选项与路由
description: 配置多个服务商，按会话切换模型，设置推理强度和上下文上限，用别名和故障切换路由，以及开启托管搜索和图像生成。
---

所有模型配置都在 `state/models.yaml` 里，可以在**管理 › 模型**中编辑（简洁模式下是侧栏左下角 **Foxwarm** 菜单里的**模型**），它的 **YAML** 标签页显示文件本身。编辑器会校验 YAML，并在输入时提示字段名。保存后从下一次请求开始生效，不需要重启；正在进行的请求会用它开始时的设置完成。

先按[配置第一个模型](/zh/docs/model-setup/)接通一个服务商，这一页介绍之后还能加什么。示例里的模型名都是占位符，请换成你的端点提供的 ID。

## 一份更完整的示例

```yaml
default: daily                       # 会话没有自选模型时使用

providers:
  gateway:                           # OpenAI 兼容端点
    providerType: openai-responses
    baseUrl: https://api.example.com/v1
    apiKey: replace-with-your-key
    effort:
      allowed: [low, medium, high]
      default: medium
    models:
      - fast-model                   # 直接写模型 ID
      - id: big-model                # 或写成对象，附带单模型设置
        contextLimit: 400000
        pricing: { cached: 0.5, input: 2, output: 8 }

  claude:                            # Anthropic 兼容端点
    providerType: anthropic
    baseUrl: https://anthropic.example.com
    apiKey: replace-with-your-key
    models: [writer-model]

  daily: gateway/fast-model          # 简短别名

  resilient:                         # 先用 big-model，失败时换 writer-model
    providerType: failover
    targets: [gateway/big-model, claude/writer-model]
```

模型用 `provider/model` 的形式引用，例如 `gateway/big-model`，也可以用 `daily` 这样的别名。

## 切换模型

每个会话有自己的模型。可以在输入框旁边的模型菜单里选择，也可以输入：

```text
/model                          查看当前模型和可选项
/model writer                   切换模型，写部分名称即可
/model big-model --effort high  同时切换模型和推理强度
/model --effort low             只改推理强度
/model default                  恢复为配置的默认模型
```

换模型不会丢失对话，下一次请求会把同样的历史发给新模型。Agent 也可以让[子会话](/zh/docs/delegation/)使用别的模型，比如让日常检查用更便宜的模型。

## API 格式

| `providerType` | 适用于 |
| --- | --- |
| `openai-completions` | OpenAI 兼容的 Chat Completions 端点，包括大多数本地服务和网关 |
| `openai-responses` | OpenAI 兼容的 Responses 端点 |
| `openai-ws` | 同时支持 WebSocket 传输的 Responses 端点 |
| `anthropic` | Anthropic 兼容端点 |

`openai` 也可以用来表示 Responses 格式。兼容某种格式不代表网关支持全部可选功能，所以先确认普通对话可用，再开启托管工具或 WebSocket 传输。

WebSocket 传输会在后续请求中复用已打开的连接。完整对话仍由 Foxwarm 自己保存，重启后连接缓存会重新建立。

### WebSocket 连接

以下选项按优先级从高到低依次读取 `openai-ws` 模型、所属服务商和根级 `defaults` 的设置。这些默认值只对 `openai-ws` 模型生效。四项连接参数接受不超过 2147483647 的整数；空闲超时和最长复用时间必须大于零。

| 选项 | 默认值 | 作用 |
| --- | ---: | --- |
| `wsSteering` | `false` | 让运行中会话的排队输入（delivery 为 `now` 或 `no_wake`）通过 `response.steer` 送达模型，而不必等到下一步。服务端在当前响应之后启动的响应会读取它；发送后不能再移出队列。需要端点支持 `response.steer`，默认关闭。 |
| `wsKeepAliveMs` | 30000 | 连接没有流量时发送心跳的间隔，单位为毫秒。设为 `0` 可关闭心跳。 |
| `wsIdleTimeoutMs` | 600000 | 连接归还后允许闲置的毫秒数。超时仍未复用就关闭。 |
| `wsMaxAgeMs` | 3600000 | 连接可以被复用的最长时间，单位为毫秒。[OpenAI 会在 60 分钟后关闭连接](https://developers.openai.com/api/docs/guides/websocket-mode)。 |
| `wsMaxIdleConnections` | 5 | 每个具体模型最多保留的空闲连接数。超出时先关闭最久未使用的连接；设为 `0` 可关闭复用。 |

保存模型配置后无需重启：新建连接使用新的心跳间隔；下次归还连接时使用新的空闲超时和数量上限，已经开始的空闲计时保持原定期限。下次请求复用连接前会按新的最长复用时间检查。

## Anthropic 消息线程

在 Anthropic 服务商或模型上设置 `messageThreads: true` 后，Anthropic 会在请求之间把对话暂存在服务端，Foxwarm 在工具调用循环和同一 Session 的后续轮次中只发送新增消息，长对话中等待首个 token 的时间会更短。线程过期（最后一次请求后 5 分钟），或先前的消息发生变化（例如被压缩）时，Foxwarm 会重新发送完整对话。默认值为 `false`，模型设置优先于服务商设置。消息线程是测试版功能，需要服务商或中转服务透传该功能，不适用于零数据保留（ZDR）。

## 推理强度

Foxwarm 支持 `none`、`low`、`medium`、`high`、`xhigh` 和 `max`。声明端点接受哪些档位，以及默认用哪一档：

```yaml
effort:
  allowed: [low, medium, high]
  default: medium
```

这段可以写在服务商上，也可以写在单个模型对象上覆盖服务商的设置。模型的 `allowed` 会整体替换服务商的列表，没写的字段沿用服务商的。如果完全不写 `effort`，Foxwarm 对认识的模型使用内置的档位和默认值；其他模型六个档位都允许，默认是 `high`，如果你的端点不接受某些档位，请收窄列表。

输入框旁的推理强度菜单会显示当前模型允许的档位。如果路由选中的模型不接受所选档位，Foxwarm 会改用该模型的默认档位。

要为整个实例设置默认值，在**管理 › 模型**里选择默认推理强度和默认子会话模型，或在 `models.yaml` 里添加 `defaultEffort` 和 `defaultChildModel`。会话里单独选择的设置优先。

推理强度是每个请求的一部分，所以修改它通常会让服务商重新处理整个对话，而不是从提示缓存读取。如果模型支持在对话中调整推理强度，可以在服务商或模型上设置 `perMessageEffort: true` 来保留提示缓存。Foxwarm 会把每次调整记录在对话中，请求顶层的推理强度保持不变。[OpenAI Responses](https://developers.openai.com/api/docs/guides/reasoning#change-reasoning-mid-conversation) 从下一次回复起使用新档位，即使模型还在连续调用工具。[Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/effort-per-message) 则要等到有新的用户输入，因此当前的工具调用循环可能会按原档位完成。切换模型、切换到 `none` 或从 `none` 切回时，可能需要重新开始缓存。对于 Anthropic，如果在 `extraFields` 中把 `thinking.type` 设为 `between_tools` 或 `disabled`，按消息调整强度不会生效。

## 单模型设置

下面这些字段写在模型对象（`- id: ...`）上；写在服务商上时，对它的所有模型生效：

| 字段 | 作用 |
| --- | --- |
| `contextLimit` | 模型的上下文窗口（token 数），自动压缩按它的比例触发。默认 200,000。 |
| `maxOutput` | 请求的输出 token 上限。默认 32,768。 |
| `upstreamModelId` | 实际发给端点的模型名，用于它和你在 Foxwarm 里使用的 ID 不同的情况（仅限模型对象）。 |
| `pricing` | `{ cached, input, output }`，单位为每百万 token 的美元价格。设置后，Foxwarm 会在每条回复的 token 用量旁保存估算费用（仅限模型对象）。可选字段用于缓存写入（`cacheWrite`、`cacheWrite12h`）、按次计费的托管搜索（`webSearchPerCall`）、图像生成（`imageGeneration`）以及长提示词的更高价格档位（`longContext`）。不认识的价格字段会被忽略并给出警告；0.12 之前的版本会拒绝这些可选字段。 |
| `extraFields`、`extraHeaders` | 端点需要的额外请求体字段或 HTTP 头。 |
| `providerImageOutputFormat` | Foxwarm 发送前优化图片时使用的格式：`webp`（默认）或 `jpeg`。 |
| `maxRequestImageBytes` | 单次请求的图片预算，按 base64 编码后的字节数计算。请给文本、音频和工具定义留出空间。 |
| `maxRequestImages` | 单次请求中输入图片的张数上限，按去重后的数量计算。 |
| `imageInput` | 纯文本模型设为 `false`。图片仍保存在会话中，但发给该模型的请求只带一句“未发送图片”的简短说明；切回支持图片的模型后会重新发送。默认 `true`。 |
| `audioInput` | 支持音频输入的模型设为 `true`（仅 OpenAI Responses 提供方）。此后音频片段（wav、mp3、m4a、webm、ogg；单段最长 20 分钟，每次请求合计最长 20 分钟）会以音频发送；其他模型只收到一句“未发送音频”的简短说明。默认 `false`。 |
| `compactPrewarm` | 用一次额外计费的请求预热压缩后的提示词缓存，减少下次请求的等待时间。`off`（默认）关闭；`busy` 只在后台压缩计划完成时仍有回合进行的情况下预热；`always` 也在空闲压缩提交后预热，包括仅裁剪工具结果的情况。[快速线程](/zh/docs/delegation/#用快速线程处理零碎步骤)运行期间，这里的 `off` 会按 `busy` 处理；要完全关闭，在会话选项菜单的**高级 › 压缩预热**里选**关**。 |

`compactPrewarm` 只能写在具体服务商或模型对象上，不能写在 `defaults` 或虚拟路由上；虚拟模型使用下一轮实际应答的具体模型上的值。

要为所有模型设置同样的上下文窗口、输出上限、图片和音频输入、重试、文本脱敏、空闲压缩或 WebSocket 选项，使用根级的 `defaults`。它不接受其他字段：`pricing`、`effort`、`compactPrewarm` 等要写在上面说的位置，写进 `defaults` 会报错。注意不要和 `default` 混淆，后者选择默认模型。例如，下面设置了上下文窗口、输出上限和图片格式：

```yaml
default: gateway/fast-model
defaults:
  contextLimit: 200000
  maxOutput: 32768
  providerImageOutputFormat: webp
```

每一项取第一个设置了它的地方：模型自己、所属服务商、`defaults`、`state/config.yaml` 里旧的 `llm` 设置、Foxwarm 对常见模型的内置信息，最后是通用默认值（上下文 200,000 token、输出 32,768 token、`webp`）。上下文和输出上限必须是正整数；上下文上限请按端点实际接受的长度设置。服务商的 `extraFields` 仍可能覆盖请求的输出 token 数。`providerImageOutputFormat` 只影响 Foxwarm 发送前优化的图片，不改变原始图片和图像生成设置；使用 `jpeg` 时，带透明通道的图片仍以 PNG 发送。

会话通过 Responses（含 WebSocket）或 Chat Completions 发请求时，可以分别设置这两个图片上限。每项都用正整数，按模型、服务商、`defaults` 的顺序取值。默认值取决于实际端点：OpenAI 为 128 MiB、1,500 张，Google 为 12 MiB、3,600 张，其他端点为 24 MiB、600 张。超过任一上限时，Foxwarm 会把请求中一批较旧的图片换成标签，原图仍保存在会话里。编辑生成的图片时会优先回传原图，这部分可能超出字节预算。

压缩相关设置仍在 `state/config.yaml` 的 `llm` 下，见[长对话与历史检索](/zh/docs/history-search/#压缩)。

## 单个模型的连接

模型可以不用所属服务商的地址或密钥，改用自己的。这样即使其中几个模型由另一个端点提供，也能把相关的模型放在同一个服务商下：

```yaml
providers:
  gateway:
    providerType: openai-responses
    baseUrl: https://api.example.com/v1
    apiKey: ${secret:gateway-key}
    models:
      - fast-model
      - id: big-model
        baseUrl: https://big.example.com/v1
        apiKey: ${secret:big-model-key}
```

- 模型对象上的 `baseUrl` 和 `apiKey` 只对这个模型生效。可以只设其中一项，没有设的那项沿用服务商的。API 类型、价格等其他设置仍照常来自服务商。
- `baseUrl` 必须是 `http://` 或 `https://` 地址，不含凭据、查询参数或片段。`apiKey` 通常写成密钥引用，例如 `${secret:NAME}`。
- 只设 `baseUrl` 时，发往这个地址的请求会带上服务商的密钥和请求头。模型上没有“不使用密钥”的设置；不需要密钥的端点请单独建一个服务商。

在**管理 › 模型**中点一个模型打开它的设置。**连接**一行显示“与 Provider 相同”或这个模型自己的地址。点**为此模型设置**后填写 **API 地址**和 **API 密钥**，再点**确定**。之后这一行提供**测试**（检查连接）、**修改**和**恢复**（改回服务商的连接）。只设了与服务商不同的地址时，这一行会提醒你发往该地址的请求会使用服务商的密钥。和其他修改一样，最后点**保存模型**才会保存。用 YAML 合并键（`<<`）写的模型只能在 YAML 视图里修改。

## 别名、固定分流与故障切换

除了具体的服务商，`models.yaml` 还可以定义指向具体模型的路由：

- **别名**：`daily: gateway/fast-model`。一个简短、稳定的名字。以后改它指向的模型，使用它的会话不用动。
- **故障切换**（`providerType: failover`）：按顺序尝试 `targets`。持续失败的目标会被暂时跳过（默认连续失败 5 次后跳过 10 分钟，可用 `failureThreshold` 和 `cooldownMs` 调整）。至少需要两个目标。
- **固定分流**（`providerType: session-hash`）：把会话分散到几个等价的 `targets` 上，但同一段对话始终落在同一个目标，保持服务商的提示词缓存命中。

目标必须是同一文件里的具体模型，路由不能指向另一个路由。路由可以像普通模型一样选择，它的上下文上限取所有目标中最小的那个。历史里的每条回复都会记录实际回答的具体模型。全部选项见仓库里的[虚拟模型参考](https://github.com/550W-HOST/foxwarm/blob/main/docs/virtual-models.md)。

## 托管搜索与图像生成

提供托管工具的 Responses 端点，可以在 Foxwarm 自己的工具之外再提供网页搜索和图像生成。在 Responses 服务商或模型对象上开启：

```yaml
webSearch: true
imageGeneration: true
```

网页搜索也可以在界面里开关：在**管理 › 模型**打开服务商的 **Provider 设置**，切换**联网搜索**，再点**保存模型**。API 类型是 Responses 或 Anthropic Messages 时有这个开关。登录 ChatGPT 新建的连接默认开启，已有的服务商保持原来的设置。

只开启端点实际支持的功能。在其他类型的服务商上开启图像生成会被拒绝。这些是服务商自带的工具，和 MCP 服务器无关，也不在节点上运行。

两者都可以写成对象做更细的控制：

```yaml
webSearch:
  enabled: true
  toolChoice: auto              # 或 required
  searchContextSize: medium

imageGeneration:
  enabled: true
  outputFormat: png             # png、jpeg 或 webp
  background: transparent
```

其他图像选项有 `action`、`model`、`size`、`quality` 和 `outputCompression`（0–100，用于 JPEG 或 WebP）。具体支持哪些值由端点决定。

如果会话模型不支持网页搜索，内置的 `web-search` 技能可以请另一个模型代搜，返回带来源链接的回答。在 `models.yaml` 的 `providers` 下添加别名，例如 `web-search: gateway/fast-model`，并确保目标模型支持网页搜索且已开启 `webSearch: true`。

搜索结果和引用来源会显示在时间线里。生成的图片重新加载会话后仍然保留；要继续编辑同一张图，请保持同一个模型，因为换了模型就拿不到原来的生成结果。压缩对话的请求也会带上已开启的托管工具，服务商可能在压缩时执行它们并计费。模型级设置会覆盖服务商设置，设为 `false` 即关闭。

## 兼容性设置

大多数端点用不到这些，只在某个网关表现特殊时使用。

- **`historyReasoningField: reasoning`**（仅 Chat Completions）：有的端点在 `reasoning_content` 里返回思考内容，却要求后续请求把之前的思考放在 `reasoning` 里。默认值是 `reasoning_content`。
- **`disallowEmptyResponse: true`**：默认情况下，没有文字也没有工具调用的完整回复会正常结束这一轮。如果某个端点偶尔会错误地返回空回复，开启它让 Foxwarm 重试。
- **`sameModelAs` / `sameProviderAs`**：告诉 Foxwarm 两个配置项其实是同一个模型，比如通过两个网关访问同一模型。这样在它们之间切换时，会保留思考过程等服务商特有的历史；否则换模型时这部分会被丢弃。

压缩阈值不在这里设置，见[长对话与历史检索](/zh/docs/history-search/#压缩)。
