---
title: 数据、升级与备份
description: 找到你的数据，做一份一致的备份，并升级 Foxwarm。
---

## 数据存放在哪里

用安装脚本安装后，目录结构如下：

```text
foxwarm/           程序目录
  data_dir         记录数据目录路径的文本文件
  foxwarmctl       启动、停止、更新和查看状态的命令
  runtime/current  当前使用的版本
foxwarm-data/      配置、Agent、会话、令牌、日志和数据库
```

数据目录是 `state/` 和 `agents/` 的上一级目录，而不是 `state/` 本身。源码 checkout 使用同样的 `data_dir` 指向文件。Docker 示例把 `foxwarm-data/` 挂载到容器内的 `/data`。

### 选择目录

首次安装时，安装脚本按以下顺序选择数据目录：显式传入的数据目录参数，然后是 `FOXWARM_DATA_DIR`，再然后是已有的 `data_dir` 指向文件，都没有时使用同级的 `foxwarm-data` 目录。

对已有安装重新运行安装脚本时，会沿用已保存的目录。如果参数或 `FOXWARM_DATA_DIR` 指向另一个目录，安装脚本会报错退出，不做更新。要换目录，请按下面的步骤迁移数据并修改 `data_dir`。

正常启动时按以下顺序确定数据目录：`FOXWARM_DATA_DIR`，然后是安装目录里的 `data_dir`，最后是安装目录本身。保存的相对路径相对于安装目录解析；传给安装脚本的相对路径相对于你运行脚本时所在的目录解析。普通启动时用环境变量覆盖，不会改写保存的指向文件。

修改指向文件只是换一个目录，不会复制或移动数据。要迁移实例，先停止 Main 和其他仍在使用这些文件的独立任务，复制完整的数据目录，更新指向文件或服务配置，确认实例正常后再删除旧副本。更新程序代码时，请保留现有的数据目录。

## 需要备份什么

把整个数据目录作为一份恢复集来备份。除了 YAML 配置，它还包含：

- `agents/` 下的记忆和工作区，以及 `agents/@skills/` 下的共享技能；
- `state/models.yaml` 和 `state/config.yaml`；
- 访问令牌和节点令牌；
- 会话历史、归档和恢复数据；
- 可选的检索索引。

如果你配置了这个目录之外的 Agent 工作区或其他可写路径，也要一并备份。备份里的凭据和正在运行的实例里的一样，需要妥善保管。

运行中的实例需要做与 SQLite 一致的在线备份。更简单的办法是正常停止 Foxwarm，确认它已经停下，再复制完整的数据目录。仍在往备份内容里写入的独立任务也要停掉。在写入方仍在运行时只复制 `.sqlite` 文件，可能会漏掉仍在 WAL 中的已提交数据。数据库和其余状态要从同一份快照恢复。

只想备份或迁移某一个 Agent，见[导出与转换 Agent](/zh/docs/agent-transfers/)。

## 从 0.13 或更早版本升级

如果你用规则限制了某些 Agent，升级前先检查两件事：

- **受限 Agent 能不能修改规则。** 升级后，能修改实例规则的 Agent 可以清空自己和创建者的规则，默认允许也算。请检查受限 Agent，尤其是给外部访客用的，按[防止受限 Agent 解除限制](/zh/docs/access-control/#防止受限-agent-解除限制)调整它们的规则。
- **规则里的绝对目录。** 升级后，它们会在所有匹配的节点上生效，不再只管 `master`。只用于 `master` 的规则，加上 `node: { exact: master }`。常驻节点的客户端也要一起更新，否则目录条件只会匹配拒绝和询问规则，不会匹配允许规则。

其他变化：

- **ToolScript 运行记录**在结束 30 天后自动删除，升级前留下的旧记录也一样。需要长期保留的输出，请先另外保存。
- **桌面控制**由原来的开关变成三档。原来开启的电脑保持**整个桌面**，原来关闭的保持**关闭**。要[按窗口共享](/zh/docs/nodes/#共享窗口)，那台电脑上的应用也要更新。

## 更新预编译安装

更新重要实例之前，先做一份一致的备份，然后在程序目录的上一级目录运行：

```bash
./foxwarm/foxwarmctl update          # Linux、WSL 或 macOS
.\foxwarm\foxwarmctl.cmd update      # Windows
```

`update` 会下载同一安装包类型的新版本并校验校验和。新版本先在旧版本继续运行的同时检查现有数据；发现阻止升级的问题时，已安装的版本保持不变。然后停止 Foxwarm（60 秒后仍未退出就强制结束），切换到新版本，如果之前在运行就重新启动，并删除旧版本。加上版本号，例如 `update 0.14.0`，可以安装指定版本，那个版本必须提供同一类型的安装包；加上 `--package FILE`（Windows 上是 `-Package FILE`）可以使用已下载的安装包。对已有安装重新运行安装脚本也会更新，并保留它的数据目录，但结束时会启动 Foxwarm，即使它原本是停止的；要保持停止，加上 `--no-start`（Windows 上是 `-NoStart`）。

自带运行时的 Linux 安装包在 0.9.4 被原生安装包取代。用 `update 0.9.4` 升级到 0.9.4 时，这类安装会切换到原生安装包并保留数据；一旦有更新的版本发布，直接 `update` 会失败。要直接升级到之后的版本，请重新运行一次安装脚本（如果当初用过 `--dir`，请带上同样的参数）。见[从自带运行时的 Linux 安装包迁移](/zh/docs/installing/#从自带运行时的-linux-安装包迁移)。macOS 和 Windows 的自带运行时安装包在 0.9.6 以同样方式被原生安装包取代：`update` 到 0.9.6 会把这类安装切换为原生安装包，0.9.6 之后则需要重新运行安装脚本。重新运行安装脚本并加上 `--native` 或 `--framework-dependent`（Windows 上是 `-Native` 或 `-FrameworkDependent`），或者使用另一种类型的已下载安装包，可以在这两种安装包之间切换任意安装。

要退回 0.14，先趁 0.15 还在运行时做这几件事：

- 如果 `models.yaml` 里有 Provider 用了下表中的服务名，在**管理 › 模型**的 **YAML** 标签页里，把它的 `service` 一行换成对应的 `baseUrl` 和 `providerType`，密钥和模型保持不变。0.14 不认识这些服务名，会无法读取模型配置。

  | 0.15 的 `service` | `baseUrl` | `providerType` |
  | --- | --- | --- |
  | `kimi-cn` | `https://api.moonshot.cn/v1` | `openai-completions` |
  | `qwen-cn` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `openai-completions` |
  | `minimax-cn` | `https://api.minimax.cn/anthropic` | `anthropic` |
  | `zai` | `https://api.z.ai/api/paas/v4` | `openai-completions` |

  `providerType` 不能省略，否则 Foxwarm 会使用 Responses 格式。

- 如果有节点 Provider 会在其他节点下面创建节点（`dynamicParent`），例如[容器示例](https://github.com/550W-HOST/foxwarm/blob/main/skills/node-setup/examples/container/README.md#delegated-trees)（英文）的 `tree` 配置，先把需要的文件复制出来，再从下级开始销毁这些节点。然后从 `config.yaml` 的 `nodeProviders` 里删掉这个 Provider，或者改成不带 `tree` 的配置。0.14 用不了这样的 Provider，还可能把它的节点挂到别的父节点下，节点继承的权限会随之改变。

要从 0.14 退回 0.13，先趁 0.14 还在运行时做这几件事：

- 切换过[运行方式](/zh/docs/webui/#切换会话的运行方式)、之后还没有回复过的会话，先切换回去。切换没有完成的会话，0.13 打不开。
- 权限是**只读**的 Agent，换成别的权限。0.13 读不懂这些规则，会拒绝它们的所有工具调用。
- 从 `models.yaml` 删掉 `service: chatgpt` 的 Provider 和指向它的默认模型、别名，否则 0.13 无法读取模型配置。
- 连接过编辑器时，在 `config.yaml` 里找到它的身份，从 `surfaces.acp` 下删掉 `device`，再把 `modelSelection` 和 `usage` 删掉或改成 `false`。否则 `update 0.13.0` 会报错 `Upgrade inspection failed: InvalidDataException` 并停下，安装的仍是 0.14。

0.13 会忽略已保存的[审批规则](/zh/docs/access-control/#让同类调用免于重复审批)，重新逐次询问。

要从 0.13 退回 0.12，先从 `config.yaml` 删掉带有 `role: member` 或 `acp` 入口的身份，否则 0.12 无法启动。再从 `models.yaml` 删掉 `live`，以及 `defaults` 下的 `maxRequestImages` 和 `maxRequestImageBytes`。会话可以继续使用，但会丢失和[简报](/zh/docs/webui/#会话简报)的关联；简报文件会保留。

在 Linux 和 macOS 上，这些命令同时管理 tmux 启动和后台启动。程序目录里的 `foxwarm.pid` 记录 Main 的 PID；过期的 PID 文件不会让无关的进程被卷入更新或停止。用 `status` 查看运行中的 PID 和启动方式，用 `attach` 打开 tmux 窗格或查看后台日志的路径。

已有的 TypeScript 版安装第一次更新到 C# 版时，请按照[迁移指南](/zh/docs/typescript-migration/)操作。

## 更新源码安装

更新重要实例之前，先看清要更新的改动，保留本地修改，并做一份一致的备份。安装路径和数据路径保持不变。

:::caution
如果 checkout 里有本地修改，更新前请先检查并保留它们。`git reset --hard` 会丢弃这些修改。
:::

### Linux x64 或 WSL

在程序的 checkout 里：

```bash
cd foxwarm
npm run stop
# 继续之前，先备份完整的数据目录。
git pull --ff-only origin main
npm start
```

`npm start` 会安装锁定版本的依赖、构建应用，并在 tmux 中启动。之后，在确认过的更新完成后重启时，`npm run restart` 会在旧的 Main 继续运行时准备新的构建，然后停止旧的 Main（60 秒后仍未退出就强制结束），切换到新的输出并发送启动命令。构建失败时旧的 Main 会继续运行；启动命令发送成功后，仍需要确认它确实启动了。

### Windows

对于可能改变依赖的更新：

```powershell
cd foxwarm
npm run stop:windows
# 继续之前，先备份完整的数据目录。
git pull --ff-only origin main
npm run start:windows
```

`start:windows` 会在旧进程停止后再安装锁定的依赖并构建，这样可以避免替换正在被加载的原生依赖。

如果已安装的依赖和 checkout 已经一致，`npm run restart:windows` 会**先构建到暂存目录**，然后停止 Main，切换到构建好的输出并启动新进程。它不会重新安装 npm 依赖。PowerShell 的启动和重启脚本还接受 `-SkipBuild`，直接使用已经构建好的输出。

### 检查结果

打开 WebUI，确认预期的对话和设置都在，并试一次模型请求，检查已配置的渠道或节点。如果启动失败，查看所选数据目录下的 `state/logs/` 以及平台的进程输出。不要只因为新进程没有启动就用备份覆盖数据。

构建完成的运行文件保存在 checkout 的 `runtime/` 下，由 `runtime/current` 选定。旧的 Main 停止后，重启会删除更早的输出；单独构建时，旧输出会保留到下一次重启。详细的控制方式见[源码更新与运行文件保留](https://github.com/550W-HOST/foxwarm/blob/main/skills/foxwarm-maintenance/references/SOURCE-UPDATES.md)（英文）。

## 更新 Docker 安装

更新重要实例之前，先停止容器并备份挂载的数据。使用 Compose 时，在 `docker-compose.yml` 所在的目录运行：

```bash
docker compose stop foxwarm
# 继续之前，先备份挂载的数据。
docker compose pull foxwarm
docker compose up -d foxwarm
```

改为非 root 运行之后的镜像，会以 uid 1000 运行 Foxwarm，并且不会更改挂载数据的所有者。由以前以 root 运行的镜像写入的数据目录，需要在停止容器之后、启动新镜像之前，一次性交给这个用户：

```bash
sudo chown -R 1000:1000 foxwarm-data
```

否则容器会报告 `/data` 不可写，Foxwarm 不会启动。

如果容器是用 `docker run` 启动的，拉取 `ghcr.io/550w-host/foxwarm:latest`，删除旧容器，再用同样的数据挂载和选项（包括 seccomp 配置文件）启动新容器。之后检查容器日志和 WebUI。新镜像不需要新的数据目录。

归档存储的细节和外部 JSONL 导出，见[归档存储](https://github.com/550W-HOST/foxwarm/blob/main/docs/archive-store.md)（英文）。
