---
title: 导出与转换 Agent
description: 把一个 Agent 连同会话、历史和文件导出为 .fwagent 文件，用于备份或迁移，并把文件转换成新的安装。
---

你可以把一个 Agent 连同它的会话、对话历史、任务、定时器和文件，导出为一个 `.fwagent` 文件。用它来保留 Agent 的副本，或者用 `foxwarm agent convert` 把 Agent 搬到新的安装里。

## 导出 Agent

在完整模式下打开**管理 › Agent 迁移**。在**导出 Agent** 中选择 Agent 和**导出类型**：

- **迁出**用于把 Agent 搬到别处。导出后，这个 Agent 在这里保持**冻结**：它的会话不会开始新的工作，你也不能给它们发消息，直到你手动解冻。
- **备份**用于保留一份副本。文件准备好后，Agent 会立即解冻。

点**导出**。无论哪种类型，Foxwarm 写文件期间 Agent 都处于冻结状态，所以请在它空闲时导出。正在进行的工作要先完成；如果有会话正在忙，导出会告诉你是哪一个，等它结束后可以重试。冻结期间到点的定时器和收到的通知可能会错过。

文件准备好后，点**下载**。下载中断后可以续传，浏览器会从中断的地方继续。导出卡片会列出文件包含了什么、没有包含什么。

已冻结的 Agent 在列出 Agent 的地方会显示雪花图标或“已冻结”标记。在**管理 › Agent 迁移**、**管理 › Agent** 或输入框上方点**解冻**，即可恢复使用。如果你已经在别处装好了这个 Agent，从此两份副本会各自变化。

## 文件里有什么

文件包含 Agent 的文件和记忆、它的会话（包括已归档的会话和子会话）及其历史和归档、任务及备注，以及定时器（转换后处于暂停状态）。

不包含：

- 密钥和其他凭据。密钥库不会导出；文件会列出 Agent 依赖的密钥名称，方便你在目标位置重新添加；
- 实例级的设置，例如模型、渠道、节点、访问身份和用量记录；
- 共享技能，以及从其他 Agent 继承的记忆。

:::caution
对话历史会按原样导出。对话中出现过的密码、API 密钥或令牌都在文件里。请像保管这些凭据一样保管这个文件。
:::

## 把文件转换成新的安装

`foxwarm agent convert` 把 `.fwagent` 文件转换成一个新 Foxwarm 安装的数据目录，里面包含这个 Agent：

```bash
foxwarm agent convert --input main.fwagent --out ./new-foxwarm-data [--import-as NAME]
```

在预编译安装中，这个命令就是程序目录里的服务器程序：Linux 和 macOS 上运行 `./foxwarm/runtime/current/Foxwarm agent convert …`，Windows 上运行 `.\foxwarm\runtime\current\Foxwarm.exe agent convert …`。请使用不低于导出时所用版本的 Foxwarm。

- `--out` 必须是一个新目录，它的上级目录必须已经存在。
- `--import-as NAME` 给 Agent 换一个名字。
- 命令会在输出目录旁边写一份报告 `<out>.report.json`，记录转换的数量、未包含的内容、Agent 的依赖、省略的密钥名称，以及每一个被重命名的标识。
- 退出码：`0` 转换成功，`1` 失败，`2` 用法错误。

启动新安装之前，先阅读报告，检查 Agent 的记忆、技能和规则。然后让安装脚本使用这个新目录，它会补上常规配置和登录令牌：

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash -s -- --data-dir "$PWD/new-foxwarm-data"
```

之后像[新安装](/zh/docs/model-setup/)一样配置模型和凭据。第一次启动时还可能会添加内置的 `main` Agent。

自己部署的 Foxwarm 不能在运行中导入 `.fwagent` 文件；要恢复导出的 Agent，请把它转换成新的安装。hosted 模式的空间如果在**管理 › Agent 迁移**里显示**导入 Agent**，可以直接在那里上传文件，先查看内容再确认导入。
