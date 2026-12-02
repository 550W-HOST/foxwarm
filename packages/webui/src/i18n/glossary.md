# WebUI Simplified Chinese glossary

Terms used by the zh-CN catalog. Translators of later areas use these words, extend the table when a
new term appears and note where it came from. "Website" means the existing Chinese pages under
`website/src/content/docs/zh` and `website/src/content/blog/*/zh.md`.

## Terms

| English | 简体中文 | Source |
| --- | --- | --- |
| Agent | Agent | User decision, 2026-12-03 |
| Node | 节点 | User decision, 2026-12-03; website |
| Session | 会话 | User decision, 2026-12-03; website |
| Task | 任务 | User decision, 2026-12-03; website |
| Tool | 工具 | User decision, 2026-12-03; website |
| Skill | 技能 | User decision, 2026-12-03 (the website still writes "Skill") |
| Child session | 子会话 | Website |
| Descendant sessions (all levels below) | 下级会话 | Proposed |
| Archive / archived | 归档 / 已归档 | Website |
| Pin to top / pinned | 置顶 | Proposed |
| Fork (a Session) | 分叉 | Proposed; the website only shows the `/fork` command |
| Timer | 定时器 | Website |
| Terminal | 终端 | Website |
| Compaction, compact | 压缩 | Website |
| Context | 上下文 | Website |
| Model | 模型 | Website |
| Search | 搜索 | Website |
| Logs | 日志 | Website |
| Approve (a Node) | 批准 | Website ("批准它") |
| Approval (of a tool call) | 审批 | Website ("审批规则", "审批卡片") |
| Provider | Provider | Website keeps the English word |
| Setup (the page) | 设置 | Proposed |
| UI settings (the quick menu) | 界面设置 | Proposed |
| System (the page) | 系统 | Proposed |
| Workspace | 工作区 | Proposed |
| Instance | 实例 | Proposed |
| Working directory | 工作目录 | Proposed |
| Online / Offline | 在线 / 离线 | Proposed |
| Idle | 空闲 | Proposed |
| Running, active (a Session or command) | 运行中 | Proposed |
| Queued (messages) | 排队中 | Proposed |
| Unread | 未读 | Proposed |
| Question (ask_user) | 问题 | Proposed |
| Display name | 显示名称 | Proposed |
| Cost / estimated cost | 费用 / 预估费用 | Proposed |
| Code, WebUI, Foxwarm, Claude Code | unchanged | Product names |

## Style

- Concise, natural UI Chinese; address the user as 你, as the website does.
- Spaces between Chinese and Latin letters or digits: `打开 Code`, `3 个会话`, `Agent 设置`.
- Short labels (buttons, menu items, headings, badges, field names) carry no full-width punctuation,
  except Chinese quotes around text the user typed: `在消息中搜索“{query}”`.
- Sentences (dialog text, errors, confirmations, explanatory tooltips) use full-width punctuation
  (`，。？：；`). Key-value tooltips use the full-width colon: `节点：gpu-1`.
- Progress keeps the single ellipsis character: `正在加载…`.
- Chinese has no plural forms: a plural English message becomes one string with `{count}`.
