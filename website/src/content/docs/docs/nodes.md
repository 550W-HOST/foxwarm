---
title: Nodes
description: Add machines, containers and browsers as Nodes, choose where tools run, and use Node providers.
---

A Node is a machine or environment where tools run: the hands to the Foxwarm server's brain. Every installation has the local `master` Node. Add another when a task needs files or programs on another machine, your browser, or a separate environment.

A Node only carries out file, shell and browser operations. The conversation, memory, models, Skills and MCP connections stay on the server, so a new Node needs no API keys or other setup beyond its client. See [How Foxwarm works](/docs/how-it-works/).

Selecting a Node changes where tools execute. It does not move the Session's conversation history or the Agent's memory to that Node.

## Add a Node

Nodes are managed in Full mode. If you use Simple mode, switch with **Switch to full mode** in the **Foxwarm** menu at the bottom left of the sidebar.

1. Open **New nodes**: choose **Nodes** at the top of the sidebar, then **New nodes**, or open **Management › Nodes** and choose **New nodes**.
2. Choose the system of the computer to connect: **Windows**, **macOS**, **Linux**, **Android** or **Browser**. Each shows a **Recommended** setup method; **Other methods** lists the alternatives.
3. If **Allow other devices to connect** is shown and off, turn it on. A new installation accepts connections only from its own computer. The switch takes effect at once if this computer is on a network; see [Let other devices connect](/docs/installing/#other-devices).

What follows depends on the method.

### Windows and macOS: the Foxwarm Node app

To connect **another computer**:

1. **On that computer**, open [foxwarm.net/node/windows](https://foxwarm.net/node/windows) or [foxwarm.net/node/macos](https://foxwarm.net/node/macos), then download and install Foxwarm Node. You don't need to sign in to Foxwarm there.
2. **In New nodes**, choose **Another computer**, enter a **Node name**, choose **Create pairing code** and copy the code.
3. **On that computer**, open the menu of the Foxwarm Node icon, choose **Paste pairing code** and confirm.
4. **New nodes** says that the Node is connected.

A pairing code connects one computer and doesn't expire, so don't give it to anyone else. Deleting the Node revokes it.

To connect **the computer you are using now**, choose **The one I'm using now**, install the app, then choose **Connect**. Your browser asks to open Foxwarm Node, and the app asks you to confirm.

### Linux and other command-line methods

1. **In New nodes**, check the fields, then copy the command. After changing a field, choose **Update command**. The Shell methods and **Pre-created token** have a **Create** button instead: choose it to get the command.
   - **Reachable address** is the address of your Foxwarm server as the new Node will see it. On the computer that runs Foxwarm, it is filled with that computer's network address once other devices can connect. If you see `127.0.0.1` or `localhost`, replace it with an address the other computer can reach.
   - **Node name** becomes the Node's ID.
   - **Installation directory** must be writable by the user who runs the command. On Linux and macOS it defaults to `~/foxwarm-node` in that user's home directory.
   - **Authentication**: with **Pairing approval**, the Node asks to join and you approve it; **Pre-created token** creates its credential in advance so no approval is needed.
2. **On the computer to connect**, open a terminal (PowerShell on Windows) and run the command. A CLI Node started this way runs in the foreground of that terminal and stops when you close it; select **Start automatically with systemd** on Linux to keep it running.
3. With **Pairing approval**, choose **Approve** for the request from the Node you just started, **in New nodes** or at the top of the sidebar's **Nodes** menu. Approve only requests you recognize. The Shell methods and **Pre-created token** connect without approval.

A browser extension also needs your approval. An Android Node doesn't.

### After connecting

The setup command contains a credential; keep it private. The approved Node receives its own credentials for later connections.

To connect an approved Node again, for example after reinstalling it, choose **Reconnect…** in its row menu (**…**) in **Management › Nodes**. This is available for Nodes started with a setup command or the Foxwarm Node app. It opens New nodes for that Node, with the same **Reachable address** as above, and gives it a new credential under the same Node ID.

You can do the same from a Session with commands: `/node bootstrap-info` prints the setup instructions, and `/node list` and `/node approve <pending-id> --node-id worker-one` approve the request.

### Client choices

- The Foxwarm Node app for Windows and Apple Silicon Macs installs like other apps and connects from **New nodes** with one click; see [Foxwarm Node for Windows](/docs/installing/#node-app-windows) and [for macOS](/docs/installing/#node-app-macos).
- The standard CLI client runs directly on Linux, macOS, or Windows. On Linux x64, Windows x64 and Apple Silicon Macs, onboarding downloads the standalone native client; it needs no Node.js or other runtime. Other platforms use the Node.js client.
- The interactive client adds a local approval interface for tool calls.
- The Docker bootstrap selects the native client for Linux x64 containers and the Node.js client for other supported container architectures. Credentials and Agent files persist through data mounts.
- The Browser Node extension provides supported browser operations.

When replacing a Docker Node created with an older template, copy its `/app/agents` contents into the host data directory's `agents` subdirectory before removing the old container. The new template mounts that directory at the same in-container path.

Tools differ between clients. If a Node is marked **upgrade required**, update it from the current master's bootstrap or source bundle before using it. Existing approved credentials can normally be retained.

See the repository's [Node client guide](https://github.com/550W-HOST/foxwarm/blob/main/docs/node-client.md) for bootstrap flags, service installation, and client troubleshooting.

## Share your existing browser

In **New nodes**, choose **Browser**, download the extension ZIP and extract it. In Chrome or Chromium, open `chrome://extensions`, enable Developer mode and use **Load unpacked** to select the extracted folder. In Firefox, open `about:debugging`, choose **This Firefox → Load Temporary Add-on** and select `manifest.json` in the extracted folder; Firefox removes a temporary add-on when it restarts, so load it again after each restart. The dialog shows your **Main server address** and a private **Pairing token**; enter them in the extension, choose **Connect**, then approve its request under **Pending approvals**.

Use the extension popup to share a tab or an entire window with **Ask** or **Auto**. New installations share nothing. A shared window includes current, new and moved-in HTTP(S) tabs; an explicit tab **Off** excludes it. **Clear** restores inheritance. Tab/window sharing lasts for the browser session; remembered site rules persist.

Page operations show Chrome's debugging banner. Pressing **Cancel** or the extension's **Stop** stops Browser Node until you deliberately Connect again. Debugger permission is broad and the extension enforces sharing; Chrome does not isolate this permission by window. Avoid editing the same tab at the same time as an Agent. The extension is installed from its folder as described above; it is not in a browser store yet.

Browser Node uses the same `browser_*` tools as a machine's headless browser (`browser_tabs`, `browser_read`, `browser_fill`, `browser_screenshot` and so on). They control your shared logged-in tabs. You can leave a development Node selected and explicitly target Browser Node with `ctl tool search` and `ctl tool call`.

## Let an agent use the desktop

The Foxwarm Node app and the Foxwarm desktop app, on Windows and macOS, let agents take screenshots, click and type on that computer. Choose how much they can use under **Desktop control** in the app's menu:

| Setting | What agents can do |
| --- | --- |
| **Off** | They can't use desktop tools. |
| **Selected windows** | They can see and control only the windows you share. |
| **Entire desktop** | They can see and control all displays and windows, and draw marks on the screen to show you where to click. |

You can change this setting only on that computer. The default is **Entire desktop**. When the app is connected to several servers, each has its own setting; if one of them already has less access, a new connection starts at **Selected windows** with nothing shared.

### Share windows

With **Selected windows** chosen, you can share from two places:

- **On that computer:** open **Desktop control › Share…** in the app's menu, pick a window, then choose **This window** or all windows of its app.
- **In the WebUI:** open **Management › Nodes**, expand the computer and choose **Share…** under **Desktop control**. Only an administrator can do this, and the app on that computer must be recent enough to support it.

A single window stays shared until it closes. Sharing a whole app includes its dialogs, file pickers and any windows it opens later, and lasts across restarts. Both places list what is shared, and you can stop sharing at any time.

When an agent needs a window you haven't shared, it asks in the conversation. Its reason and the list of windows appear above the message box: share what it needs and choose **Done**, or choose **Skip**.

To work in a window, the agent brings it to the front and uses the real mouse and keyboard, which can interrupt what you are doing. On macOS, it may not reach a window in another Space while the same app also has a window in the current one. It then refuses to act; move the window to the current Space and try again. These settings limit desktop tools only. An agent that can run commands on the computer may still reach other windows that way; use [tool rules](/docs/access-control/) to limit commands.

### Permissions on macOS

On macOS, also allow the app under **Screen & System Audio Recording** and **Accessibility** in **System Settings → Privacy & Security**; until then, agents can't see or control the screen. If the permission still seems missing after an update, remove the app from both lists, add it again and reopen it.

## Select the execution Node

In Full mode, the Node button in the message box (**Execution node**) shows the Session's current Node and switches it; the Node also appears next to the Session name in the header. An agent can switch its own Session's Node too, for example when you ask it to run something on another machine; the conversation shows the switch next to that step's activity, and the choice stays until it is changed again. When the current Node is offline, the header and the message box say so. The **Nodes** button at the top of the sidebar lists every Node with its status.

To select an approved or provider-created Node for the current Session with a command:

```text
/node select worker-one
```

To return to local execution:

```text
/node select master
```

Switching to another Node, with the picker or `/node select`, also sets the Session's working directory to that Node's default directory, because a path on one machine rarely exists on another. Tools that use the Session's current Node will execute there. A tool with an explicit Node argument can target a different permitted Node. An Agent's rules still decide which Nodes it may use; selecting a Node does not grant access to it. An Agent's default Node only sets where its new Sessions start.

`/node list` shows the local Node, approved clients, and pending pairings. Provider-created Nodes use the model-facing `node` tool for discovery and lifecycle operations; they are not pending clients to approve.

## Open web apps running on a Node

When an agent starts a web server on a Node, you can open it in your browser through Foxwarm without exposing the Node. See [Node previews](/docs/node-previews/).

## Work on an editor's project

When you use Foxwarm from an editor over ACP, the computer running the editor becomes a temporary Node for that project's Session while the editor is connected. See [Use Foxwarm in your editor](/docs/acp/).

## Provider-created Nodes

A Node provider is configured in `state/config.yaml` under `nodeProviders`. Restart Foxwarm after changing provider configuration.

Executable providers use the [provider protocol](https://github.com/550W-HOST/foxwarm/blob/main/docs/executable-node-provider-protocol.md). Their capabilities depend on the adapter; do not assume every provider supplies browser tools, terminals, or lifecycle operations.

## Access and trust

Node authentication identifies a client. [Tool rules](/docs/access-control/) decide which Agents may use it; **Permissions…** in a Node's row menu in **Management › Nodes** opens them for that Node; with [Node trees](/docs/access-control/#node-trees), granting a Node also covers the Nodes created under it. Absolute directories in rules apply on every matching Node; update resident Node clients together with the server so that it can check paths there (see [Instance-wide rules](/docs/access-control/#instance-wide-rules)). None of this replaces the host's file permissions or network controls.

Grant shell access only to environments suitable for the task.

External MCP clients have a narrower Node surface than internal Sessions. See [MCP execution environments](/docs/mcp-inbound/#supported-execution-environments) before configuring external access.
