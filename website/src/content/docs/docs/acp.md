---
title: Use Foxwarm in your editor (ACP)
description: Connect an editor that supports ACP to your self-hosted Foxwarm, let an Agent work on the open project, and continue the same Session in the WebUI.
---

Foxwarm can act as an [Agent Client Protocol](https://agentclientprotocol.com/) (ACP) agent. In an editor that supports ACP you then talk to one of your own Foxwarm Agents, with its models, memory, Skills, child Sessions and remote Nodes. While the editor is connected, the computer it runs on becomes a temporary Node for the project, so the Agent reads, edits and runs commands in your project folder. The conversation is an ordinary Foxwarm Session: close the editor and continue it in the WebUI or on your phone.

JetBrains IDEs, Neovim, Emacs and Zed can all use ACP agents, some of them through a plugin. See the [official list of clients](https://agentclientprotocol.com/get-started/clients) for others and for what to install.

:::note
Only Zed has been tested end to end so far. Other ACP clients connect with the same command, but may behave differently.
:::

```text
Editor (ACP client)
 │ ACP over stdio
Foxwarm.CliNode acp: temporary Node on the editor's computer
 │ WebSocket
Foxwarm server: Agent, Session, models and memory
```

The editor starts `Foxwarm.CliNode acp` as an external agent. The program connects to your server with a dedicated editor identity and makes the project available to that Session while it runs.

## Before you start

- A self-hosted Foxwarm server. [Foxwarm Cloud](/docs/cloud/) does not accept editor connections yet.
- The server's address as the editor's computer reaches it. Use HTTPS; plain HTTP works only for a server on the same computer (`localhost`).
- The native CLI client on the editor's computer: the `native-cli-node-*` package for Linux x64, macOS on Apple Silicon or Windows x64 from the [release](https://github.com/550W-HOST/foxwarm/releases/latest). It needs no runtime. The Node.js client has no `acp` command. If you already run a native CLI Node from the same release on that computer, you can use its program.
- An editor, or an editor plugin, that supports ACP and lets you add a custom agent.

## 1. Pair the editor

Pair each editor computer separately, so you can revoke one without touching the others.

1. On the editor's computer, run `acp pair` with the address you use for the WebUI, including any deployment prefix:

   ```sh
   ~/foxwarm-cli/Foxwarm.CliNode acp pair --profile home --url https://foxwarm.example.com/
   ```

   On Windows, run `Foxwarm.CliNode.exe` the same way. The terminal shows the computer's name and a six-digit pairing code, valid for five minutes.
2. As an administrator, open **Management › Nodes** in the WebUI. Find the request under **Editor pairing** and check the device name and the code.
3. Choose the Agents in which the editor may create Sessions. The editor can steer those Agents, including their tools, memory, Skills and other Nodes, so choose only Agents you are comfortable handing to it.
4. If you want, check **Change models** (the editor may change a Session's model and reasoning effort) and **View usage** (the editor may show a Session's context usage and limit). Then choose **Approve**.

The address and token are then saved as a profile in your user data directory (`Foxwarm/acp/profile-home.json`), readable only by your account. Without `--profile`, the profile is called `default`.

Behind a reverse proxy, pairing uses `acp_pair` and the connection uses `acp_ws`, both under the same prefix, for example `https://your-host.example/foxwarm/acp_ws`. They need WebSocket forwarding, like the WebUI.

To replace the token, run `acp rotate --profile home` and approve the request in the same place. The Agents, permissions and existing Sessions stay the same, and the old token stops working at once. Restart the agent in the editor to connect with the new one.

## 2. Add an identity by hand (optional)

Skip this step if you paired the editor. To manage the token yourself, add an identity to `state/config.yaml`:

```yaml
access:
  identities:
    laptop-editor:
      token: REPLACE_WITH_A_LONG_PRIVATE_TOKEN
      surfaces:
        acp:
          agents: [main]
          grantId: laptop-editor-2026-12
```

- **token**: a long random value, for example from `openssl rand -hex 32`. It must differ from every other identity, the WebUI token and Node pairing tokens.
- **acp**: the identity's only surface. An editor identity cannot also sign in to the WebUI or call `/mcp`.
- **agents**: the exact Agent IDs the editor may start Sessions in. Whoever holds this token can steer those Agents, including their tools, memory, Skills and other Nodes, so list only Agents you are comfortable handing to the editor.
- **modelSelection** and **usage** (optional, `false` by default): set to `true` to let the editor change models or show context usage.
- **grantId**: any unique string naming this enrollment. Sessions created from the editor belong to it. Replacing the token under the same `grantId` keeps them reachable from the editor; a new `grantId` starts with none. Use a new `grantId` whenever the identity moves to another computer.

Save the change in **Management › Config file** to apply it without a restart, or edit the file and restart Foxwarm. An agent cannot add or change editor identities through its config tool; you do this as administrator.

Then log in on the editor's computer:

```sh
~/foxwarm-cli/Foxwarm.CliNode acp login --profile home --url https://foxwarm.example.com/
```

The command asks for the token without echoing it, checks it against the server and saves the profile. After you change the token in the configuration, run `acp login` again.

## 3. Add Foxwarm to your editor

In the editor's settings for custom or external agents, add an agent with this program and these arguments:

- **Command:** the full path to the program, for example `/home/you/foxwarm-cli/Foxwarm.CliNode`, or `C:\Tools\foxwarm-cli\Foxwarm.CliNode.exe` on Windows.
- **Arguments:** `acp --profile home --agent main --live-updates`. If the settings take a list, enter each word as its own item.

What the arguments mean:

- `acp`: run as an ACP agent. It always comes first.
- `--profile`: the profile saved by `acp login`. Default `default`.
- `--agent`: the Agent for new Sessions. It must be listed in the identity's `agents`. Default `main`.
- `--live-updates`: show work that continues after the editor's turn has ended, such as finished background commands, child Session reports and replies to messages sent from the WebUI, as it happens. Without it, you see that work the next time the editor opens the Session. Recommended for Zed; other clients may not show messages that arrive between turns.

To work with several Agents, add one entry per Agent. Then open a project, start a new Foxwarm conversation and send a message. Each new conversation creates a Session in the Agent, with the project folder as its working directory. An editor that can list and reopen conversations over ACP can also reopen the Sessions created with this identity.

### Example: Zed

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

On Windows, write the path as `"C:\\Tools\\foxwarm-cli\\Foxwarm.CliNode.exe"`. Then start a new Foxwarm thread in the Agent Panel.

In Zed:

- **Reload Agent** restarts the program and reopens the thread. Use it whenever this page says to restart the agent.
- Closing a thread does not always end the connection. Quit Zed to end it.
- Local MCP servers come from the `context_servers` entries that have a `command`.
- If a workspace has several folders, the first is the Session's working directory.

## Disconnect and revoke

- **Quit the editor**, or stop the agent in it, to end the connection. The temporary Node goes offline and the editor's MCP servers stop. Closing a single conversation may leave the program running; that depends on the editor.
- **`Foxwarm.CliNode acp disconnect --profile home`** ends every connection of that profile on this computer, for example when you leave a Session open but want the Agent off your machine. Restart the agent in the editor to connect again.
- **Revoke** with **Revoke…** under **Management › Nodes › Editor pairing › Paired editors**, or by removing the identity from the configuration and saving it. Its connections end at once, and pending approvals for calls on that computer are cancelled. The Sessions stay in Foxwarm and nothing that already ran is undone. Delete the profile file if the computer is no longer yours.

## How work behaves

### Where tools run

The temporary Node is named `acp-workspace/…` and offers `read`, `write`, `edit`, `exec` and `get_default_cwd`, which returns the default working directory. The project folder is the starting directory and the base for relative paths; a command's own `cd` or working directory applies to that command only. The Agent reads files from disk, so save your changes before asking about them. Files you mention in a prompt arrive as references that the Agent reads from disk.

The Agent can still switch to or target other Nodes, such as a build server. Child Sessions start on their parent's current Node, so they can work in the project too. If you or the Agent switch the Session to another Node, you can switch back while the editor is connected, and reopening the Session in the editor selects the project again.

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
      approvers: [laptop-editor]
```

`node: { provider: acp-workspace }` matches the temporary Node of every editor project. The editor is offered two choices, **Allow once** and **Reject once**; how they look depends on the editor. The request appears in the WebUI at the same time, and the first answer counts. If a rule that asks does not name the editor identity, or the request is too large to show safely, it waits in the WebUI only. See [Ask before a tool runs](/docs/access-control/#ask-before-a-tool-runs).

### MCP servers from the editor

If the editor passes its local MCP servers to ACP agents, they start on the editor's computer, in the project folder, when a conversation opens. Their commands, arguments and environment stay on that computer; Foxwarm receives only the tool list and results. The Agent finds the tools with tool search under the name `mcp:editor-<server>/<tool>`, and the usual tool rules apply, for example `tool: { source: mcp, server: editor-github }`. A server whose name collides with one configured on Foxwarm is refused. Remote MCP servers configured by URL are not supported here; add those [to Foxwarm](/docs/tools-skills-mcp/) instead.

### Questions

When the Agent asks a question, an editor that supports ACP forms shows a form; other editors show text with the options. Answer in the editor or in the WebUI. Questions that ask for a secret and requests to share windows are handled only in the WebUI.

### Model and usage

If you checked **Change models** when pairing, you can change the Session's model and reasoning effort in the editor. With **View usage**, the editor can show the Session's context usage and limit, but not its cost. Whether these appear depends on what the editor supports. Without the permission, use the WebUI.

### Stop

Stop in the editor ends the stretch of work your prompt started. If messages sent from the WebUI joined that work, they stop with it. Background commands, child Sessions and later work, such as a timer or a wake-up after waiting, keep running. If the Session is already busy with work started elsewhere, your message is refused with a note that the Session is busy; inspect or stop that work in the WebUI.

### Waiting

When the Agent waits for a background command or a child Session, the editor's turn ends and the input box is free again. With `--live-updates`, the later results are sent to the same conversation when the Agent continues.

### Reload

Reopening a Session in the editor brings back its complete visible history: messages, tool cards and compaction markers. Nothing is run again and earlier approvals are not asked again. If you delete messages or clear the Session in the WebUI, you are asked to reload the Session in the editor. A Session is open in one editor at a time; another editor is told to disconnect the first.

### Continue elsewhere

The Session belongs to the Agent like any other. Open it from the WebUI or your phone at any time, also while the editor is connected. After the editor disconnects, the Session's Node stays the now offline project Node, so tool calls there fail. Select another Node to keep using tools, or reopen the Session in the editor. Commands still running there when the editor disconnects are stopped where possible, and the Agent is told that their result is lost. A write that was in flight is reported as possibly applied.

## Permissions

The temporary Node has the same access as the [Foxwarm Node app](/docs/nodes/#client-choices): it runs as your logged-in user, with full access to everything that account can read, write and run. The project folder is only where work starts; paths outside it and symbolic links work as usual.

Only the Session bound to the editor and its descendants can use it: child Sessions, and forks, including forks made in the WebUI. It does not matter what started their turn (a prompt from the editor, a message in the WebUI, a timer or a wake-up). Access ends when the editor disconnects. Other Sessions, even of the same Agent, cannot see or select it, and neither can external MCP clients or Code and Terminal.

This scope follows the Session tree as it is now. A Session moved under the bound Session, or created with it as parent, gains access; one moved out loses it. The tree limits which Sessions use the computer; it is not isolation. An Agent that may change Session parents can bring a Session into the tree, much as any unrestricted Agent on the instance can already use a paired Node app.

The real boundary is the Agent's [tool rules](/docs/access-control/). A few choices that help:

- Point the editor at an Agent made for this work, and keep the identity's `agents` list short.
- Ask before `write`, `edit` and `exec` on `acp-workspace` Nodes, as in the rule above, if you want to watch each change.
- If the Agent should work only on your computer, deny its other Nodes and the Session-management tools it does not need.
- Choose the OS account that runs the editor accordingly. For isolation, run the editor in a separate account, container or virtual machine.

## Current limitations

- ACP v1 only. Only Zed has been tested end to end; other clients may behave differently.
- Self-hosted servers only; Foxwarm Cloud is not supported yet.
- Child Sessions appear as tool activity in the parent conversation, not as separate conversations.
- Prompts carry text and file references; images are not sent.
- The temporary Node offers only `read`, `write`, `edit`, `exec` and `get_default_cwd`. Terminals, the browser, Node previews, file copies and `secretEnv` are unavailable there.
- One working directory per conversation. If the editor passes other folders, the Agent is told where they are, but relative paths still start from the working directory.
