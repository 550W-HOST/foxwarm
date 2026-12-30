---
title: 节点预览
description: 通过 Foxwarm 在浏览器里私密地打开运行在 Foxwarm 服务器或节点上的网页服务。
---

Agent 经常会在它工作的机器上启动开发服务器、仪表盘或文档站点。节点预览让你通过 Foxwarm 在浏览器里打开这些服务，即使它们只监听节点自己的 `localhost`。节点上不需要对外开放任何端口。

预览是私密的：只有以完整权限登录了你的 Foxwarm WebUI 的人才能打开，也没有公开分享链接。

## 开启预览

预览默认关闭，要先给它一个专用的域名。每个预览会在这个域名下获得一个主机名，例如 `k3x9q2m7ab.preview.example.com`，所以你需要：

1. 一条通配 DNS 记录 `*.preview.example.com`，指向 Foxwarm 服务器，或者它前面的反向代理。
2. 在 TLS 终结的地方（通常就是这个反向代理）配置 `*.preview.example.com` 的通配 TLS 证书。代理像转发 WebUI 一样，把这些主机名转发给 Foxwarm。
3. 在 `state/config.yaml` 中设置这个域名，然后重启：

```yaml
previewDomain: preview.example.com
```

请使用不承载其他服务的域名。预览主机永远不会被当作 WebUI 的来源：它们访问不到 WebUI、它的 API、Code 或 Foxwarm 的其他路由。预览使用和 WebUI 地址相同的协议和端口。

## 打开预览

**在 WebUI 中**：打开**管理 › 节点**（完整模式）。开启预览后，每个支持预览的节点所在行会有一个**端口**按钮。对话框列出这个节点上正在监听的端口及其程序名。点端口旁的**打开**，或者输入端口号后点**打开**，预览会在新窗口中打开。底部的**预览**列出该节点已有的预览，可以打开或删除。

**从回复里**：回复写到节点本机的地址时，例如 `http://localhost:5173/docs`，点它就能打开那个网页。[会话面板](/zh/docs/webui/#会话简报)的**网页预览**列出会话当前节点上可能是网页的端口；在手机上，它们在会话选项菜单（⋮）里。

**让 Agent 打开**：让 Agent 启动服务并打开预览，或者使用 Agent 用的这些命令：

```text
ctl node ports [<node-id>]
ctl node preview <port> [--node-id <id>]
ctl node preview <port> [--node-id <id>] --remove
```

`ctl node ports` 列出正在监听的端口和已有的预览。`ctl node preview` 为某个端口创建预览，已有时直接返回，并给出预览地址。`--remove` 删除预览。不带 `--node-id` 时，两者都作用于会话的当前节点。

预览里的应用收到的请求地址是 `localhost:<port>`，就像你在节点本机打开它一样。指向该端口 `localhost` 的重定向会被改回预览地址。Foxwarm 自己的凭据不会传给应用。

## 访问和有效期

- 从 WebUI 打开预览时，会经过一个只能使用一次、60 秒内有效的链接。它为这个预览的主机名设置一个 cookie，有效期 8 小时，只对这一个预览有效。没有有效 cookie 时打开预览地址，Foxwarm 会先请你登录，然后继续打开原来的页面。
- 预览中的页面只有从预览自己的地址发出时，才能进行修改类请求（GET、HEAD 以外的请求）和建立 WebSocket 连接。一个预览无法操控另一个预览。
- 删除预览会让它的地址和 cookie 失效，并关闭已打开的连接。预览在被删除之前一直保留。
- 使用[限定范围的 WebUI 访问](/zh/docs/access-control/#限定范围的-webui-访问)的身份不能打开预览。

## 哪些节点支持预览

- **`master`**，也就是 Foxwarm 服务器本身。Foxwarm 自己监听的端口不能预览。
- **远程节点**：需要运行本版本的独立 CLI 节点客户端。节点必须允许运行命令（exec），并且不能在本地审批工具调用。Node.js 客户端不支持预览，见[客户端的选择](/zh/docs/nodes/#客户端的选择)。

只有 Linux 节点能列出端口。其他节点的对话框会说明这一点，你需要自己输入端口号。

## 权限

预览属于目标节点的节点工具。已有的、允许 Agent 使用某个节点的节点工具的规则（`tool: { source: node }`），同样覆盖在该节点上列出端口和创建预览。如果不想让某个 Agent 打开预览，请拒绝 `port_list` 和 `port_preview` 这两个工具，见[访问控制](/zh/docs/access-control/)。
