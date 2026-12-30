---
title: Preview web apps on Nodes
description: Open a web server that runs on the Foxwarm server or on a Node in your browser, privately, through Foxwarm.
---

An agent often starts a development server, a dashboard or a documentation site on the machine it works on. A Node preview opens that server in your browser through Foxwarm, even when it listens only on the Node's own `localhost`. Nothing on the Node needs to be exposed to the network.

Previews are private. Only people signed in to your Foxwarm WebUI with full access can open them, and there are no public share links.

## Turn previews on

Previews stay off until you give them a domain of their own. Each preview gets a host name under that domain, such as `k3x9q2m7ab.preview.example.com`, so you need:

1. A wildcard DNS record, `*.preview.example.com`, that points at your Foxwarm server or at the reverse proxy in front of it.
2. A wildcard TLS certificate for `*.preview.example.com` wherever TLS ends, usually on that reverse proxy. The proxy forwards these host names to Foxwarm like the WebUI's own.
3. The domain in `state/config.yaml`, then a restart:

```yaml
previewDomain: preview.example.com
```

Use a domain that serves nothing else. Preview hosts are never treated as the WebUI's origin: they can't reach the WebUI, its API, Code or other Foxwarm routes. Previews use the same scheme and port as your WebUI address.

## Open a preview

**In the WebUI.** Open **Management › Nodes** (Full mode). Once previews are on, each Node that supports them has a **Ports** button on its row. The dialog lists the ports listening on that Node with their program names. Choose **Open** next to a port, or type a port number and choose **Open**; the preview opens in a new window. **Previews** at the bottom lists the Node's previews with buttons to open or delete them.

**From a reply.** When a reply names an address on the Node itself, such as `http://localhost:5173/docs`, select it to open that page. The [Session panel](/docs/webui/#session-brief) lists the likely web pages of the Session's current Node under **Web previews**; on a phone they are in the Session options menu (⋮).

**With the agent.** Ask it to start the server and open a preview, or use the commands it uses:

```text
ctl node ports [<node-id>]
ctl node preview <port> [--node-id <id>]
ctl node preview <port> [--node-id <id>] --remove
```

`ctl node ports` lists the listening ports and existing previews. `ctl node preview` creates the preview for a port, or returns the existing one, with its address. `--remove` deletes it. Without `--node-id`, both act on the Session's current Node.

The app inside a preview sees requests addressed to `localhost:<port>`, as if you opened it on the Node itself. Redirects to `localhost` at that port come back to the preview address. Foxwarm never passes its own credentials to the app.

## Access and lifetime

- Opening a preview from the WebUI goes through a single-use link that is valid for 60 seconds. It sets a cookie for that preview's host only, which lasts 8 hours. If you open a preview address without a valid cookie, Foxwarm asks you to sign in and then continues to the page.
- Pages in a preview can only change things (any request other than GET or HEAD) and open WebSocket connections from the preview's own address. One preview can't drive another.
- Deleting a preview revokes its address and cookies and closes its open connections. A preview stays until it is deleted.
- People with [scoped WebUI access](/docs/access-control/#scoped-webui-access) can't open previews.

## Which Nodes support previews

- **`master`**, the Foxwarm server itself. Foxwarm refuses ports that it listens on itself.
- **Remote Nodes** running the standalone CLI Node client of this release. The Node must allow commands (exec) and must not ask for local approval of tool calls. The Node.js client doesn't support previews; see [client choices](/docs/nodes/#client-choices).

Listing ports works on Linux Nodes. On other Nodes the dialog says so, and you enter the port number yourself.

## Permissions

Previews are Node tools of the target Node. An existing rule that allows an Agent the Node tools of a Node (`tool: { source: node }`) also covers listing its ports and creating previews there. To keep an Agent from opening previews, deny the tools `port_list` and `port_preview`; see [Access control](/docs/access-control/).
