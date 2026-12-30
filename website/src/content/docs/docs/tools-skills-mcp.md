---
title: Tools, Skills, and MCP
description: Use built-in tools, load reusable Skills, and connect external MCP tool servers.
---

Tools perform actions such as reading files, running commands, or searching history. Skills provide instructions for a task. MCP servers add tools from another program or service.

## Use tools

Ask the agent for the task you want done. It can discover available tools and call them with the needed arguments. Availability depends on the Agent, selected Node, configured servers, and authorization rules. When an agent makes several independent calls in one reply, such as a few commands, they run at the same time; commands wait for earlier file edits to finish.

Check the current Node before working on files or running commands. Review access before giving an agent a workspace or service containing private data. Tool authorization controls the call; the chosen environment determines what the command or external service can reach.

## Load a Skill

A Skill is a workflow written in `SKILL.md`, with optional scripts and reference files. Foxwarm includes the visible Skill catalog in each Session's prompt and reads a Skill's full instructions when it is loaded.

You can inspect Skills with:

```text
/skill list
/skill load <skill>
```

Or ask the agent to load the relevant Skill. In the WebUI (Full mode), **Management › Agents** › an Agent › **Skills** shows every skill the Agent can use.

The bundled `about-foxwarm` Skill introduces the system; `mcp-management` covers outbound/inbound connections and explicit instance replies; `access-control` covers entry identities, scoped WebUI access, and concrete tool policy; `agent-management` covers Agent lifecycle, memory, inheritance, rules, and default Nodes; `node-setup` covers Node pairing. Loading a Skill does not grant tools or change operating-system permissions.

### Publish a website

Ask an agent to publish a site it built, and the bundled `website-deploy` Skill puts it on your own Cloudflare account and returns the address. The site's Node needs Node.js 22.19 or newer. The agent asks before the first publish. If your instance can connect a Cloudflare account, use the card in the chat to connect it. Otherwise the agent uses a saved Cloudflare API token or, if there is none, asks for one through a [secret](/docs/secrets/) question, so the token stays out of the chat. The published site is public.

## Where skills come from

An Agent finds skills in four places, in this order:

1. **Its own skills**, in `agents/<agent>/skills/`.
2. **Inherited skills**, from the Agents whose memory it [inherits](/docs/agents-sessions-memory/#sharing-memory-between-agents), nearest first.
3. **Shared skills**, available to every Agent of the installation.
4. **Built-in skills** that come with Foxwarm.

When two places have a skill with the same name, the first one wins. So an Agent's own skill replaces a shared one of the same name, and a shared skill can replace a built-in one. The Agent's [rules](/docs/access-control/) still decide whether it may load or run a skill.

### Shared skills

Shared skills live in the `@skills` folder in the Agents directory, next to `00_SYSTEM.local.md` (`foxwarm-data/agents/@skills/` by default), one subfolder per skill with its `SKILL.md`. `@skills` can't be used as an Agent name. Exporting a single Agent doesn't include shared skills; a backup of the whole data directory does.

The **Skills** tab of each Agent in **Management › Agents** shows its skills in the groups above, with the Agent's own first, and marks a skill that another one overrides. **New skill** creates a skill in the Agent or under **Shared**; **Open** opens a skill in Code.

An agent can suggest a change to a shared skill, but can't make it directly:

```text
ctl skill propose <skill> <path> (--content @text | --edits @edits) --reason @reason
```

`--content` creates a new file and `--edits` changes an existing one. To change an existing shared skill this way, the Session must be allowed to load it. The proposal waits under **Proposals** at the top of the sidebar until an administrator accepts or rejects it; nothing changes before that.

## Connect an MCP tool server

Foxwarm supports stdio, Streamable HTTP, and SSE servers. In Full mode, open **Management › MCP** and choose **Add server** to enter a server's name, transport, URL and authentication. Simple mode's Settings has no MCP page; switch with **More settings (full mode)** there, or **Switch to full mode** in the **Foxwarm** menu. You can also load the `mcp-management` Skill and ask the agent to configure the server using Foxwarm's MCP management tools. For example:

> Add an MCP server named project-tools using Streamable HTTP at my server's MCP URL. Then list the tools it exposes.

For a stdio server, provide its executable and arguments. For an HTTP server, provide its URL and required authentication settings through your private configuration. Credentials should not be stored in public Skill files or committed examples.

The configured servers are stored in `state/mcp.json` in the data directory. Use the management tools to update them while Foxwarm is running so its live connections and stored configuration stay in agreement.

After connecting, discover the server's tools and make a small permitted call. If discovery fails, check the server process or endpoint, credentials, and transport type before changing tool rules. A server's own permissions may let it reach files or accounts outside Foxwarm.

To make Foxwarm itself an MCP server, use the separate [external MCP client guide](/docs/mcp-inbound/).

## Combine calls with ToolScript

ToolScript lets the agent coordinate several tool calls in one script and work with their structured results. It is useful when a task needs repeated reads, transformations, or a sequence of dependent actions.

A script the agent runs in the background can also create child Sessions and collect their replies: it calls `listen()` first, creates the children, then takes messages and Task notices one at a time with `receive()`. Scripts run by timers and webhooks can't do this.

A script's run record is deleted 30 days after it ends; Session history is not affected. Have the script write any output you want to keep to a file.

Load the `toolscript-automation` Skill for the calling conventions, or see the repository's [ToolScript examples](https://github.com/550W-HOST/foxwarm/tree/main/skills/toolscript-automation/examples).
