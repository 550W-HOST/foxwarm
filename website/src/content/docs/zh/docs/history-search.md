---
title: 长对话与历史检索
description: 使用压缩和回溯，并可选开启对历史对话的语义检索。
---

即使不开启向量检索，Foxwarm 也能压缩长对话、回溯早期消息。可选的语义检索在你记得主题、却不记得是哪个会话或哪条消息时，帮你找到更早的内容。

Agent 记忆是另一回事：它保存你希望在不同会话之间延续的指令和知识。两者的区别见 [Agent、会话和记忆](/zh/docs/agents-sessions-memory/)。

## 压缩

对话接近模型的上下文上限时，自动压缩会缩减当前上下文。较早的内容被总结成可追溯的块，原始消息归档后仍然可以回溯。你也可以用 `/compact` 手动压缩。在 WebUI 里，详细和分组两种[时间线视图](/zh/docs/webui/#时间线视图)会在时间线顶部显示这些块，对话视图不显示。

默认值一般就是不错的起点。要修改，编辑 `state/config.yaml` 并重启 Foxwarm：

```yaml
llm:
  compactThresholdPercent: 0.85
  compactKeepPercent: 0.3
```

`compactThresholdPercent` 设置自动压缩的触发点，按所选模型上下文窗口的比例计算。`compactKeepPercent` 设置压缩后有多少最近的历史保持原样不被总结：按估算的 token 数计，是自动压缩阈值的一个比例；如果未总结的历史比阈值还少，则按未总结历史的比例。两者都取大于 0、不超过 1 的数。为某个会话单独设置的阈值 token 数优先于全局触发点。

如果模型因为上下文太长拒绝了请求，Foxwarm 会先压缩对话，再自动重试。某一步的工具结果加起来超过上下文的四分之一时，Foxwarm 会截短最长的几个，全文另存成文件，Agent 需要时可以去读。这些都不用设置。使用外部运行方式的会话自己管理上下文。

## 开启语义检索

向量检索默认关闭。除了聊天模型的端点，它还需要一个 embedding 服务，以及内置 LanceDB 原生库所需的平台依赖：

- **Linux x64**：基于 glibc 的系统，glibc 2.34 或更新，和 Foxwarm 本身的要求相同（0.9.4 之前，语义检索需要 glibc 2.39）。已在 Ubuntu 22.04 和 Debian 13 上验证。固定版本的依赖包不提供 Linux-musl 和 Linux-arm64 的文件。[Docker 镜像](/zh/docs/installing/#docker)提供的是 Debian 13 环境。
- **Windows x64**：系统需要具备原生库依赖的 Visual C++ 运行库和通用 C 运行库。

如果原生库无法加载，请在启动日志里查找缺少的依赖。这时 Main 仍可以在没有向量检索的情况下继续运行。可以升级环境，或者保持 `vector: false`；普通对话、压缩和按原文读取归档都不依赖向量检索。

当前版本会向 OpenAI 兼容的 `/embeddings` API 请求 **`qwen3-embedding:0.6b`** 这个模型，你的服务必须提供这个模型名。目前的配置不能改用其他 embedding 模型名，也没有 API 密钥字段；请使用 Foxwarm 不带密钥就能访问的端点。不要把凭据写进 URL。

如果 embedding 服务在本机 11434 端口监听，在 `state/config.yaml` 中加入：

```yaml
vector:
  baseUrl: http://localhost:11434/v1
```

保存后重启 Foxwarm。这里填的是 API 的基础地址，而不是完整的 `/embeddings` 端点，Foxwarm 会自己加上 `/embeddings`。版本号或网关前缀（例如 `/v1`）请保留在基础地址里。在 Docker 中，请使用容器能访问的地址，不要假定 `localhost` 能访问到主机。

开启向量检索后，Foxwarm 会在后台为已有的归档历史建立索引。这期间搜索结果可能不完整，刚提交的消息也可能暂时搜不到。开启向量检索后，可以用 `/session index` 为当前会话请求建立索引。

:::note
历史文本会发送给配置的 embedding 服务。请像选择聊天模型服务一样谨慎选择它，尤其是会话里有私人数据时。
:::

## 加入关键词匹配

混合检索把语义相似度和关键词匹配结合起来。两个选项要一起开启：

```yaml
vector:
  baseUrl: http://localhost:11434/v1
  lexicalIndex: true
  hybridSearch: true
```

`lexicalIndex` 建立关键词索引，`hybridSearch` 在检索时使用它。两者默认都是 `false`，混合检索依赖关键词索引。修改这些设置后需要重启 Foxwarm。

## 查找早期上下文

让 Agent 回忆你需要的主题或决定；如果知道是哪个会话或项目，顺便告诉它。你也可以在对话里直接搜索：

```text
/history search --limit 5 为什么选了这种部署结构
```

把 `--session-id <session-id>` 或 `--agent-name <agent-name>` 写在查询内容前面，可以在你有权限的范围内指定搜索哪个会话或哪个 Agent。

搜索结果会指回归档里的原始消息或摘要。它们不会替换当前对话，也不会改写 Agent 记忆。

要关闭语义检索，设置 `vector: false` 并重启。压缩、归档历史和按原文读取消息仍然可用。

在 WebUI 里查找当前会话，用会话选项菜单里的**在对话中查找**，再点**查整个会话**，不需要语义检索。侧栏的**搜索**（<kbd>Ctrl</kbd>+<kbd>K</kbd>）随时都能按名称查找会话；在所有会话的消息中搜索则需要开启本页介绍的语义检索，否则会提示“此服务器未启用消息搜索”。

## 存储与维护

向量索引和关键词索引是派生数据，保存在 `state/db/`。请备份[整个数据目录](/zh/docs/data-upgrades-backups/)，其中包括原始的会话历史和归档。

向量维护默认开启。它会整理向量数据，并在默认 24 小时的保留期后删除旧的表版本；不会删除原始的对话归档。存储格式、恢复行为和维护参数见仓库里的[向量记忆参考](https://github.com/550W-HOST/foxwarm/blob/main/docs/vector-memory.md)（英文）。
