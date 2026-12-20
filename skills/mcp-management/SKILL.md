---
name: mcp-management
description: Configure outbound MCP servers or inbound Foxwarm access, discover and call MCP tools, and set up explicit replies between Foxwarm instances. Use for HTTP/SSE/stdio connections, credentials, MCP troubleshooting, or Session message notifications.
---
# MCP management

Use this skill to choose the MCP connection or messaging workflow. MCP tools are found with `ctl tool search --source mcp` and run with `ctl tool call`; loading a skill does not grant permission.

## Choose a workflow

| Goal | Read when needed |
| --- | --- |
| Connect Foxwarm to another MCP server, list servers, discover/call tools, or change a connection | [Outbound connections](references/outbound.md) |
| Connect an external client to Foxwarm's `/mcp` endpoint, send work to a Session, or use permitted Node tools | [Inbound access](references/inbound.md) |
| Let one Foxwarm Session receive explicit replies from another instance without polling its history | [Explicit instance replies](references/instance-replies.md) |
| Configure an entry identity, restrict WebUI Sessions, or grant/deny concrete tools | Load the `access-control` skill |

## Keep the lifecycles separate

- **Outbound connections:** use `ctl mcp set` (the `mcp_config` builtin) and `ctl mcp list`. Successful updates apply to subsequent calls without restart. Do not edit the backing MCP state file manually.
- **Inbound identities:** `access.identities` belongs to app configuration; Management Center › Config file and `ctl config set config <file>` apply supported identity changes without restart. `mcp_config` does not create identities or change WebUI access. Follow `access-control` and the installation's approved service-control workflow.
- **Tool policy:** use a merged complete candidate and `ctl config set tool-rules <file>`, not `mcp_config`. The policy update workflow and cache timing belong to `access-control`.
- **Notifications:** explicitly start reception for the current Session and one configured `streamable-http` server, then request `allowReply: true` when sending work. Normal assistant output is not automatically forwarded.

Never print or commit real tokens, environment secrets, or private headers. Obtain endpoint and credential values through the installation's approved private path; redact diagnostics.

## Related skills

- The `agent-management` skill: Agent lifecycle, inheritance, local rules, and default Node.
- The `node-setup` skill: Node pairing and bootstrap.
- The `toolscript-automation` skill: orchestration of dependent tool calls.
