---
title: Access control
description: Decide who can reach your agents, which tools each Agent may use on which Node, and how to keep credentials out of an agent's reach.
---

A new installation trusts its agents: they can use every tool on every Node you add. That is convenient for a personal instance. When agents work for other people, read untrusted content or should only touch certain machines, Foxwarm lets you narrow this down at several independent points.

| Question | Controlled by |
| --- | --- |
| Who can sign in or call in? | The WebUI token, [identities](#scoped-webui-access), [webhooks](/docs/webhooks/) and Channel [allow lists](/docs/channels/#who-can-talk-to-the-agent) |
| Which tools may this Agent use, with which arguments, on which Node? | [Instance rules](#instance-wide-rules) and [rules for each Agent](#rules-for-each-agent) |
| What can a permitted command actually reach? | The Node's operating-system user, files and network |

Tool rules are not a sandbox. A permitted shell command can do whatever the Node's user can do. Choose Nodes, OS users and network access to match the work. [What Foxwarm enforces](/docs/what-is-enforced/) lists what holds and what a command can get around.

## Instance-wide rules

Instance rules live in `state/tool-authorization.yaml`:

```yaml
version: 1
defaultAction: allow
rules:
  - agent: support
    tool: { source: node, name: [read, exec] }
    node: support-box
    action: allow
  - agent: support
    action: deny
```

- Rules are checked in order and the **first matching rule wins**. An early allow is not overridden by a later deny.
- Within a rule, all conditions must match. `agent` and `session` select the **calling** Agent or Session; `tool` selects the concrete tool (`source: builtin`, `node` or `mcp`); `node` selects where it runs; `args` and `path` match arguments and file paths.
- An absolute directory in `path` applies on every Node the rule matches, and means that Node's own directory. To cover `master` alone, add `node: { exact: master }`. When a file is copied between Nodes, both the source and the destination are checked. If a file's real location can't be determined, for example because the Node client is too old, directory conditions match deny and ask rules but not allow rules.
- A call that matches no rule gets `defaultAction`. Calls from external MCP clients that match no rule are always denied.

In the WebUI, edit these rules in **Management › Tool authorization**. Before there is a policy, you can choose **Choose management Agents…** to draft one that lets only the Agents you pick use tools to change configuration, models and tool authorization. Review the draft and choose **Save policy** to apply it. It limits only the configuration tools: other Agents that can run commands or write files on `master` may still edit the configuration files directly, so add rules for them too.

To write your own, the editor starts with three commented examples: keep a Node read-only, ask before any command, and ask before writing to a folder on `master`. Remove the `#` from `rules:` and from an example's lines to use it. **Insert example** adds one of them to rules you already have, also on an Agent's **Rules** tab; it stays a draft until you save. **Permissions…** in a Node's row menu (**…**) in **Management › Nodes** opens the editor for that Node. If the file has a mistake, the error names its line, column and field.

To restrict one Agent, list what it may do and finish with a deny for that Agent, as above. Ask the agent to load the `access-control` Skill for the complete matcher reference and safe update steps.

## Ask before a tool runs

A rule can ask for a decision instead of allowing or denying:

```yaml
version: 1
defaultAction: allow
rules:
  - id: confirm-production
    agent: ops
    tool: { source: node, name: exec }
    node: production
    action: ask
    reason: Commands on production
    approval:
      timeoutSeconds: 1800
      approvers: [alex]
```

A matching call waits until someone approves or rejects it. The request appears above the message box in the WebUI with the tool, its arguments and targets, and the rule's reason. For file changes it shows the new text or a diff. You can add a note for the agent either way. The call runs only after approval; a rejected or expired request returns an error to the agent, and Stop cancels a waiting call.

- You can always decide as administrator. A [scoped identity](#scoped-webui-access) can decide only when it can see the Session and every rule that asked names it in `approvers`. Anyone who can open the Session can see the request and its arguments; `approvers` only limits who decides.
- Without `timeoutSeconds`, a call waits until someone decides or the turn is stopped. Scheduled scripts and webhook handlers give up after an hour unless the rule sets a deadline.
- A request still waiting when Foxwarm restarts is dropped. The call does not run later.
- **Approve once** covers only this call. Foxwarm asks again the next time.
- Rules in every layer still apply: a deny anywhere wins, and the call waits only when no layer denies it. `defaultAction: ask` and Agent rule lists can ask too.
- External MCP clients cannot wait, so for them a rule that asks counts as a deny.
- Other Channels receive a notice that a call is waiting; decisions are made in the WebUI. QQ Bot is the exception: when the notice has **Approve** and **Reject** buttons, users allowed on that Channel can decide right in the chat. They decide as an administrator would, regardless of `approvers`, so list only people you trust in `allowedUsers`; with `allowAllUsers: true`, anyone who can reach the bot can decide.

### Skip repeated approvals

Suppose an Agent needs to run `npm run build` several times. On the approval card in the WebUI, choose **Allow without asking…**, check the command and Node, keep **This session** and **1 hour**, then choose **Approve and stop asking**. For the next hour, the same Session can run that exact command on that Node without this approval. The command can run in different directories. An Agent that can edit the build script can change what the command does.

Only WebUI administrators can add rules. You can extend the rule to this Agent or, for requests from the global policy, all Agents. You can also choose **End of day** or **Always**. The rule applies even when a timer, a Channel message or another Session wakes the original Session. Children and forks have their own identities and do not inherit a Session rule.

For writes, you can allow the same tool to write one file, a directory and its subdirectories, or any file. When `edit` uses `apply_patch`, the only option is any file. That rule covers both patch and ordinary edits. Patches can also create and delete files. Nodes that cannot check paths also offer only the any-file option. For a Cloudflare connection you can allow the same command or any command declaring the same project name. The name only matches the rule. A command can still change or delete other Workers in the authorized accounts. Pausing, disconnecting or reauthorizing the connection ends the rule.

New rules apply to future calls. Approve or reject each request already waiting for a decision separately. Denials and other approval requirements still apply. When several rules require approval for the same call, you can only approve it once. To see the source and expiration of a rule or revoke it, open **Management › Tool authorization › Approval rules**. After revoking it, you can choose a new duration at the next approval.

### Confirm every command

A new installation runs commands without asking. To approve each command first, add this rule to `state/tool-authorization.yaml`, or ask an agent to add it for you:

```yaml
version: 1
defaultAction: allow
rules:
  - id: confirm-commands
    tool: { source: node, name: exec }
    action: ask
    reason: Confirm commands before they run
```

File edits and other tools still run directly. Add rules for them the same way.

## Rules for each Agent

Every Agent can also carry its own rule list. These rules use the same format, minus the caller selectors (`agent`, `session`, `externalId`): they always apply to calls from that Agent.

For each tool call, Foxwarm checks the instance rules first, then the rule list of every Agent in the chain from the top-level Agent down to the calling one. **Every layer must allow the call.** Within an Agent's list, a call that matches no rule passes that layer, so end with `{ action: deny }` when you mean "only these":

```yaml
# rules for the ci-runner Agent
- node: build-box
  action: allow
- tool: { source: builtin, name: [send_to_session, wait] }
  action: allow
- action: deny
```

Agents get their rules when they are created (`create_agent` with `rules` and an optional `defaultNode`) and can have them replaced by a complete new list with `set_agent_rules`. Agents that can call this tool can change rules as follows:

- **An Agent that can change the instance rules** can replace any Agent's rules, including its own and its creators'. **By default, every internal Agent can do this.**
- **A creator** can replace the rules of Agents it created, directly or indirectly. See [Agents that create Agents](/docs/agents-sessions-memory/#agents-that-create-agents).
- **Any other Agent** can only restrict itself: it can set initial rules while its list is empty, and after that only add `deny` rules at the top, leaving the existing rules and their order unchanged.

As administrator, you can change any Agent's rules.

### Keep a restricted Agent restricted

An Agent with just a few `deny` rules and no final `- action: deny` can still change the instance rules by default, so it can clear its own rules and its creators'. To keep restrictions in place, do one of the following:

- **Make its rules an allow list:** list the operations it needs, end with `- action: deny`, and check that no earlier rule allows `set_agent_rules` or `set_config`.
- **Deny rule changes in the instance rules**, above any allow. `agent` in an instance rule doesn't include Agents created by that Agent, so list those too:

```yaml
- agent: [guest-bot, guest-helper]
  tool: { source: builtin, name: set_agent_rules }
  action: deny
- agent: [guest-bot, guest-helper]
  tool: { source: builtin, name: set_config }
  args: { target: tool-rules }
  action: deny
```

## Node trees

Nodes can have a parent. Granting a Node in a rule also covers the Nodes below it, so you can give an Agent "build-box and anything created under it" with one rule.

| Selector | Matches |
| --- | --- |
| `node: build-box` | `build-box` and its descendants |
| `node: { exact: build-box }` | Only `build-box` |
| `node: { current: true }` | The Session's currently selected Node |
| `node: { provider: development }` | Nodes from one Node provider |

A parent is set when a Node is created: a pairing credential made with a parent Node, or `parentNode` in a provider's configuration. Creating a Node under a parent requires permission for that parent, so an Agent limited to `build-box` can add Nodes beneath it but not elsewhere. Nodes with children cannot be removed until the children are removed, or removed together with them.

Adding a parent to an existing Node can change how earlier rules match, because a rule for the parent now also covers it. Review rule order when you introduce parents, and use `{ exact: ... }` for grants that should cover one Node only.

## Keep credentials out of an agent's reach

Model requests and MCP calls are made by the Foxwarm server on the agent's behalf. The agent never needs to see the keys. You can configure an Agent so that it uses models and MCP tools normally but has no tool that can read the files where those keys are stored:

```yaml
# rules for the helper Agent
- node: build-box                                  # files and commands only on build-box
  action: allow
- tool: { source: mcp, server: project-tools }      # use this MCP server's tools
  action: allow
- tool: { source: builtin, name: [send_to_session, wait] }
  action: allow
- action: deny                                     # nothing on master, no config tools
```

With these rules the helper cannot read or run anything on `master`, so it cannot reach `state/models.yaml`, `state/mcp.json` or other server files, and a prompt injection cannot make it print what it cannot read. `build-box` holds no Foxwarm keys. Anything you place on that Node yourself, such as environment variables or files, remains readable there.

## Scoped WebUI access

Your sign-in token is a full administrator credential. To let someone else chat with selected Sessions in their browser, add an identity in `state/config.yaml`:

```yaml
access:
  identities:
    alex:
      token: REPLACE_WITH_A_LONG_PRIVATE_TOKEN
      surfaces:
        webui:
          sessions:
            - support/main     # one Session
            - docs/*           # every Session of the docs Agent
```

Alex signs in with that token and sees only those Sessions: chat, history and tool results, without the Management Center, Code, Terminal or slash commands. Save the change in **Management › Config file** to apply it without a restart.

The Sessions still run with their own Agent's rules. If Alex should not see something, do not let that Session's tools return it.

### Members

To let someone work in whole Agents rather than only chat, make the identity a member:

```yaml
access:
  identities:
    sam:
      token: ANOTHER_LONG_PRIVATE_TOKEN
      surfaces:
        webui:
          role: member
          agents: [sam-assistant, frontend]   # work in every Session of these Agents
          sessions: [backend/api-review]      # optional: chat only
```

Sam gets the normal workbench, limited to those Agents. Sam can create, rename, stop, continue and fork their Sessions, search them, and work with their Tasks. Sessions listed under `sessions` work as they do for a guest. Agent settings, rules, Nodes and instance configuration stay with you.

From a Session Sam can work in, Sam can also open Code and a terminal on the Node that Session currently uses. This works only if the Session's rules let it run any command there: a rule that denies or asks for some commands hides the entry. Terminals on the same Node share its system account.

A member can do whatever the shared Agents can do. Sharing an Agent that can run any command on `master` amounts to giving administrator access. To give someone a personal assistant, create an Agent for them, for example one that inherits a template Agent, and list it in `agents`.

## External MCP clients

Programs and other Foxwarm instances can call in through the inbound MCP endpoint with their own identity (`surfaces.mcp: {}`). They can use only the tools that instance rules allow; a call that matches no rule is denied.

**An `allow` rule that doesn't name its caller also applies to external clients.** For example, you may have a rule with only `tool` and `node` that lets your own Agents read files on `build-box`. Once an external client is connected, it can read files on `build-box` through the same rule.

Before you enable external access, check every `allow` in the instance rules:

- If it is meant for internal Agents only, add `agent` and name them.
- If it is meant for an external client, add `externalId` and name the identity.

You can also put an identity's rules first and end them with a deny, so that no later rule applies to it:

```yaml
rules:
  - externalId: editor
    tool: { source: node, name: read }
    node: worker-one
    action: allow
  - externalId: editor      # editor can do only the above
    action: deny
  # your other rules follow
```

See [Connect an external MCP client](/docs/mcp-inbound/) for identity setup and more rule examples.

## Webhooks

GitHub, Cloudflare and monitoring tools can notify one Session through a webhook identity (`surfaces.webhook`). A delivery is data for that Session and grants the sender no tools. See [Webhooks](/docs/webhooks/).

## Editors

An editor that supports ACP connects with an editor identity (`surfaces.acp`) that may start Sessions in the Agents it lists. While connected, the editor's computer is a Node that only those Sessions and their descendants can use, under the Agent's tool rules. See [Use Foxwarm in your editor](/docs/acp/#permissions).
