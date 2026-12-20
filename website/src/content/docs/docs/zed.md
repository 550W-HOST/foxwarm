---
title: Use Foxwarm in Zed
description: Connect Zed to your self-hosted Foxwarm over ACP, let an Agent work on the open project, and continue the same Session in the WebUI.
---

Foxwarm can act as an [Agent Client Protocol](https://agentclientprotocol.com/) (ACP) agent. In Zed you then talk to one of your own Foxwarm Agents, with its models, memory, Skills, child Sessions and remote Nodes. While the editor is connected, the computer it runs on becomes a temporary Node for the project, so the Agent reads, edits and runs commands in your project folder. The conversation is an ordinary Foxwarm Session: close the editor and continue it in the WebUI or on your phone.

```text
Zed
 │ ACP over stdio
Foxwarm.CliNode acp: temporary Node on the editor's computer
 │ WebSocket
Foxwarm server: Agent, Session, models and memory
```

Zed starts `Foxwarm.CliNode acp` as an external agent. The program connects to your server with a dedicated editor identity and makes the project available to that Session while it runs.

## Before you start

- A self-hosted Foxwarm server. [Foxwarm Cloud](/docs/cloud/) does not accept editor connections yet.
- The server's address as the editor's computer reaches it. Use HTTPS; plain HTTP works only for a server on the same computer (`localhost`).
- The native CLI client on the editor's computer: the `native-cli-node-*` package for Linux x64, macOS on Apple Silicon or Windows x64 from the [release](https://github.com/550W-HOST/foxwarm/releases/latest). It needs no runtime. The Node.js client has no `acp` command. If you already run a native CLI Node from the same release on that computer, you can use its program.
- Zed with external agent support.

## 1. Add an editor identity

Each editor computer gets its own identity, so you can revoke one without touching the others. Add it to `state/config.yaml`:

```yaml
access:
  identities:
    laptop-zed:
      token: REPLACE_WITH_A_LONG_PRIVATE_TOKEN
      surfaces:
        acp:
          agents: [main]
          grantId: laptop-zed-2026-12
```

- **token**: a long random value, for example from `openssl rand -hex 32`. It must differ from every other identity, the WebUI token and Node pairing tokens.
- **acp**: the identity's only surface. An editor identity cannot also sign in to the WebUI or call `/mcp`.
- **agents**: the exact Agent IDs the editor may start Sessions in. Whoever holds this token can steer those Agents, including their tools, memory, Skills and other Nodes, so list only Agents you are comfortable handing to the editor.
- **grantId**: any unique string naming this enrollment. Sessions created from the editor belong to it. Replacing the token under the same `grantId` keeps them reachable from the editor; a new `grantId` starts with none. Use a new `grantId` whenever the identity moves to another computer.

Save the change in **Management › Config file** to apply it without a restart, or edit the file and restart Foxwarm. An agent cannot add or change editor identities through its config tool; you do this as administrator.

## 2. Log in on the editor's computer

Run `acp login` with the address you use for the WebUI, including any deployment prefix:

```sh
~/foxwarm-cli/Foxwarm.CliNode acp login --profile home --url https://foxwarm.example.com/
```

On Windows, run `Foxwarm.CliNode.exe` the same way. The command asks for the token without echoing it, checks it against the server, and saves the address and token as a profile in your user data directory (`Foxwarm/acp/profile-home.json`), readable only by your account. Without `--profile`, the profile is called `default`.

Behind a reverse proxy, the editor connects to `acp_ws` under the same prefix, for example `https://your-host.example/foxwarm/acp_ws`. It needs WebSocket forwarding, like the WebUI.

To replace the token, run `acp login` again. Editors already connected with that profile disconnect; reload them to reconnect.

## 3. Add Foxwarm to Zed

Add an entry under `agent_servers` in Zed's `settings.json`:

```json
{
  "agent_servers": {
    "Foxwarm": {
      "type": "custom",
      "command": "/home/you/foxwarm-cli/Foxwarm.CliNode",
      "args": ["acp", "--profile", "home", "--agent", "main", "--live-updates"]
    }
  }
}
```

Use the full path to the program; on Windows, write it as `"C:\\Tools\\foxwarm-cli\\Foxwarm.CliNode.exe"`.

- `--profile`: the profile saved by `acp login`. Default `default`.
- `--agent`: the Agent for new Sessions. It must be listed in the identity's `agents`. Default `main`.
- `--live-updates`: show work that continues after the editor's turn has ended, such as finished background commands, child Session reports and replies sent from the WebUI, as it happens. Without it, Zed shows that work the next time it opens the Session. Recommended for Zed.

To work with several Agents, add one entry per Agent. Then open a project, start a new Foxwarm thread in the Agent Panel and send a message. Each new thread creates a Session in the Agent, with the project folder as its working directory. Zed can list and reopen the Sessions created with this identity.

## Disconnect and revoke

- **Quit Zed** to end the connection. The temporary Node goes offline and the editor's MCP servers stop. Closing a single thread does not always end the connection.
- **`Foxwarm.CliNode acp disconnect --profile home`** ends every connection of that profile on this computer, for example when you leave a Session open but want the Agent off your machine. Use **Reload Agent** in Zed to connect again.
- **Revoke** by removing the identity, or changing its token, in the configuration and saving it. Its connections end at once, and pending approvals for calls on that computer are cancelled. The Sessions stay in Foxwarm and nothing that already ran is undone. Delete the profile file if the computer is no longer yours.

## How work behaves

### Where tools run

The temporary Node is named `acp-workspace/…` and offers `read`, `write`, `edit` and `exec`. The project folder is the starting directory and the base for relative paths; a command's own `cd` or working directory applies to that command only. The Agent reads files from disk, so save your changes before asking about them. Files you mention in a prompt arrive as references that the Agent reads from disk.

The Agent can still switch to or target other Nodes, such as a build server. Child Sessions start on their parent's current Node, so they can work in the project too. If you or the Agent switch the Session to another Node, you can switch back while the editor is connected, and reopening the Session in Zed selects the project again.

### Approvals

A new installation runs tools without asking. To approve calls in the editor, add an `ask` rule that names the editor identity as an approver:

```yaml
version: 1
defaultAction: allow
rules:
  - id: confirm-editor-changes
    tool: { source: node, name: [write, edit, exec] }
    node: { provider: acp-workspace }
    action: ask
    reason: Changes on the editor's computer
    approval:
      approvers: [laptop-zed]
```

`node: { provider: acp-workspace }` matches the temporary Node of every editor project. The request appears in Zed with **Allow once** and **Reject once**, and at the same time in the WebUI; the first answer counts. If a rule that asks does not name the editor identity, or the request is too large to show safely, it waits in the WebUI only. See [Ask before a tool runs](/docs/access-control/#ask-before-a-tool-runs).

### MCP servers from the editor

Local MCP servers configured in Zed (`context_servers` entries with a `command`) start on the editor's computer, in the project folder, when a thread opens. Their commands, arguments and environment stay on that computer; Foxwarm receives only the tool list and results. The Agent finds the tools with tool search under the name `mcp:editor-<server>/<tool>`, and the usual tool rules apply, for example `tool: { source: mcp, server: editor-github }`. A server whose name collides with one configured on Foxwarm is refused. Remote MCP servers configured by URL are not passed to Foxwarm.

### Questions

When the Agent asks a question, Zed shows it as text with its options. Answer in the thread or in the WebUI. Questions that ask for a secret are answered only in the WebUI.

### Stop

Stop in Zed ends the stretch of work your prompt started. If messages sent from the WebUI joined that work, they stop with it. Background commands, child Sessions and later work, such as a timer or a wake-up after waiting, keep running. If the Session is already busy with work started elsewhere, Zed reports that it is busy; inspect or stop that work in the WebUI.

### Waiting

When the Agent waits for a background command or a child Session, the editor's turn ends and the input box is free again. With `--live-updates`, the later results appear in the same thread when the Agent continues.

### Reload

**Reload Agent** restarts the program and reopens the thread with its complete visible history: messages, tool cards and compaction markers. Nothing is run again and earlier approvals are not asked again. If you delete messages or clear the Session in the WebUI, the editor asks you to reload. A Session is open in one editor at a time; another editor is told to disconnect the first.

### Continue elsewhere

The Session belongs to the Agent like any other. Open it from the WebUI or your phone at any time, also while the editor is connected. After the editor disconnects, the Session's Node stays the now offline project Node, so tool calls there fail. Select another Node to keep using tools, or reopen the Session in Zed. Commands still running there when the editor disconnects are stopped where possible, and the Agent is told that their result is lost. A write that was in flight is reported as possibly applied.

## Permissions

The temporary Node has the same access as the [Foxwarm Node app](/docs/nodes/#client-choices): it runs as your logged-in user, with full access to everything that account can read, write and run. The project folder is only where work starts; paths outside it and symbolic links work as usual.

Only the Session bound to the editor and its descendants can use it: child Sessions, and forks, including forks made in the WebUI. It does not matter what started their turn (a prompt from the editor, a message in the WebUI, a timer or a wake-up). Access ends when the editor disconnects. Other Sessions, even of the same Agent, cannot see or select it, and neither can external MCP clients or Code and Terminal.

This scope follows the Session tree as it is now. A Session moved under the bound Session, or created with it as parent, gains access; one moved out loses it. The tree limits which Sessions use the computer; it is not isolation. An Agent that may change Session parents can bring a Session into the tree, much as any unrestricted Agent on the instance can already use a paired Node app.

The real boundary is the Agent's [tool rules](/docs/access-control/). A few choices that help:

- Point the editor at an Agent made for this work, and keep the identity's `agents` list short.
- Ask before `write`, `edit` and `exec` on `acp-workspace` Nodes, as in the rule above, if you want to watch each change.
- If the Agent should work only on your computer, deny its other Nodes and the Session-management tools it does not need.
- Choose the OS account that runs Zed accordingly. For isolation, run the editor in a separate account, container or virtual machine.

## Current limitations

- ACP v1 only, tested with Zed. Other ACP v1 clients use the same command; their behavior may differ.
- Self-hosted servers only; Foxwarm Cloud is not supported yet.
- No forms: questions arrive as text. No model selection in the editor; change the Session's model in the WebUI. No usage display.
- Child Sessions appear as tool activity in the parent thread, not as separate threads.
- Prompts carry text and file references; images are not sent.
- The temporary Node offers only `read`, `write`, `edit` and `exec`. Terminals, the browser, Node previews, file copies and `secretEnv` are unavailable there.
- Only the first folder of a multi-folder Zed workspace becomes the project.
- Identities are configured by hand. A pairing flow is planned.
