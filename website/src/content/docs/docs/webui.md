---
title: Using the WebUI
description: "Find your way around the Foxwarm browser interface: Simple and Full mode, Sessions, timeline views, Nodes, terminals, code and the Management Center."
---

The WebUI is where you talk to agents, watch their work and manage your instance. It works on desktop and mobile browsers, in English or Chinese.

## Simple and Full mode

After first-run setup, Foxwarm asks how you want to use it:

- **Simple** shows one conversation. Ask for anything; longer work runs in the background and its progress appears above the message box. **New topic** at the top right starts a fresh conversation, and the menu (☰) lists earlier **Topics**.
- **Full** is the complete workspace: several Sessions side by side, files, terminals, Nodes and every setting.

Switch at any time: in Simple mode with **Switch to full mode** in the menu (☰); in Full mode with **Switch to simple mode** in the settings menu, the arrow next to the gear button at the top of the sidebar.

Simple mode's menu also has the appearance and language settings and **Model settings**, which opens a reduced Management Center with models, Channels, MCP, tool authorization, secrets, the config file and appearance. Nodes, usage and cost, Agents and their memory, timers and the other pages are only in Full mode.

## Layout in Full mode

- **Sidebar:** at the top, the gear button opens appearance settings and its arrow opens a menu with color mode, **Reload WebUI**, **Open logs** and **Switch to simple mode**. Below it are **Manage** (the Management Center), **Proposals** and **Nodes**. Then **Search** (<kbd>Ctrl</kbd>+<kbd>K</kbd>) for Sessions and messages, **New session** (**+**) and the Session list, grouped as a tree so child Sessions appear under their parents. On a narrow sidebar these buttons show only their icons.
- **Tabs:** Sessions and the Management Center open as tabs, which you can split to the right or below.
- **Session header:** the Session name, its ID and current Node, with **Find** (search this conversation), **Code** and the Session options menu (☰).
- **Timeline:** the conversation, including the agent's tool calls and results.
- **Message box:** **+** for attachments, the model and reasoning-effort picker, and the **Execution node** picker for the Session's current [Node](/docs/nodes/). Selecting a Node changes where the Session's tools run next, without sending a message.
- **Status bar:** **Terminal panel**, running and waiting Sessions, **Tasks**, token usage and estimated cost today and for this Session, and connected Nodes.

## Timeline views

Choose a view from the Session options menu (☰) in the header, under **Timeline view**:

| View | Shows | Good for |
| --- | --- | --- |
| **Conversation** | Your messages and the agent's replies. Tool activity is folded into short "worked for…" summaries you can expand. | Following the result; the default |
| **Grouped** | Replies with consecutive tool calls grouped together. | A balance of outcome and process |
| **Detailed** | Every tool call, its arguments and output, inline. | Reviewing exactly what the agent did |

The same menu shows or hides inter-agent messages, the agent's commentary, usage badges and the turn scrollbar, switches to full width and opens the Session panel.

## Long conversations

When older parts of a Session are [compacted](/docs/history-search/), they appear as context blocks with a summary. Expand a block to read the summary; the original messages remain in the archive, and the agent can recall them.

Use **Find** in the header to search the current conversation, or **Search** in the sidebar to find Sessions across the instance. Searching inside messages there needs [semantic search](/docs/history-search/#enable-semantic-search).

## Terminal and code

**Terminal panel** in the status bar opens a real shell below the tabs, on `master` or another Node that supports terminals. The **Nodes** button in the sidebar lists running terminals and can open a Node's terminal in a new browser tab. Terminals run with your administrator access, not through an agent's tool rules.

**Code** opens a VS Code–based editor for files on the Foxwarm server or a Node, and lets you open files the agent touched straight from its tool results. Server installations need an optional download for it; see [optional components](/docs/installing/#optional-components).

## Management Center

**Manage** at the top of the sidebar opens the Management Center. Its sections are grouped as follows; **Search here** finds a section or setting by name.

| Group | Sections |
| --- | --- |
| Runtime | **Overview** (what Foxwarm is doing now), **Sessions**, **Session tasks**, **Proposals** |
| Resources | **Agents** (workspaces, memory, skills and rules), **Nodes**, **Models** |
| Connections and automation | **Channels**, **MCP**, **Timers**, and **Webhooks** once one is configured |
| Monitoring | **Usage** (requests, tokens and estimated cost), **Activity** (tool calls), **Logs** |
| Security | **Tool authorization**, **Secrets** |
| Instance | **Agent transfers**, **Config file** (`state/config.yaml`) |
| Preferences | **Appearance** (theme, language, instance name), **Notifications** |

**Models** edits `state/models.yaml`; see [Set up your first model](/docs/model-setup/#change-models-later). **Channels** adds and checks chat connections; see [Channels](/docs/channels/). **Config file** edits the application configuration directly. Saving it refreshes Channels and access identities right away; startup settings such as the HTTP port, Node providers, semantic search and inbound MCP need a restart. See the [FAQ](/docs/faq/#i-saved-the-config-file-do-i-need-to-restart).

To see what an Agent remembers, open **Agents**, select the Agent and choose **Prompt**. It lists the framework prompt, instance additions and the Agent's memory files; selecting a file opens it in Code. See [Agent memory](/docs/agents-sessions-memory/#agent-memory).

## Sharing an instance

The sign-in token gives full administrator access. To let someone use only certain Sessions in their browser, give them a separate identity with [scoped WebUI access](/docs/access-control/#scoped-webui-access) instead of your token.
