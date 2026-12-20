---
name: about-foxwarm
description: "Explain Foxwarm concepts, setup, and exploration paths: agents, sessions, tools, nodes, skills, channels, WebUI, memory, ToolScript, MCP connections/replies, access identities, and tool permissions."
---

# About Foxwarm

Use this skill when the user asks what Foxwarm is, what it can do, or how to continue exploring after first-time setup.

## One-sentence overview

Foxwarm is a lightweight, extensible AI assistant runtime for development workflows. It combines chat, long-term memory, tool calling, agent/session separation, skills, channels, WebUI, and optional remote nodes.

## Core concepts

### Agent

An **agent** is a long-lived workspace and memory container.

<foxwarm-if master-node="true">
An agent stores durable instructions and notes under:

```text
agents/<agent>/memory/
```
</foxwarm-if>
<foxwarm-if master-node="false">
An agent keeps durable instructions and notes in its memory files. Read and change them with `ctl memory` (see `ctl memory --help`).
</foxwarm-if>

Use agents when different long-term roles, projects, memories, or tool restrictions should stay separate.

### Session

A **session** is a runnable conversation thread bound to an agent.

A session stores runtime history, model selection, current node, queue state, parent/child relations, and other metadata.

Use sessions for individual chats or task threads. One agent can have many sessions.

### Child session

A **child session** is a session linked to a parent session for parallel work such as investigation, testing, review, or research.

Child sessions report back to the parent when they finish; for a Task assignment, completing the Task is the report.

### Tool

A **tool** is an action the assistant can call, such as reading files, editing files, running shell commands, searching memory, sending files, managing sessions, or interacting with nodes.

Tool availability depends on the current session, its agent's rules, the instance tool policy, and the node.

Generic tool policy can restrict internal Agents/Sessions and external MCP identities, and each Agent can add its own local rules. It checks the concrete tool and target, not just a calling wrapper. Loading a skill or selecting a Node does not grant permission.

### Node

A **node** is an execution host for tools.

<foxwarm-if master-node="true">
- `master` is the default local node where the Foxwarm server runs.
</foxwarm-if>
<foxwarm-if master-node="false">
- This deployment has no `master` Node. Commands run on a Node the Session selects with `ctl node select`. With no Node selected, file tools reach only this Agent's own folder, through `$fw_agentdir`.
</foxwarm-if>
- Remote nodes can run on another machine, in Docker, in a terminal approval UI, in a browser extension, or in a sandbox.
<foxwarm-if master-node="true">
- Native Nodes are paired with `master` and approved; Provider Nodes are listed or created by a configured Provider.
</foxwarm-if>
<foxwarm-if master-node="false">
- Native Nodes are paired with this Foxwarm server and approved; Provider Nodes are listed or created by a Provider the operator has made available.
</foxwarm-if>

<foxwarm-if master-node="true">
Use nodes when tools should run somewhere other than the master process, for example on another machine, inside a sandbox, or inside a browser.
</foxwarm-if>
<foxwarm-if master-node="false">
Use nodes for work with files or commands outside this Agent's folder, for example on another machine, inside a sandbox, or inside a browser.
</foxwarm-if>

### Skill

<foxwarm-if master-node="true">
A **skill** is a reusable instruction/documentation pack. Skills are usually stored under:

```text
skills/<skill>/SKILL.md
```
</foxwarm-if>
<foxwarm-if master-node="false">
A **skill** is a reusable instruction/documentation pack. Bundled skills come with Foxwarm; an Agent's own skills live in its folder under `skills/<skill>/SKILL.md`.
</foxwarm-if>

The prompt contains a catalog of available skills; full skill documents are loaded on demand.

### Management Center

The WebUI's **Management Center** holds installation settings and status; it replaced the earlier Setup and System pages. In full mode, **Manage** at the top of the sidebar opens it with every section, including Agents, Nodes, Timers, Usage and Activity. Name a place as `Management Center › <section>`. The Chinese WebUI calls these 管理中心, 管理 (sidebar), and the sections 模型, 渠道, MCP, 工具授权, 密钥, 配置文件, Agent, 节点, 定时器, 用量 and 活动. In simple mode, the account card at the bottom of the sidebar opens a menu with **Model** and **Chat apps**, which open Settings with Model, Chat apps, Appearance and Notifications only; everything else is in full mode (**Switch to full mode** in the same menu). The Chinese WebUI calls these 模型, 聊天软件, 设置 and 切换到完整模式.

### Channel

A **channel** is a user-facing message interface such as WebUI, Telegram, Matrix, WeChat Work, or Weixin.

<foxwarm-if master-node="true">
Channels are configured in:

```text
state/config.yaml
```
</foxwarm-if>

In the WebUI, channels are added and edited in **Management Center › Channels**, including Weixin sign-in; **Config file** shows the same settings as YAML. Saved channel changes are hot-reloaded: managed channels are stopped and started again without restarting the Foxwarm process.

### Models

<foxwarm-if master-node="true">
Model provider configuration lives in:

```text
state/models.yaml
```

The WebUI's first-run screen can create this file; Foxwarm shows it when `state/models.yaml` is missing. Afterwards, **Management Center › Models** edits it.
</foxwarm-if>
<foxwarm-if master-node="false">
Model providers are configured in **Management Center › Models**. Until a model is configured, the WebUI opens the model setup first.
</foxwarm-if>

### Memory

Agent memory is durable markdown stored in the agent's memory directory. It is used to preserve project context, user preferences, and long-term instructions.

Session history is separate from agent memory.

### ToolScript

ToolScript is an automation layer for orchestrating tool calls and managed sessions. Use ToolScript when a workflow needs repeatable multi-step tool automation.

### Access identity and MCP

An **access identity** is a configured entry credential with explicitly declared WebUI and/or MCP surfaces, or only a webhook surface. A WebUI identity can chat with bound existing Sessions without receiving administrator management access. Its browser scope does not grant tools or change those Sessions' Agent authority. A webhook identity lets one external service (GitHub, Cloudflare, monitoring) deliver verified events to one fixed Session, either as untrusted input or to a configured handler script; the user adds it in **Management Center › Config file**, and agents cannot create one.

Foxwarm can connect outward to MCP tool servers and accept permitted external clients at its own `/mcp` endpoint. An MCP identity must also have concrete tool grants. Two Foxwarm instances can exchange explicit text replies when the calling Session starts notifications and the receiving Session sends to a server-provided channel destination; ordinary assistant output is not automatically forwarded.

## First things to try after setup

If models are configured and WebUI is open, the user can ask:

- "What can Foxwarm do?"
- "Explain agents, sessions, nodes, tools, skills, and channels."
- "Summarize this repository."
- "Show me available sessions and models."
- "Help me connect a browser node."
- "Help me configure a Telegram channel."
- "Create a project memory note from this README."
- "Connect an MCP tool server and show its tools."
- "Give a collaborator WebUI access to one existing Session."
- "Allow an external MCP identity to send work to one Session."
- "Receive an explicit reply from another Foxwarm instance."
- "Notify a Session when a GitHub CI run fails."

## Choose the next skill

| Goal | Skill |
| --- | --- |
| Create or migrate Agents, manage memory/inheritance, or restrict an Agent with local rules | `agent-management` |
| Configure entry identities, restrict browser Session scope, or safely update internal/external tool rules | `access-control` |
| Receive events from GitHub, Cloudflare or monitoring through a webhook identity | `access-control` |
| Schedule a reminder or a recurring check | `timer-automation` |
| Connect outbound/inbound MCP, discover/call tools, or set up explicit instance replies | `mcp-management` |
| Pair/bootstrap a Node, add disposable container Nodes, or run delegated development work on a Node | `node-setup` |
| Coordinate dependent tool calls | `toolscript-automation` |
| Operate desktop applications on a computer paired through the Foxwarm Node app | `desktop-control` |

These skills own different workflows; their cross-links provide navigation rather than another copy of the same rules. Ask the agent to load the named skill, or run `ctl skill load access-control`.

## Where to find details

Point users to the repository docs for deeper details:

- `README.md` — install, OOBE, models, channels, and quick start.
- `docs/architecture.md` — runtime architecture and data layout.
- `docs/session-management.md` — sessions, models, nodes, prompt snapshots.
- `docs/multi-agent.md` — agent/session/child-session collaboration.
- `docs/node-client.md` — node bootstrap and pairing.
- `docs/vector-memory.md` — vector memory.
- `../toolscript-automation/examples/README.md` — ToolScript examples.

## Answering style

When answering Foxwarm questions:

1. Start with the user's immediate goal.
2. Explain only the concepts needed for that goal.
3. Give exact file paths, WebUI locations, or commands when useful.
4. Mention docs for deeper reading rather than dumping every detail.
5. Keep terminology consistent: agent, session, node, skill, tool, channel.
