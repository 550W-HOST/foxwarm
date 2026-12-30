# Claude Code Sessions

## Quick start

Foxwarm runs Claude Code through the [claude-agent-acp](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp) adapter, which speaks the Agent Client Protocol and bundles the Claude Code CLI. Install the release that this Foxwarm version supports for the account running the Main server on Linux. The Main server needs `setsid`, and the npm package needs Node.js 22 or later there:

```sh
npm install -g @agentclientprotocol/claude-agent-acp@0.115.1
```

The adapter's standalone archive from its GitHub release works as well. Sign in once as the same account with `claude-agent-acp --cli auth login`, or keep an existing Claude Code login: the bundled CLI uses the account's Claude Code configuration (`$CLAUDE_CONFIG_DIR` or `~/.claude`). Foxwarm uses that account's model, login and subscription; it does not supply an LLM model, key or proxy. The optional startup configuration is:

```yaml
claudeCode:
  adapter: claude-agent-acp
  credentialLifetimeSeconds: 3600
```

Omitting `claudeCode` uses `claude-agent-acp` on the Main server's PATH. Claude Code then appears as a runtime once the adapter is installed there. With a `claudeCode` block it always appears, and the new-Session dialog shows it as unavailable when the Main server cannot find or execute the adapter. The same applies when the Main server lacks `setsid` or cannot host the runtime. This local check does not run the adapter or verify its release, login, subscription or model access. Reopen the dialog to check again after installing the adapter. Restart the Main server after changing startup configuration.

Each run checks the adapter release. Another release stops the run before Claude Code starts, names the install command, and keeps the input for Continue. Upgrading the adapter therefore waits for a Foxwarm release that qualifies the new version.

Select **Claude Code** in the new-Session dialog, or call a creation tool with `runtime: "claude-code"`. For example, from an existing Session:

```javascript
create_child_session({"suffix":"cli", "runtime":"claude-code",
  "message":"List the files in the current workspace."})
```

Supply the handoff fields required by your tool schema when confirmation is enabled. Omitting `runtime` selects Foxwarm, including for children of Claude Code Sessions.

## Restrict Agent and Node access

Claude Code runs on master and receives the same Foxwarm tools an ordinary Session would see, filtered by the same global, Agent and ancestor rules. Business tools run on the Session's selected Node.

Each rule layer is evaluated in order, and a call that matches no rule passes that layer. A rule that names only Nodes therefore restricts Node operations but leaves management tools such as `mcp_config` (which can start commands on master) and `set_config` to the global policy. To confine a worker, list what it needs and end with a catch-all deny. From an authorized ancestor or administrator, before assigning work:

```text
ctl agent set-rules worker --rules @rules
  values: {"rules":[
    {"tool":["read","write","edit","exec"], "node":"c1", "action":"allow"},
    {"tool":{"source":"builtin","name":"send_to_session"},
     "args":{"sessionId":{"session":{"relation":"parent"}}}, "action":"allow"},
    {"action":"deny"}
  ]}
```

Create the worker's Claude Code Session with `agentName: "worker"` and `node: "c1"`. The worker can use files and commands in the c1 subtree and report to its parent Session; everything else is denied, and denied tools are hidden from its tool list and from `ctl` help and discovery. Add further grants such as `task` or memory tools as needed. An Agent that creates its own sub-Agents needs grants for `create_agent`, `set_agent_rules` and `create_child_session`, and for `node_create_auth_token` with the parent Node. For selector semantics and delegation, see [Node authorization forests](code-index/behaviors/nodes-workspaces-and-permissions.md#node-authorization-forests).

## Runtime-specific memory

The Session's memory snapshot is passed to Claude Code as appended system instructions. Use conditional blocks to keep instructions for one runtime out of the other:

```markdown
<foxwarm-if runtime="claude-code">
Report with send_to_session and currentSessionTurnAction "continue".
</foxwarm-if>
<foxwarm-if runtime="foxwarm">
Instructions that use wait or other batch controls.
</foxwarm-if>
```

In a Claude Code Session, `model-id` conditions match the model name reported by the CLI, which is empty until the first run, rather than a Foxwarm model key.

## Limits and precautions

- **Current support:** Linux, hosted on master only. Fork, Foxwarm compaction, wait/batch controls and ToolScript run/resume are unavailable. Use `currentSessionTurnAction: "continue"` for reports. Administrator Chat offers the adapter's own [model and reasoning effort choices](acp-sessions.md#model-and-usage). Claude Code reports the concrete model separately from aliases such as `default`.
- **Trust:** the host account, adapter and user/managed Claude Code configuration are trusted. The private working directory and user-only settings exclude project/local settings but do not create an OS sandbox or override unrestricted host-tool grants. Review automatic helpers/hooks before real-account use. Claude Code reports some of its built-in plugins in every session. A run accepts only the reviewed ones (`cc-plugin-agents-md`, `cc-plugin-plugin-authoring`, `cc-plugin-privacy`, `cc-plugin-telemetry`, `cc-plugin-verbs`); any other plugin, including a built-in one turned on by your organization, stops the run before the model is asked. Turn it off with `"enabledPlugins": {"<name>@builtin": false}` in the account's user or managed settings.
- **Commands:** a message that starts with `/` is sent as text rather than run as a Claude Code command. Commands later in a message are not escaped.
- **Recovery:** a missing adapter, another adapter release or a missing sign-in leaves input unsubmitted; repair it and use Continue to submit it. Stop revokes run access and stops the adapter. Unknown input outcomes are not replayed; Continue explicitly resumes known work. Restore a missing transcript or Clear. Clear starts a fresh context and clears the Session's Foxwarm history, without deleting the account's Claude Code transcripts.

## Custom launchers

`claudeCode.adapter` may name a wrapper, for example to run the adapter in a container or on another host. Foxwarm treats the wrapper exactly like the adapter:

- **Invocation:** the Main server starts `setsid --wait -- <adapter>` with no arguments, the inherited environment without `CLAUDE_CODE_EXECUTABLE`, and the Session's private directory as the working directory. stdin and stdout carry ACP (JSON-RPC 2.0, one message per line); stderr is drained and discarded. `initialize` must report the supported adapter release.
- **Tools:** the `session/new` and `session/resume` requests carry one HTTP MCP server named `foxwarm` whose URL is the Main server's local `/runtime/mcp` endpoint and whose `Authorization` header is valid only for this run. A remote wrapper must make that endpoint reachable and must not retain the credential.
- **Resume:** before resuming, the Main server requires Claude Code's transcript at `<config>/projects/<cwd>/<session>.jsonl` on master, where `<config>` is `$CLAUDE_CONFIG_DIR` or `~/.claude` and `<cwd>` is the working directory with every character other than ASCII letters and digits replaced by `-`. A wrapper that runs Claude Code elsewhere must keep this file present on Main.
- **Stopping:** after a result, and on Stop or failure, the Main server closes stdin, then sends `SIGINT` to the process group, waits 2 seconds, kills the process tree and sends `SIGKILL` to the group. The wrapper should exit promptly and ensure that no remote process outlives it.

## Upgrading from the CLI runtime

Earlier Foxwarm versions ran the Claude Code CLI directly. Claude Code Sessions from those versions are rewritten when the Main server loads them: they keep their history, private directory and Claude Code transcript and continue with the adapter. A Session that was running when the Main server stopped resumes with Continue. The rewrite is one-way; an earlier Main server refuses rewritten Sessions.

`claudeCode.executable` is no longer used. If it named `claude` or is absent, nothing changes. If it named a wrapper of the CLI, Claude Code stays unavailable until the wrapper starts the adapter instead, `claudeCode.adapter` names it and `claudeCode.executable` is removed. Foxwarm doesn't change the configuration file itself.

See the [runtime unit](code-index/units/session-claude-runtime.md) and the [Claude Code profile](code-index/units/session-acp-runtime.md#claude-code-profile) for the full support boundary, credentials, persistence, trust details and open questions.
