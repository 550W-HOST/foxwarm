---
title: 快速开始
description: 安装 Foxwarm，添加模型，给 Agent 布置第一个任务。
---

这一页走最短的路径，让你得到一个能干活的 Agent。每一步都附有完整指南的链接，需要更多选项时再看。

## 1. 安装

在你希望放置 Foxwarm 程序目录和数据目录的位置，运行对应平台的命令。

**Linux x64、x64 WSL 或 Apple Silicon Mac**

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

**Windows x64（PowerShell）**

```powershell
irm https://foxwarm.net/install-foxwarm.ps1 | iex
```

**Docker（Linux x64）**

```bash
mkdir -p foxwarm-data
sudo chown 1000:1000 foxwarm-data
curl -fsSLO https://foxwarm.net/seccomp-chromium.json
docker run -d --name foxwarm --init -p 3001:3001 \
  --security-opt seccomp=seccomp-chromium.json \
  --shm-size 1g -v "$PWD/foxwarm-data:/data" \
  ghcr.io/550w-host/foxwarm:latest
```

安装脚本下载预编译版本，不需要编译。Windows 和 Apple Silicon Mac 上另有桌面版，在窗口中运行 Foxwarm，只供这台电脑使用（[Windows](/zh/docs/installing/#windows-桌面版)、[macOS](/zh/docs/installing/#macos-桌面版)）。安装包和环境要求见[安装 Foxwarm](/zh/docs/installing/)。

安装完成后，脚本会启动 Foxwarm，并输出一个登录链接，形如 `http://localhost:3001/#token=...`。请像对待密码一样保管它。

用 Docker 时，`docker run` 不会输出登录链接。启动后运行 `sudo cat foxwarm-data/state/token` 查看令牌，再打开 `http://localhost:3001/#token=<令牌>`。

## 2. 添加模型

打开登录链接。新安装的实例会先显示**连接模型**页面。页面上有**使用你的 ChatGPT 套餐**时，可以点**使用 ChatGPT 继续**，登录后选择模型，不需要 API 密钥，见[使用 ChatGPT 套餐](/zh/docs/model-setup/#使用-chatgpt-套餐)。使用 API 密钥时：

1. 选择你使用的服务，例如 **OpenAI** 或 **Anthropic**。本地服务、网关或其他兼容端点请选**其他服务**，填写 **API 地址**并选择 **API 类型**。
2. 粘贴 API 密钥，点**获取模型列表**。Foxwarm 会检查密钥，显示“已连接”和找到的模型数量，并勾选推荐的模型。
3. 确认**默认模型**，点**保存并继续**。

接着 Foxwarm 会问你想怎样使用它。**简洁模式**只有一个对话，耗时的工作在后台进行；**完整模式**是完整的工作台，可以并排打开多个对话，还有文件、终端和全部设置。之后随时可以切换，见[简洁模式和完整模式](/zh/docs/webui/#简洁模式和完整模式)。以后要修改模型：简洁模式下在侧栏左下角的 **Foxwarm** 菜单里选**模型**；完整模式下打开**管理 › 模型**。

想直接写 YAML？在第一页点**改为编辑 YAML**，粘贴一段 Provider 配置，例如：

```yaml
default: my-provider/my-model
providers:
  my-provider:
    providerType: openai-completions   # 或 openai-responses、anthropic
    baseUrl: https://api.example.com/v1
    apiKey: replace-with-your-key
    models:
      - my-model
```

各字段的含义见[配置第一个模型](/zh/docs/model-setup/)。

## 3. 给 Agent 布置任务

第一次保存后，Foxwarm 会为 `main` Agent 创建默认会话 `main` 并打开它。会话开头是一段简短的欢迎消息，介绍 Agent 和会话，并问你希望怎么称呼。回复它：你的回答同时也是对服务商连接的第一次实测，Agent 也会记住你告诉它的内容。你说了想用 Foxwarm 做什么，它会建议怎么起步，比如为长期项目建一个 Agent，或者为定期的事设一个定时器，你同意后才会去建。简洁模式里只在这一个对话里进行。也可以跳过这些，直接在你放心让它操作的目录里，给它一个真实的任务：

```text
看一下 ~/projects/my-app，跑一遍测试，告诉我哪些失败了、为什么。先不要改任何东西。
```

你会在对话里看到 Agent 的工具调用和结果。命令默认直接运行，不会先问你。如果你希望每条命令运行前先经你确认，请 Agent 为你添加一条审批规则；规则写法见[访问控制](/zh/docs/access-control/#每条命令都先确认)。会话会保存历史，之后随时回来都能接着聊，服务重启后也一样。

## 接下来

- [Foxwarm 如何工作](/zh/docs/how-it-works/)：服务器、Agent、会话、节点和渠道。
- [Agent、会话和记忆](/zh/docs/agents-sessions-memory/)：给 Agent 长期有效的指令和项目知识。
- [节点](/zh/docs/nodes/)：在另一台机器上执行工具。
- [渠道与群聊](/zh/docs/channels/)：在聊天软件里使用 Agent。
