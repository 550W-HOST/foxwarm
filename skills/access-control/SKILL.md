---
name: access-control
description: Configure Foxwarm entry identities, scoped WebUI access, inbound MCP permissions, and internal tool authorization policy. Use for access.identities, tool-authorization.yaml, allow/ask/deny rules, or safe policy updates; use agent-management for Agent lifecycle, Agent-local rules, and default Nodes.
---
# Access control

Use this skill when deciding who can enter Foxwarm, which Sessions a browser identity can see, or which concrete tools a caller can use.

## Choose a workflow

| Goal | Read when needed |
| --- | --- |
| Add or change a WebUI/MCP identity, scope browser chat, or diagnose login | [Entry identities and WebUI scope](references/identities.md) |
| Write ordered rules for internal Agents/Sessions or external MCP callers | [Tool policy syntax and examples](references/tool-policy.md) |
| Generate repetitive rules directly inside a policy instead of an external script | [Policy scripts](references/tool-policy.md#policy-scripts) |
| Allow or deny what calls do (read a path, select a Node, send to a Session) whichever tool does it | [Operation rules](references/tool-policy.md#operation-rules) |
| Restrict one Agent and the Agents created from it | [Agent-local layers](references/tool-policy.md#agent-local-layers) and the agent-management templates (`ctl skill load agent-management references/memory-templates/`) |
| Read and merge the existing policy, install a candidate, and confirm behavior | [Safe updates and troubleshooting](references/policy-updates.md) |
| Connect an MCP client/server or exchange explicit replies between instances | Load the `mcp-management` skill |
| Create/migrate an Agent, edit inheritance/memory, or review a migrated legacy isolated Agent | Load the `agent-management` skill |

## Essential boundaries

- `access.identities` defines entry credentials and declared `webui`/`mcp` surfaces. The instance token remains a separate WebUI/HTTP superuser credential, not an MCP identity.
- `surfaces.webui` defaults to guest chat. `sessions` accepts exact IDs (including aliases) or `<agent>/*`. For a Workbench member set `role: member` and list exact Agent IDs in `agents`; optional `sessions` adds chat-only access elsewhere. Work access wins on overlap. Both kinds of Agent scope include future Sessions and follow current ownership.
- A shared Session runs with its Agent's own tool policy and shows tool results in chat. Check what the Agent can do before sharing, including reading or messaging other Sessions.
- An identity with `mcp: {}` can authenticate to `/mcp` but has no automatically granted tools. Unmatched external calls are denied even when the policy's internal `defaultAction` is `allow`.
- `state/tool-authorization.yaml` applies to all internal Sessions and verified external MCP identities. The first enabled matching rule wins; an earlier broad allow can hide a later deny.
- `action: ask` makes an internal call wait for an approver's decision in the WebUI. Scoped identities decide only when named by every asking rule and scoped to the Session; external callers treat ask as deny.
- Agent-local rules restrict the Agent and its creator descendants. An Agent can restrict itself and manage descendants. Permission to write global tool rules, including by default, also permits managing any Agent's layer. See [Agent-local layers](references/tool-policy.md#agent-local-layers).
- Concise top-level `session`/`node` selectors support identity patterns, current-Node and Provider scope without a Session-to-Node permission binding. Use the policy reference for multi-endpoint and owned-Task semantics.
- Configuration changes that would send a stored secret somewhere new follow the caller's authorization for unrestricted master `exec` unless a top-level `secrets` rule names them or the caller's Agent owns them; see [Stored secrets](references/tool-policy.md#stored-secrets).
- Authorize the resolved concrete builtin, Node tool, or MCP server/tool, not `ctl` or an inbound wrapper such as `foxwarm_call`. `ctl` commands are checked as the capability they run.
- Legacy Agent isolation is retired: formerly isolated Agents carry a generated Agent-local layer instead. Agent lifecycle belongs to `agent-management`, not this skill.
- Tool rules are not an operating-system or network sandbox. A permitted `exec` can use the chosen environment's commands, files, credentials, and network; path rules do not constrain arbitrary shell effects.
- Tool rules govern Foxwarm tools only. Web search or image generation built into a model are controlled by the model configuration, so give restricted Agents a model without them.

<foxwarm-if master-node="true">
Do not write live credentials into chat, public examples, or commits. Saves in Management Center › Config file and `set_config` apply supported identity changes without restarting; other app settings can still require restart. Policy updates retain their per-process cache lifecycle. Loading this skill does not authorize an update or a restart.
</foxwarm-if>
<foxwarm-if master-node="false">
Do not write live credentials into chat, public examples, or commits. Saves in Management Center › Config file apply supported identity changes without a restart. Loading this skill does not authorize an update.
</foxwarm-if>
