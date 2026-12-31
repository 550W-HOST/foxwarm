---
title: FAQ
description: Short answers about what Foxwarm is, installing and signing in, models, conversations, Nodes, Channels and keeping an instance running.
---

## About Foxwarm

### Is foxwarm.net a hosted service?

No. The site only hosts documentation and installers. Foxwarm runs on your own machine or server; your conversations, files and keys stay there.

### What does it cost?

Foxwarm is free and open source under the MIT license. With an API key, you pay your model provider for the tokens you use. If you sign in with ChatGPT, models use your plan's included usage or credits, including for timers and background tasks. A local model costs nothing. Each reply shows an estimated cost, based on built-in API prices for common models, including those you use through ChatGPT. For a model without a built-in price, or to use your own rates, set its [pricing](/docs/model-options/#per-model-settings).

### Which models can I use?

Any endpoint that speaks the OpenAI Chat Completions, OpenAI Responses or Anthropic Messages format, including local servers and gateways. You can also sign in to ChatGPT and [use your plan](/docs/model-setup/#use-your-chatgpt-plan). You can configure several providers and switch per Session. See [Set up your first model](/docs/model-setup/) and [Model options and routing](/docs/model-options/).

### How is this different from a coding agent in my terminal or editor?

Foxwarm is a server you keep running. Conversations persist and can run for days, survive restarts and are compacted rather than cut off. Work can be handed to other Sessions and Agents, run on other machines through Nodes, and be reached from a browser, a phone or a team chat. See [How Foxwarm works](/docs/how-it-works/).

## Installing and signing in

### Does it run on macOS?

Yes, on Apple Silicon Macs with macOS 15 or later: install the server with the same installer command as Linux, or use the [macOS desktop app](/docs/installing/#macos-desktop-app). Neither runs on Intel Macs, but any Mac can still join another server as a [Node](/docs/nodes/). See [macOS (Apple Silicon)](/docs/installing/#macos-apple-silicon).

### Where do I sign in?

At your own installation, using the link printed when it starts, such as `http://127.0.0.1:3001/#token=...`. If you lost it, run `./foxwarmctl link` (`.\foxwarmctl.cmd link` on Windows) in the program directory; see [Open the WebUI](/docs/installing/#open-the-webui).

The WebUI token, Node pairing tokens and external MCP identity tokens are different credentials. Use the one for the interface you are connecting to.

### Can I use it from my phone?

Yes. The WebUI works in mobile browsers; if your server is not reachable from the phone, put it behind your usual VPN or reverse proxy. You can also talk to a Session through a chat app with [Channels](/docs/channels/). To let agents work on the phone itself, install the [Android Node app](/docs/installing/#android-node): it connects the phone to your server as a Node, so agents can read the screen, tap, type and open apps.

### Can I let someone else use my instance?

Do not share your sign-in token; it is a full administrator credential. Give them an identity that can only open selected Sessions, see [Scoped WebUI access](/docs/access-control/#scoped-webui-access), or add them to a Channel's allow list.

### Why does Connect a model keep opening?

The data directory Foxwarm is using has no `state/models.yaml` yet. Save a model configuration in [first-run setup](/docs/model-setup/). If you expected an existing configuration, check that Foxwarm is pointed at the right data directory before creating a new one.

## Models

### Models saved fine, but chat fails. What should I check?

Saving checks the configuration but does not call the provider. When a reply fails, its notice names the cause, such as a rejected key, an unknown model, a service that can't be reached or a request too large for the model, and has an **Open model settings** button. Otherwise check the provider type, base URL, exact model ID and API key, then send a short text-only message. Turn on hosted tools only after that works. Errors are logged under `state/logs/`.

### Can different Sessions use different models?

Yes. Each Session has its own model and reasoning effort. In Full mode, change them from the menu next to the message box or with `/model`. Simple mode has no per-conversation picker; **Model** in the **Foxwarm** menu at the bottom left of the sidebar changes the default model. Child Sessions can use a different model from their parent.

## Conversations and agents

### What happens when a conversation gets very long?

Foxwarm compacts it: older parts are summarized into blocks, and the original messages stay in the archive where the agent can recall them. The Detailed and Grouped views show the blocks at the top of the timeline, where you can expand them. You can also run `/compact` yourself. See [Long conversations](/docs/history-search/).

### Does work survive a restart?

Yes. Sessions, history, queued messages and timers are saved. After a restart, Sessions that were in the middle of a turn are resumed so the agent can check what was interrupted. If one stops instead, `/continue` resumes it without adding a message.

### How do I give an agent lasting instructions?

Put them in the Agent's memory files under `agents/<agent>/memory/`, or ask the agent to remember them. See [Agents, Sessions and memory](/docs/agents-sessions-memory/).

### How do I stop an agent?

Use the stop button in the WebUI or send `/stop`. Stop ends the current reply; a command that is already running carries on, and the agent gets its result later.

### How do I limit what an agent can do?

Use tool rules: per instance, and per Agent so that helpers an agent creates get less access than it has. See [Access control](/docs/access-control/).

## Nodes and security

### Are Nodes sandboxes?

No. A command on a Node runs as the user that runs the Node client and can do what that user can do. Use a container or a dedicated user and machine when you want stronger separation, and [tool rules](/docs/access-control/) to decide which Agents may use which Node.

### Do I need to put API keys on a Node?

No. Models, MCP servers and their credentials stay on the Foxwarm server. A Node only runs the file, shell and browser operations it is given.

### Why can't Foxwarm reach a service at `localhost`?

`localhost` means the machine or container making the request. Inside a container it is that container; on a Node it is that Node. Use an address reachable from where the request is made.

For a model service on the Docker host, use `host.docker.internal`; the repository's Compose file maps it to the host. The service must also listen on an address the container can reach.

## Channels

### A Channel is connected, but my messages get no reply. Why?

Check, in order: the sender's platform user ID is in `allowedUsers` (send `/whoami` to see it), the conversation is attached to the Session you expect, and the bot has permission to post there. The [Channels guide](/docs/channels/#check-a-connection) walks through it.

### The bot ignores messages in a group.

QQ Bot groups need an @mention by default; set `requireMention: false` to handle every message. Group members who are not on the allow list are refused unless you enabled `/channel dangerously-allow-all-users yes` in that group. See [Who can talk to the agent](/docs/channels/#who-can-talk-to-the-agent).

## Running an instance

### I saved the config file. Do I need to restart?

Saving in **Management › Config file** applies Channel changes, access identities and `sessionAutoTitle` immediately. Startup settings, such as the HTTP port, Node providers and semantic search, need a restart; the page then shows [how to restart](/docs/installing/#restart) your installation. Model changes in **Management › Models** never need one.

With Docker, changing the port also means updating the port mapping (and, with Compose, the healthcheck). See [Docker](/docs/installing/#docker).

### How do I check that everything is in order?

In Full or Simple mode, tell the `main` Agent: "Check Foxwarm." It looks at:

- **Memory:** notes that are outdated, repeated or belong to another Agent.
- **How it is running:** the version, failed timers and model requests, Channel errors, offline Nodes, disk space and whether there is a backup.
- **Permissions:** what Agents can do when people other than you can talk to them.

It lists what needs attention, most serious first, along with what it couldn't check. Then it asks which problems to fix and changes nothing before you agree. To get a report every week, ask for that too. On Foxwarm Cloud, the operator looks after the server.

### How do I update?

Back up the data directory, then run `./foxwarmctl update` (`.\foxwarmctl.cmd update` on Windows) in the program directory, or pull the new container image. See [Update a release installation](/docs/data-upgrades-backups/#update-a-release-installation).

### What should I back up?

The whole data directory (`foxwarm-data` by default), taken while Foxwarm is stopped or with a SQLite-consistent backup. See [What to back up](/docs/data-upgrades-backups/#what-to-back-up).

### Foxwarm exits with only "Out of memory." Why?

Check the process limit before memory. Containers and systemd services can cap how many processes and threads run at once (`--pids-limit` in Docker, `TasksMax` in systemd). At that cap Foxwarm can't start a new thread, so it exits immediately with this message, even when memory is free. Commands and browsers that Agents start in the same container or service count toward the limit too.

### Where do I report a problem?

On the [issue tracker](https://github.com/550W-HOST/foxwarm/issues). Include the Foxwarm commit, platform, install method, the error and steps to reproduce. Remove tokens, API keys, private messages and personal paths from logs first.
