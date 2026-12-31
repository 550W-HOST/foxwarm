---
title: What Foxwarm enforces
description: Tool rules, approvals, access scopes and the environment stop an Agent. Memory, prompts and Skills only tell it what you want.
---

Foxwarm can stop a tool call. It can't make a model follow an instruction. When something must not happen, write a rule for it or keep it out of the environment's reach. A sentence in memory isn't enough.

<a id="enforced"></a>

## Enforced by the program

These hold whatever the model decides, including when it misreads you or follows text hidden in a web page.

| Limit | What happens | Example |
| --- | --- | --- |
| [Tool rules](/docs/access-control/#instance-wide-rules) | Every tool call is checked before it starts. A denied call doesn't run. | `research` may not run commands on `production`. Its command there fails, whatever a page told it to do. |
| [Approvals](/docs/access-control/#ask-before-a-tool-runs) | The call waits for a decision. If it is rejected, expires or is still waiting when Foxwarm restarts, it never runs. | Commands on `production` wait until you approve them. |
| [Who can see what](/docs/access-control/#scoped-webui-access) | Guests open only the Sessions you share. Members work only in the Agents you list. | Alex can open `support/main`. A link to any other Session doesn't open for Alex. |
| The Node or container | The operating system decides which files, programs and network a permitted command reaches. | A cleanup script in a container that holds only a test copy can't delete the original outside it. |

Access scopes limit what people can open themselves. Someone who can chat with an Agent can still ask it to use its tools, so limit those too.

A Node limits only what its account, files and network limit. Selecting a Node for a Session, or giving an Agent a default Node, only sets where its tools run. To confine an Agent to that Node, add a rule.

<a id="instructions"></a>

## Only asked of the model

Memory files, prompts, task descriptions and Skills are text the model reads. It usually follows them, but it can forget, misunderstand or be talked out of them.

| You wrote | To enforce it |
| --- | --- |
| “Never touch production” in memory | Deny that Agent every tool on the production Node. |
| “Ask me before you deploy” in a message | Add an `ask` rule for commands on the Node that deploys. |
| “Only change files in `docs/`” in a Skill | Let its file tools write only in that folder and deny commands. If it needs commands, use a container that holds only that folder. |
| “Don't show Alex the contracts” in memory | Don't share Sessions whose Agent can read the contracts. |

A question from the Agent isn't an approval. It asks because it chose to, and it could have gone ahead. Only a rule makes a call wait.

<a id="commands"></a>

## What commands can get around

Tool rules decide which calls may start. They aren't operating-system isolation: once a command runs, it can do anything the Node's account can.

| Rule | How a permitted command gets past it |
| --- | --- |
| File tools can't write to a folder | A shell command writes there directly. |
| Web tools are denied | `curl` fetches the page. |
| Only `npm run build` is allowed | The Agent edits the build script, then runs the same command. |
| `production` is denied | A command on another Node connects over SSH with a key stored there. |
| Configuration tools are denied | On `master`, a command edits Foxwarm's own files, including its rules and keys. |

The last one matters most. **An Agent that can run any command on `master` can remove its own limits.**

[Secret masking](/docs/secrets/#automatic-masking) prevents accidental leaks. It doesn't stop a command that receives a secret from sending it elsewhere or printing it in another form.

## Set limits that hold

1. **Give the Agent its own Node.** Use a container, or a machine with a separate account, and put only what the work needs there.
2. **List what it may do, then deny the rest.** By default an Agent can also change rules, so the final `deny` matters.
3. **Ask before what you can't undo,** such as commands on a live server.

```yaml
# rules for the helper Agent
- node: helper-box            # files and commands only here
  action: allow
- tool: { source: builtin, name: [send_to_session, wait] }
  action: allow
- action: deny                # nothing on master, no rule or configuration changes
```

This Agent can still message other Agents, and an Agent without such limits could do the work for it. Leave out `send_to_session` if that matters.

Rules set on an Agent also apply to every Agent it creates. See [Access control](/docs/access-control/) for the full syntax and [Nodes](/docs/nodes/#add-a-node) for adding a container.
