---
title: 定时任务
description: 让会话按计划检查、汇报或跟进，可以只运行一次，也可以重复运行。
---

定时器会在设定的时间、或按重复的计划，给会话发一条消息。Agent 像处理其他消息一样处理它：检查某件事、执行一项任务，然后在 WebUI 或接入的[聊天渠道](/zh/docs/channels/)里向你汇报。

Foxwarm 运行在你的服务器上，所以关掉浏览器后定时器照样会触发。

## 直接告诉 Agent

最简单的办法是描述你想要什么：

```text
每个工作日早上 9 点，检查 build-box 上昨晚的 CI 运行情况，在这里发两行总结。
只有失败的才需要详细说明。
```

Agent 会用定时器工具创建它，之后也可以列出、修改或删除。定时器属于某个会话，列出时会显示各自的 ID。

在对话视图中，由定时器触发的回复，活动摘要上方会显示**定时器 · <消息>**，方便和你自己发起的回复区分开。

完整模式下，**管理 › 定时器**列出所有会话的定时器，可以查看它们的计划和最近的结果，也可以暂停、编辑或删除。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/timer create --after-seconds <seconds> <message>` | 延迟一段时间后运行一次 |
| `/timer create --at <ISO-time> <message>` | 在指定时间运行一次，例如 `2026-12-01T09:00:00+08:00` |
| `/timer create --cron '<expr>' <message>` | 按 5 段或 6 段的 cron 计划重复运行 |
| `/timer list` | 列出当前会话的定时器 |
| `/timer pause <id>` / `/timer resume <id>` | 暂停或恢复定时器 |
| `/timer delete <id>` | 删除定时器 |

cron 计划使用服务器的本地时区。

## 每次运行使用新会话

默认情况下，每次触发都发到拥有这个定时器的会话里，所以它的历史会随着每次运行越来越长。对于不需要保留这些历史的定期任务，加上 `--new-session`，每次触发都会新建一个会话；还可以用 `--agent-name <agent>` 放到另一个 Agent 里，用 `--session-prefix <prefix>` 指定名称前缀：

```text
/timer create --cron "0 9 * * 1-5" --new-session --session-prefix ci-report 检查昨晚的 CI，汇报失败的任务。
```

## 不启动模型的脚本

定时器也可以运行一段 [ToolScript](/zh/docs/tools-skills-mcp/#用-toolscript-组合调用)，而不是发送消息。脚本以所属会话的身份运行，不会启动一轮模型对话，适合低成本的定期检查；只有发现需要处理的情况时，它才发消息唤醒 Agent。让 Agent 帮你设置即可，各项选项见 `timer-automation` 技能。
