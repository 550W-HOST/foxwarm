---
title: Agents, Sessions, and memory
description: Give an agent lasting instructions and knowledge, organize its conversations, and understand where context lives.
---

An **Agent** keeps what should last: instructions, project knowledge, Skills, rules and a default Node. Its **Sessions** are the individual conversations and tasks. Most people start with the built-in `main` Agent and add more when a role or project needs its own memory or permissions.

## Agent memory

Each Agent has a memory directory:

```text
agents/<agent>/memory/
```

Every Markdown file directly in this directory is added to the prompt of the Agent's Sessions. Use it for things that should hold across conversations: preferences, conventions, project facts, confirmed decisions. Common file names are `MEMORY.md`, `SOUL.md` (personality and working style) and `USER.md` (about you), but other `.md` names work too. Only `00_SYSTEM.md` and `ONBOOT.md` are reserved and not added to the prompt.

To see them in the WebUI, switch to Full mode, open **Management › Agents**, select the Agent and choose **Prompt**. It lists everything the Agent's Sessions receive in order: the Foxwarm framework prompt, your instance additions (`agents/00_SYSTEM.local.md`), memory inherited from other Agents and the Agent's own memory files. Select a memory file to view it. Editing a file or opening the folder uses Code, which on a server installation needs an [optional download](/docs/installing/#optional-components).

You can edit these files yourself or ask the agent to; it has dedicated memory tools. To find out what it remembers about something, or to change or remove an entry, you can also simply ask it. Keep routine progress in the conversation rather than in memory. Long conversations are [compacted and remain recallable](/docs/history-search/), so memory does not need to be a log.

A file can apply to only some Sessions with frontmatter:

```markdown
---
include-session: ['main/*']
exclude-session: main/experiments
---
Only for main Sessions, except the experiments thread.
```

Patterns match full Session IDs; `exclude-session` wins.

`agents/00_SYSTEM.local.md` is added to the prompt of every Agent, after Foxwarm's own framework prompt. Put instructions for all agents of the instance there, not in a single Agent's memory.

### Sharing memory between Agents

An Agent can **inherit** another Agent's memory, for example a `reviewer` that inherits `main` so both share the same project knowledge:

```text
/agent inherit reviewer main
```

Inheritance combines memory and lets the Agent use the other Agent's Skills. It does not grant permissions and it is unrelated to which Session reports to which.

### When changes take effect

New Sessions, and existing Sessions at their next normal refresh, pick up memory changes. To apply a change to an existing Session right away, for example after editing memory from another Session:

```text
/session refresh-snapshot [session-id]
```

## Proposals

A review looks through a Session's work for lessons worth keeping and turns them into proposals: suggested changes to memory or Skills. Nothing changes until an administrator accepts one. Proposals are in Full mode, under **Proposals** at the top of the sidebar.

### Start a review

Review is off for each Agent until you turn it on: open **Proposals**, choose **Review settings**, select the Agent and turn on **Review**. Then:

- **Review a Session:** open the Session's menu in the sidebar and choose **Review recent work**. It covers what has happened since the last review. In the conversation, `/review` does the same, and `/review msg#20-60` reviews only those messages. A review makes model requests with the Session's model.
- **Review facts across Sessions:** turn on **Weekly fact promotion** in **Review settings**, or choose **Run fact promotion now**. It looks at facts recorded when conversations were compacted, in this Agent and the Agents it shares memory with.

### What a proposal is based on

Each proposal from a Session review says why it was made, and links to the messages behind it:

- **Happened more than once:** the same thing came up repeatedly.
- **Stated by the user:** you said that something should hold from now on. Your words are quoted.
- **Existing text is wrong:** memory or a Skill says something that turned out to be incorrect.

### See how a review went

Choose **View process** in the bar above the reviewed conversation, or under **Recent runs** in **Review settings**. You see what the model was given, what it read and its answer, also while the review is still running. For fact promotion, you can also open the Agent's `fact-review` Session and select a run.

### Accept or reject

Open a proposal to compare the change with the current file:

- **Accept** applies it. **Edit and accept** lets you change the text first. Sessions pick up changed memory as described in [When changes take effect](#when-changes-take-effect).
- **Reject** discards it. Later reviews see the reason if you give one.
- **Suggested tasks** are about something a review can't change itself, such as a project file. **Hand off as a task** gives one to a Session, which decides what to do.

## Sessions

A **Session** is one conversation of an Agent. It has its own history, message queue, model choice and current [Node](/docs/nodes/). One Agent can have a main Session plus separate threads for reviews, experiments or recurring jobs, all sharing the Agent's memory.

Common commands:

| Command | Effect |
| --- | --- |
| `/session list` | List Sessions |
| `/session new` | Start a new Session in the current Agent |
| `/session fork [suffix]` | Start a new Session with the current visible context. Its ID is the current ID plus `_<suffix>`; a fork of a main Session uses the suffix as its name instead, so `review/main` gives `review/<suffix>`. Without a suffix it is `fork`, numbered if that is taken. The suffix uses only ASCII letters, digits, `_` and `-`. To give the fork a display name, open it and use `/session rename` |
| `/session rename <name>` | Change the display name |
| `/session move --new-session-id <new-id>` | Rename the Session ID; add `--new-agent-name <agent>` to move it to another Agent |
| `/session set-parent <parent-id>` / `/session clear-parent` | Change where a Session sits in the tree |
| `/session archive` / `/session unarchive` | Hide or restore a finished Session; data is kept. The WebUI can also do [several at once](#choose-an-agent-or-a-session) |
| `/session delete <id>` | Delete a Session |
| `/model [name\|default]` | Show or change the Session's model |
| `/node list` / `/node select <node-id>` | Show the Nodes or change the Session's current Node |

Session IDs use ASCII letters, digits, `_` and `-`. Display names can be anything.

In the WebUI, `/session new`, `/session create` and `/session fork --attach` open the new Session in a tab. In Simple mode the view switches to it only when it is a topic.

To start a Session in a particular directory, choose the arrow next to **New session** (**+**) in the sidebar and fill in **Working directory** under **More options**. The field starts with the Agent's default directory when the Agent has one; otherwise, left empty, the Session starts in its Node's default directory. To change it later, select the directory in the Session header. Switching the Session to another Node resets it to that Node's default directory.

## Choose an Agent or a Session

- **New Session:** same project knowledge and rules, separate conversation.
- **Fork:** a new thread that starts from what the current one can see.
- **New Agent:** separate memory, workspace, rules, default Node or role.
- **Archive:** finished work you want out of the list but not deleted.

In the WebUI, archived Sessions are under **Archived** in **Management › Sessions**, where you can **Unarchive** them one by one. To handle several at once, choose **Select** (on a phone, press and hold a Session), check the Sessions, then archive or unarchive them.

## Create an Agent

In **Management › Agents**, choose **New agent**. Start from a template, or choose **Blank agent** and set everything yourself.

### Start from a template

- **Project lead**: The one you talk to. It splits up the work, hands it to helpers, checks the results and reports back. When the work calls for it, it suggests adding Agents, such as one that does the work, one for shared memory, or ones for product and testing, and creates them once you agree. It has no extra limits: asking you first is an instruction in its prompt, and permissions don't enforce it. The Agents that do the work can have limits.
- **Weekly check**: Checks one machine's disks, services, backups and updates.
- **Channel assistant**: Answers other people's questions in a chat app.
- **Topic watch**: Searches for what you follow and reports only what's new.

Each template shows a sample result, what the Agent does first, its permissions and anything it still needs, such as a separate Node (another machine) or a chat channel. Choose **Use this template**, answer two or three questions and create the Agent.

- Project lead needs only the project's name. Choose the project folder and it looks through the files there first to understand the project; leave it empty if there is no folder yet, and it talks the project over with you first.
- With more than one Node available, the form asks for the **Node**, the machine the Agent works on.
- Weekly check can look at another Node, or at `master`, the machine Foxwarm is installed on, if you select **Check this machine**. It can then run any command there. Channel assistant needs a separate Node.
- **Permissions** says in a line what the Agent can do. Choose **Change** to pick others.
- The display name, Agent ID and prompt are already filled in. Open **More settings** to change them.

The first message is then ready in the message box. Change it if you like; the Agent starts working once you send it. If the template has a schedule, it runs by itself only when you select it. Topic watch can run on a schedule once the default model can search the web.

To reuse a setup of your own, ask an agent to write a template for it. Your templates appear below the built-in ones.

### Set it up yourself

Besides its ID, name and default Node, you can choose:

- **Memory:** **Start empty**; **Copy once**, which copies another Agent's memory as it is now and keeps later changes on either side separate; or **Share**, which keeps reading that Agent's memory and using its Skills, including later changes.
- **Skills:** copy chosen Skills from another Agent. Copies don't change when the originals do. Built-in and shared Skills are always available.
- **Permissions:** **No extra limits**; **Read-only**, which reads files and changes nothing, and also works on `master`; **Restricted worker**, for delegated work; **Chat assistant**, for talking with other people; **Same as an agent…**, which copies that Agent's current rules; or **Custom**, to write the rules after it is created. The presets list what the Agent can and can't do.

Copying permissions copies only that Agent's own rules. The rules of its creators, and instance rules that name it, are not copied; the dialog tells you which ones apply. To change the permissions of an existing Agent, open its **Settings**.

## Agents that create Agents

An agent can create another Agent, for example a helper that should only work on one build server. Foxwarm records the creator. The new Agent's [rules](/docs/access-control/#rules-for-each-agent) apply on top of its creator's, and its creator's on top of theirs, so every call has to pass the rules of each Agent above. A creator can change the new Agent's rules, and the new Agent can restrict itself further; an Agent that can change the instance rules can change any Agent's rules, and by default every Agent can. Before creating a restricted helper, see [Keep a restricted Agent restricted](/docs/access-control/#keep-a-restricted-agent-restricted).

An Agent can also have a **default Node**, where its new Sessions start. This only chooses placement; whether the Agent may use that Node is decided by its rules.

A created Agent can inherit memory only from its own creators. Agents with created Agents below them cannot be deleted until those are removed.

You can ask an agent to set this up in plain language:

```text
Create an agent called ci-runner that can only run commands on build-box and report back to this session.
```

The agent uses its `create_agent` tool with suitable rules and default Node.

For one-off delegated work, an agent can also create a **temporary Agent** together with a child Session, so that the work has its own memory and permissions. Once its Tasks have ended and its Sessions are idle, those Sessions are archived automatically. Temporary Agents aren't deleted automatically: **Management › Agents** collects them under **Finished temporary agents**, where **Clean up…** deletes them together.

See [Delegate work](/docs/delegation/) for how Sessions in different Agents work together, and [Access control](/docs/access-control/) for the rule format.

## Export an Agent

To keep a copy of an Agent with its Sessions and files, or to move it to a new installation, export it from **Management › Agent transfers**. See [Export and convert an Agent](/docs/agent-transfers/).

## Where context lives

| Context | Use it for | Where it lives |
| --- | --- | --- |
| Agent memory | Long-lived instructions and knowledge | `agents/<agent>/memory/` |
| Session history | The current conversation and tool results | The Session timeline |
| Archive and recall | Earlier messages behind compacted summaries | Recall tools and expandable context blocks |
| Semantic search | Finding earlier context by topic | Optional [history search](/docs/history-search/) |
