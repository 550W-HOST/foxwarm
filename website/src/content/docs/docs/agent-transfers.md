---
title: Export and convert an Agent
description: Export one Agent with its Sessions, history and files as a .fwagent file, as a backup or to move it, and turn the file into a new installation.
---

You can export one Agent, with its Sessions, conversation history, Tasks, timers and files, as a single `.fwagent` file. Use it to keep a copy of an Agent, or to move it to a new installation with `foxwarm agent convert`.

## Export an Agent

In Full mode, open **Management › Agent transfers**. Under **Export an Agent**, choose the Agent and an **Export type**:

- **Migrate** is for moving the Agent elsewhere. After the export the Agent stays **frozen** here: its Sessions don't start new work and you can't send them messages, until you unfreeze it.
- **Backup** is for keeping a copy. The Agent is unfrozen again as soon as the file is ready.

Choose **Export**. While Foxwarm writes the file the Agent is frozen in both cases, so export while it is idle. Work in progress has to finish first; if a Session is busy, the export reports which one, and you can retry once it has settled. Timers that fire and notifications that arrive during the freeze can be missed.

When the file is ready, choose **Download**. An interrupted download can be resumed; the browser continues where it stopped. The transfer card shows what the file contains and what was left out.

A frozen Agent shows a snowflake or a **Frozen** label wherever Agents are listed. **Unfreeze** in Management › Agent transfers, Management › Agents or above the message box makes it usable again. If you have already set the Agent up elsewhere, the two copies change separately from then on.

## What the file contains

The file carries the Agent's files and memory, its Sessions (including archived and child Sessions) with their history and archive, Tasks with their notes, and timers, which arrive paused.

It does not carry:

- secrets or other credentials. The secret store isn't exported; the file lists the names of the secrets the Agent depends on, so you can add them again on the target;
- installation settings such as models, Channels, Nodes, access identities and usage records;
- shared skills and memory inherited from other Agents.

:::caution
Conversation history is exported as it is. Passwords, API keys or tokens that ever appeared in a conversation are in the file. Keep it as safe as those credentials.
:::

## Turn a file into a new installation

`foxwarm agent convert` turns a `.fwagent` file into the data directory of a new Foxwarm installation that contains that Agent:

```bash
foxwarm agent convert --input main.fwagent --out ./new-foxwarm-data [--import-as NAME]
```

In a release installation, the command is the server program in the program directory: run `./foxwarm/runtime/current/Foxwarm agent convert …` on Linux and macOS, or `.\foxwarm\runtime\current\Foxwarm.exe agent convert …` on Windows. Use a release at least as new as the one that exported the file.

- `--out` must be a new directory whose parent already exists.
- `--import-as NAME` gives the Agent a new name.
- The command writes a report next to the output, `<out>.report.json`, with the counts of what was converted, what was left out, the Agent's dependencies, the names of omitted secrets and every renamed identity.
- Exit codes: `0` converted, `1` failed, `2` usage error.

Before starting the new installation, read the report and review the Agent's memory, skills and rules. Then point the installer at the new directory, so it adds the usual configuration and sign-in token:

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash -s -- --data-dir "$PWD/new-foxwarm-data"
```

Set up models and credentials there, as for any [new installation](/docs/model-setup/). The first start may also add the built-in `main` Agent.

A Foxwarm you host yourself can't import a `.fwagent` file while running; convert it into a new installation to bring an exported Agent back. In a hosted space, if **Management › Agent transfers** shows **Import an Agent**, you can upload the file there and review its contents before confirming the import.
