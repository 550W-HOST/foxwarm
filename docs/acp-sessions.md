# ACP Sessions

An ACP Session runs an external agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) as the Session's model loop. The agent uses its own sign-in and model; Foxwarm supplies the conversation, its tools and their authorization. The first supported agent is the Google Antigravity CLI (`agy`).

## Configure a runtime

Install `agy` for the account running the Main server on Linux (`setsid` is required) and name a runtime in the startup configuration:

```yaml
acpRuntimes:
  agy:
    profile: antigravity
    # label: Antigravity           # shown in the WebUI
    # executable: agy              # looked up on the Main server's PATH
    # credentialLifetimeSeconds: 3600
```

The name (`agy` here) is what you select at creation and what conditional memory matches. It uses lowercase letters, digits and hyphens, and cannot be `foxwarm`, `claude-code` or `acp`. Restart the Main server after changing startup configuration.

Each runtime has its own agent home under the data directory, `state/acp-runtime/<name>/home`, shared by all of its Sessions. Sign in to it once: the first run that needs a sign-in fails with the exact command to run as the Main server's account. It prints a Google link and waits for the code; afterwards, use Continue on the Session. Foxwarm never reads or stores the agent's credentials.

## Create a Session

Select the runtime in the new-Session dialog under **More options**, or pass its name as `runtime`:

```javascript
create_child_session({"suffix":"agy", "runtime":"agy",
  "message":"List the files in the current workspace."})
```

The dialog shows a configured runtime as unavailable when the Main server can't find or execute its launcher or lacks `setsid`. This local check doesn't run the agent or verify its sign-in.

## Model and usage

In administrator Chat, open the runtime label beside the message box. The first run discovers which models and reasoning effort levels the runtime offers. The menu shows the last reported model and the settings for the next run. Pinning the current model keeps your effort choice. Switching models resets it; you can choose a new effort as soon as the runtime confirms the new model, even if an earlier effort setting failed.

Use **Let agy choose** (or the equivalent for your runtime) to follow the runtime's choice when it starts or resumes. A **Default** option in its own list explicitly asks for that value. Clear keeps your choices and starts a new context. If a choice stops working, remove it or pick another, then use **Continue** to submit the retained input.

When reported, the panel shows context used, the runtime's cumulative cost estimate in its own unit, and token counts for the last completed turn. The turn can include multiple model calls. Foxwarm keeps this cost separate from API spending.

## What the agent can do

The agent sees the same Foxwarm tools an ordinary Session of the Agent would, filtered by the same rules, and every call is authorized again by Foxwarm. Its own file, shell and web tools are turned off: they aren't declared to its model, a hook denies them, and Foxwarm refuses their permission requests. If one runs anyway, the turn is stopped and recorded.

Runtime-specific instructions use conditional memory with the runtime's name:

```markdown
<foxwarm-if runtime="agy">
Report with send_to_session and currentSessionTurnAction "continue".
</foxwarm-if>
```

## Limits

- **Support:** Linux, hosted on master only. Fork, Foxwarm compaction, wait and batch controls and ToolScript run/resume are unavailable, as for Claude Code Sessions.
- **Approvals:** agy abandons a Foxwarm tool call after three minutes, so an approval in an ACP Session expires after at most 165 seconds, or sooner if its rule says so.
- **Commands:** a message that starts with `/` is sent as text instead of running an agy command. A command in the middle of a message may still be interpreted by the agent.
- **Tool list size:** agy declares only about 60 KB of tool definitions. A Session whose Foxwarm tool list exceeds 48,000 bytes fails before the turn starts instead of losing tools silently.
- **Recovery:** a failure before the input is submitted, such as a missing sign-in or launcher, keeps the input for Continue. After submission the outcome is unknown and the input isn't replayed. Stop revokes the run's access and ends the agent. Clear starts a new agent context; the agent's stored conversations in its home are kept.
- **Agent behavior:** agy adds its own short notice about stopped subagents when a context is resumed.

Qualified agy versions: 1.5.30 and 1.5.32. See the [runtime unit](code-index/units/session-acp-runtime.md) for the protocol mapping, checkpoint and open questions.
