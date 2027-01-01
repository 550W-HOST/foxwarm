---
title: Using the WebUI
description: "Find your way around the Foxwarm browser interface: Simple and Full mode, Sessions, timeline views, Nodes, terminals, code and the Management Center."
---

The WebUI is where you talk to agents, watch their work and manage your instance. It works on desktop and mobile browsers, in English or Chinese.

## Simple and Full mode

After first-run setup, Foxwarm asks how you want to use it:

- **Simple** shows one conversation. Ask for anything; longer work runs in the background and its progress appears above the message box and under **Background work** in the sidebar. **New topic** at the top of the sidebar starts a fresh conversation, and the sidebar lists earlier **Topics** by day. On a phone, open the sidebar with ☰ at the top left; the pen button at the top right starts a new topic.
- **Full** is the complete workspace: several Sessions side by side, files, terminals, Nodes and every setting.

Switch at any time: in Simple mode with **Switch to full mode** in the **Foxwarm** menu at the bottom left of the sidebar (it shows your instance name if you have set one); in Full mode with **Switch to simple mode** in the menu of the gear button at the top of the sidebar.

The **Foxwarm** menu also has **Model**, **Chat apps**, the color mode and the language. **Model** and **Chat apps** open **Settings**, a reduced Management Center with only Models, Chat apps (Channels), Appearance and Notifications. **More settings (full mode)** at the bottom of it switches to Full mode and opens the whole Management Center, which has MCP, Nodes, tool authorization, secrets, usage and cost, Agents and their memory, timers and the other pages.

## Layout in Full mode

- **Sidebar:** at the top, the gear button opens a menu with **Appearance settings…**, the color mode, **Reload WebUI**, **Open logs** and **Switch to simple mode**. Below it are **Manage** (the Management Center), **Proposals** and **Nodes**. Then **Search** (<kbd>Ctrl</kbd>+<kbd>K</kbd>) for Sessions and messages, **New session** (**+**; the arrow next to it opens the New session dialog) and the Session list, grouped as a tree so child Sessions appear under their parents. A **New result** mark shows Sessions with a result you haven't seen; once you open it, the mark also clears on your other devices. On a narrow sidebar these buttons show only their icons.
- **Tabs:** Sessions and the Management Center open as tabs. The tab strip is always there, even with a single tab. To see tabs side by side, choose **Split right** or **Split down** in the pane menu.
- **Session header:** the Session name, and below it the Session ID, the current Node and the working directory. Select the Node to open Code or a new terminal in that directory. When the Node is offline, the header says so next to it. Select the directory to change it; leave it empty to use the Node's default directory. On the right are the three [timeline view](#timeline-views) buttons, the Session options menu (☰), which includes **Find in chat**, and the **Show session panel** button.
- **Timeline:** the conversation, including the agent's tool calls and results.
- **Message box:** **+** for attachments, the model and reasoning-effort picker, and the **Execution node** picker for the Session's current [Node](/docs/nodes/). Selecting a Node changes where the Session's tools run next, without sending a message, and sets the working directory to that Node's default directory. When the current Node is offline, the picker says so.
- **Status bar:** **Terminal panel**, running and waiting Sessions, **Tasks**, token usage and estimated cost today and for this Session, and connected Nodes.

## Message box and commands

While the agent is working, the send button turns into Stop. If you type a new message meanwhile, Send comes back and a smaller Stop button sits beside it. Stop ends the current reply and stops waiting for running tools; a command that is already running carries on, and its result still reaches the Session.

While the agent is busy, messages from other Sessions, Task notices, finished commands and other events wait in a queue. A line at the end of the conversation sums them up, such as "3 queued: …"; select it to read each one. If you don't want to wait, choose **Run queued**: the reply in progress is interrupted, and finished tool results are kept.

If you send a message without a connection, it waits in a list above the message box, and you can keep writing. Foxwarm sends it when the connection returns. When that takes more than two minutes, or you closed the page meanwhile, choose **Send in order** to send what is waiting; you can also edit or delete it there. Unsent messages stay in this browser for seven days.

Type `/` to see the commands. The menu highlights a suggestion:

- When what you typed is already a whole command and the highlight is on that command, <kbd>Enter</kbd> runs it.
- <kbd>Tab</kbd> applies the highlighted suggestion. When the highlight is on a different suggestion, for example one you chose with <kbd>↑</kbd> <kbd>↓</kbd>, <kbd>Enter</kbd> applies it too.
- <kbd>Shift</kbd>+<kbd>Enter</kbd> starts a new line.

The line at the top of the menu shows what <kbd>Enter</kbd> will do. Commands that create a Session, such as `/session new`, `/session create` and `/session fork --attach`, open it in a new tab. In Simple mode the view switches to it only when it is a topic.

## Mention Sessions, Nodes, models and files

Type `@` in the message box to pick a Session, a Node, a model, or a file or folder, instead of copying its ID or path. Keep typing to narrow the list; names can contain spaces, so `@Test su` finds “Test suite”. One message can name several:

```text
Start two sessions on @fast-model to test the invoice change in @build-box:~/projects/tidepool
```

- **Files and folders:** type part of a name to find files and folders directly in the Session's working directory; subfolders aren't searched. To look inside one, type its path: `@docs/` lists that folder and `@docs/che` narrows it. Use `@./` to browse the working directory, `@~/` for the home folder or `@/` for the root of its current Node. For another Node, pick the Node first, then a folder on it. Choosing a folder opens it; **Use this folder** picks it.
- **Sessions:** a mention only tells the agent which Session you mean. To send your message there too, check **Also send to it**. Both Sessions then read it, and the other one replies to the Session you wrote in. Once sent, the mention shows whether the message also went to that Session. If it can't receive the message, for example because it is archived, nothing is sent and the message box says why.

After sending, select a mentioned Session or file to open it. A mention doesn't give the agent any new permissions. Simple mode offers Sessions only, members see what they have access to, and guests have no `@` menu.

## Timeline views

Switch views with the three buttons in the Session header; each one shows its name when you point at it. When the pane is too narrow for them, and on a phone, choose the view under **Timeline view** in the Session options menu instead (☰, or ⋮ on a phone):

| View | Shows | Good for |
| --- | --- | --- |
| **Conversation** | Your messages and the agent's replies. Tool activity is folded into short "worked for…" summaries you can expand. | Following the result; the default |
| **Grouped** | Replies with consecutive tool calls grouped together. | A balance of outcome and process |
| **Detailed** | Every tool call, its arguments and output, inline. | Reviewing exactly what the agent did |

In the Conversation view, a reply started by a [timer](/docs/timers/) or [webhook](/docs/webhooks/) has a line above its activity summary that says which one. Select its name to open it in the Management Center.

When the agent changed files, the Conversation view lists them below the activity summary, such as **Changed 3 files: …**. Select the line to see all of them, then a file to open it. Documents and images come first, and code is folded. Files changed by commands aren't included.

Inline code in a reply that names a file, such as `src/cart.js:18`, becomes a link when Foxwarm can find the file. Select it to view the file at that line, open it in Code, download it or copy its path.

When [Node previews](/docs/node-previews/) are on, an address such as `http://localhost:5173` in a reply opens that page from the Node.

Message numbers (`msg#18`), context block numbers (`B#2`) and Task IDs in a reply are links too: select one to go to that message, that part of the history or that Task. With a Session ID in front, as in `review/main msg#18`, the link goes to that Session. Numbers inside code blocks don't become links.

When you expand a tool call, a long result shows only its start and end, and a long file, argument or diff only its start. **Show all** opens the rest in place, and **Collapse** shortens it again. **Find in chat** also searches the part that isn't shown.

The Session options menu also shows or hides inter-agent messages, the agent's commentary, usage badges and the turn scrollbar, and switches to full width. On a desktop in Full mode it also opens the Session panel.

## Images and files in the conversation

Images that the agent reads, captures or generates appear as a row of thumbnails, even while the tool call or activity summary is collapsed. Select one to see the original at full size. When they don't all fit, **+2** or a similar button at the end of the row opens the rest.

Files the agent sends are at the end of its reply, where you can open or download them. If the agent wrote a caption, it appears beside the file, and under the title when you open it. To get one, ask for it: *"Send me the chart with a short caption."* **Show more** opens a long caption.

## Running commands and child Sessions

In Full mode, a line under the status at the end of the conversation counts the commands and child Sessions that are still running, such as "1 command · 2 child sessions running". Members don't see it.

- Select the commands to see what each one is, where it runs and for how long. **Stop** ends one, if its Node supports that.
- On a desktop, select the child Sessions to open **Child sessions** in the Session panel. It lists the Sessions below this one at every level: running, waiting and failed ones first, the others under **Finished**. Select one to open it.

## Quote a message

Select text in the conversation and choose **Quote**, or choose **Quote message** in a message's actions. The quote appears as a chip in the message box, and you can add several. After sending, select a quote to go back to its source. The agent sees which message each quote came from.

## Comment on a document

When an agent has written a document, you can mark what should change right in it:

1. Open the file from a reply, from the list of changed files or from the Session panel.
2. Select some text and choose **Comment**, or choose **Comment** at the top and then select a paragraph. On an image, select a spot or drag an area.
3. Write what should change and choose **Add**. Repeat for other places.
4. Choose **Send**. The Session gets all your comments in one message, each with the text it is about. With **Send to**, you can choose another Session.

If you close the document first, the comments wait in the message box and go with your next message. If the file changes meanwhile, Foxwarm offers the new version and tells you which comments no longer match the text. You can comment on a [Session brief](#session-brief) the same way. To comment on a file you have open in Code, choose **Open in Viewer** in its menu.

## Session brief

A brief is a page the agent keeps beside a longer piece of work: what is in progress, what needs your decision and what comes next. Sessions have none until you ask for one:

```text
Keep a brief for this release: open decisions, a checklist and what comes next.
```

On a desktop in Full mode, the brief appears at the top of the Session panel, which opens with **Show session panel** on the right of that Session's header. On a phone, open the Session options menu (⋮) and choose **Brief**. It updates as the agent edits it, and marks what changed since you last looked. Choose **Open in pane** in the Session panel to read it in a tab of its own. To change it, tell the agent. The page is an ordinary Markdown file in the Agent's folder; `/session brief` shows which file is in use, and `/session brief --clear` removes the brief from the Session and keeps the file.

## Live calls

In a live call you talk with a Session. A voice model listens and speaks; when you ask for work, it passes your words to the Session, which does the work with its usual model and tools. Requests and results stay in the chat. You can also share your screen or camera, and the Session can save a frame to the chat when it needs one.

Calls are off until an administrator adds a separate connection to `models.yaml`:

```yaml
live:
  baseUrl: https://api.openai.com/v1
  apiKey: ${secret:openai-live}
```

The service must offer the `gpt-live-1.2` model. Then choose **Live call** (the phone icon) in the message box and confirm. The voice service receives your audio, any video you share, the Session's name, brief and current activity, and recent chat messages. It bills by call time, separately from the Session's model.

The browser needs microphone access, which it grants only on HTTPS or `localhost`. If a call can't connect through your network, add STUN or TURN servers under `live.iceServers`. Calls are available to administrators on self-hosted servers, not to guests or members.

## Long conversations

When older parts of a Session are [compacted](/docs/history-search/), the Detailed and Grouped views show them as context blocks at the top of the timeline. Expand a block to read its summary; the original messages remain in the archive, and the agent can recall them. The Conversation view doesn't show these blocks.

Use **Find in chat** in the Session options menu to search the current conversation. In a long Session it searches the loaded messages first; choose **Search the whole session** to cover the rest, without semantic search. Use **Search** in the sidebar to find Sessions across the instance; searching inside messages there needs [semantic search](/docs/history-search/#enable-semantic-search).

## Delete messages

An administrator can remove messages from what the model sees, for example a long output that leads it astray:

1. In Full mode, open the Session options menu and choose **Advanced › Delete messages…**. The conversation switches to the Detailed view.
2. Select the messages. Hold <kbd>Shift</kbd> to select a range, or choose **Select all after** to add everything after the first one you selected. A tool call and its result are always selected together.
3. Choose **Delete…** and confirm. If the Session is running, wait until it stops.

The originals stay in the archive, but you can't put them back into the conversation. Sessions that use an [external runtime](#switch-a-sessions-runtime) don't have this option.

## Get notified when the page is closed

Foxwarm can notify a phone or computer about questions, approvals and finished work, even when the page is closed. Set this up on each device:

1. Open Foxwarm over HTTPS. On an iPhone or iPad, add it to the Home Screen first and open it from there.
2. Open **Management › Notifications** (**Settings › Notifications** in Simple mode; members find it in their menu) and choose **Enable push notifications**.
3. Choose which Sessions may notify you about questions and approvals, and whether to **Notify me when work I started here is done**. **Send test notification** checks that it works.

Notifications travel through your browser's push service and show only the Session name. **Show content previews** adds a short excerpt of the question or reply. Selecting a notification opens the conversation; you decide there, not in the notification. **My devices** lists your devices, and you can remove one.

## Switch a Session's runtime

If Claude Code or another external agent is set up on your server, a Session can move between it and Foxwarm's own model loop. Open the model picker in the message box, choose **Runtime: …** at the bottom and pick the other one. The dialog shows how much of the conversation carries over. The change takes effect with your next message.

Only an administrator can switch, and only while the Session is idle. With an external runtime the Session can't use `wait` or `run_script`, and Foxwarm can't compact or fork it. To set one up, see [Claude Code](https://github.com/550W-HOST/foxwarm/blob/main/docs/claude-code-sessions.md) or [other agents](https://github.com/550W-HOST/foxwarm/blob/main/docs/acp-sessions.md).

## Terminal and code

**Terminal panel** in the status bar opens a real shell below the tabs, on `master` or another Node that supports terminals. The **Nodes** button in the sidebar lists running terminals and can open a Node's terminal in a new browser tab. Terminals run with your administrator access, not through an agent's tool rules.

**Code** opens a VS Code–based editor for files on the Foxwarm server or a Node. Select the Node in the Session header to open it in the Session's working directory, or use the Code button on a Node's row in the sidebar's **Nodes** menu or in **Management › Nodes**. You can also open files the agent touched straight from its tool results. Server installations need an optional download for it; see [optional components](/docs/installing/#optional-components).

## See where time went

Open **Management › Timeline** and choose **Waterfall**. It draws every model call and tool call as a bar on a shared time axis, with child Sessions under their parents, and shows time, tokens and estimated cost. Long idle stretches are folded. Select a row for details; zoom with <kbd>Ctrl</kbd> and the mouse wheel. **Columns** shows the same activity as text, one column per Session.

## Management Center

**Manage** at the top of the sidebar opens the Management Center. Its sections are grouped as follows; **Search here** finds a section or setting by name.

| Group | Sections |
| --- | --- |
| Runtime | **Overview** (what Foxwarm is doing now; waits with no activity for three days are left out), **Sessions** (including archived ones), **Session tasks**, **Proposals** |
| Resources | **Agents** (workspaces, memory, skills and rules), **Nodes**, **Models** |
| Connections and automation | **Channels**, **MCP**, **Timers**, and **Webhooks** once one is configured |
| Monitoring | **Timeline** (each Session's model and tool calls), **Usage** (requests, tokens and estimated cost), **Activity** (tool calls), **Logs** |
| Security | **Tool authorization**, **Secrets** |
| Instance | **Agent transfers**, **Config file** (`state/config.yaml`) |
| Preferences | **Appearance** (theme, language, instance name), **Notifications** |

**Logs** switches between the **Server** log and the log of **This browser**, which you can download as a text file when reporting a WebUI problem. Members and simple mode find **Download browser log** in their menu.

**Models** edits `state/models.yaml`; see [Set up your first model](/docs/model-setup/#change-models-later). **Channels** adds and checks chat connections; see [Channels](/docs/channels/). **Config file** edits the application configuration directly. Saving it refreshes Channels and access identities right away; startup settings such as the HTTP port, Node providers and semantic search need a restart. See the [FAQ](/docs/faq/#i-saved-the-config-file-do-i-need-to-restart).

To see what an Agent remembers, open **Agents**, select the Agent and choose **Prompt**. It lists the framework prompt, instance additions and the Agent's memory files; select a file to view it, then **Open in Code** to edit it. See [Agent memory](/docs/agents-sessions-memory/#agent-memory).

In **Appearance**, one theme covers light and dark. To choose one for each, check **Use different themes for light and dark**. Themes are saved in each browser; a new browser starts with the Foxwarm theme.

## Sharing an instance

The sign-in token gives full administrator access. To let someone else use your instance, give them a separate identity instead: a guest can chat in the Sessions you choose, and a [member](/docs/access-control/#members) can work in whole Agents. See [scoped WebUI access](/docs/access-control/#scoped-webui-access). In a shared Session, each person's messages show their name.
