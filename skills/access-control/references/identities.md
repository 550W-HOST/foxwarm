# Entry identities and WebUI scope

## Separate entry access from execution permission

| Mechanism | What it grants | What it does not grant |
| --- | --- | --- |
| Instance token | Existing administrator WebUI/HTTP access | Authentication to inbound MCP |
| Identity `surfaces.webui.sessions` | Chat, history, live events, and attachment uploads for selected Sessions | Work controls, Code, terminal, or Agent/tool authority |
| Identity `surfaces.webui.role: member` with `agents` | Workbench and Session operations for selected Agents, plus optional chat access elsewhere | Agent administration, instance settings, or new tool authority |
| Identity `surfaces.mcp: {}` | Bearer authentication to the inbound MCP endpoint | Any concrete tool until policy allows it |
| Identity `surfaces.webhook` | Verified event deliveries from one external service to one fixed Session at `/webhooks/<id>` | Sign-in, MCP, tools, replies, or choosing another Session |
| Tool authorization policy | Allow/deny decisions for concrete calls | Entry credentials, new Agents/Sessions, or OS/network isolation |

One configured identity may declare both `webui` and `mcp` with the same token. A `webhook` identity declares no other surface, because its secret is shared with the sending service. Surface declarations are capabilities to enter, not permission tiers. The identity ID is the `externalId` used for inbound MCP policy matching. Browser messages do not cause a Session's subsequent tool calls to inherit that external identity: those calls use the Session's internal Agent/Session authority.

## Configuration

<foxwarm-if master-node="true">
Resolve the installation's data directory and app configuration first; load the `foxwarm-maintenance` skill when that location is unknown. The default app file is `state/config.yaml` under the data directory. Preserve the existing app settings and identities when merging this example:
</foxwarm-if>
<foxwarm-if master-node="false">
The app configuration is edited in Management Center › Config file. Preserve the existing app settings and identities when merging this example:
</foxwarm-if>

```yaml
access:
  identities:
    collaborator:
      token: REPLACE_WITH_A_LONG_PRIVATE_TOKEN
      surfaces:
        webui:
          sessions:
            - project/review
        mcp: {}
```

Replace the token privately and use an existing exact Session ID instead of `project/review`. Omit `webui` for an MCP-only identity, or omit `mcp` for a browser-only identity. Guests need a non-empty `webui.sessions` list; `mcp` must be an empty object, not a boolean or permission map.

To include every current and future Session in one Agent, use an Agent scope instead:

```yaml
webui:
  sessions:
    - project/*
```

Only `<agent>/*` is a supported pattern; bare `*`, other glob patterns, and regular expressions are not supported. `main/*` selects Sessions belonging to the default `main` Agent even when their IDs have no Agent prefix. Exact IDs and Agent scopes can be combined in the same list. Refresh the page or Session list to see newly created or moved members; authorization checks current membership rather than a login-time snapshot.

### Give a member work access

Use exact Agent IDs for work access and optional Session bindings for chat elsewhere. For example, under the identity's `surfaces`:

```yaml
webui:
  role: member
  agents: [project, support]
  sessions: [design/review]
```

This member can work in every current and future Session of `project` and `support`, and chat in `design/review`. If that Session moves to `project`, work access wins.
<foxwarm-if master-node="true">
To give someone a personal assistant, create the Agent first and include its ID in `agents`.
</foxwarm-if>

### Configuration limits

The current access parser accepts only:

- `access.identities`: a map with up to 64 identities.
- Identity IDs: 1–128 characters, beginning with an ASCII letter/digit and otherwise using letters, digits, `.`, `_`, or `-`.
- Each identity: `token` and `surfaces`, with at least one supported surface. Tokens must be distinct, non-empty bounded Bearer-token strings (up to 4,096 UTF-8 bytes).
- `webui`: omitted `role` or `role: guest` requires `sessions` and excludes `agents`. `role: member` requires `agents` (1–256 distinct exact Agent IDs, no patterns); `sessions` is optional. In either role `sessions` takes up to 256 distinct exact Session IDs or `<agent>/*` scopes. This limits configured entries, not the number of Sessions selected.
- `mcp`: only `{}`.
- `webhook`: the only surface of its identity, with `session` (one existing Session ID or alias, no pattern), `verify` (`github`, `bearer`, or `{header: <name>}`; `Authorization`, `Cookie`, `Host` and body-framing headers are reserved), and optional `events` (GitHub only, 1–64 distinct event names). `action` is `message` (default; optional `wake: false` saves deliveries without starting a turn) or `toolscript` with a required `script` (`code` or `filePath`, optional `node`, `args`, `timeoutSecs`; no `mode`; `args.webhook` is reserved for the delivery) that runs as an unattended ToolScript of the target Session instead of delivering a message.

Unknown fields are rejected. These tokens are explicit YAML values, not environment-variable substitutions. Do not reuse the instance superuser or Node pairing token; the app validation also rejects identity-token reuse of the instance superuser token. There is no token-issuance API or separate persisted guest-token store.

## Apply an identity change

1. Confirm authority to change entry access and the intended exact Session bindings, Agent scopes, and surfaces. An Agent scope also grants access to future Sessions in that Agent.
2. Read the current app configuration without disclosing its secret values. Merge only the requested identity changes.
<foxwarm-if master-node="true">
3. Save the complete app YAML through Management Center › Config file, or prepare a private complete candidate on `master` and invoke `set_config` with `target: config` and its `filePath`. The current permissions must allow the setter and reading the candidate. Do not use `mcp_config`: that tool manages outbound connections only. Webhook identities are the exception: `set_config` refuses to add or change them, so ask the user to configure webhooks in Management Center › Config file.
</foxwarm-if>
<foxwarm-if master-node="false">
3. Save the complete app YAML through Management Center › Config file. Do not use `mcp_config`: that tool manages outbound connections only. Configure webhooks there as well.
</foxwarm-if>
4. Inspect the result. Supported saves update running identities and close affected connections on token rotation, deletion, surface removal, or WebUI scope changes. Unrelated identities and MCP contexts are preserved; a WebUI-only scope change does not reset that identity's MCP context. Other app settings remain startup-owned and are reported as requiring restart. If Main has no HTTP listener, adding MCP or a webhook requires an approved restart; an already-running HTTP listener can enable its first MCP or webhook identity immediately. Direct file edits do not trigger a reload.
5. Check with the identity credential, not the administrator token, that the intended surface works and an unbound Session or undeclared surface is refused. Use a permitted read or another non-mutating operation when checking MCP tools.

For webhook senders (GitHub, Cloudflare, scripts), verification choices and response codes, see the public Webhooks documentation page; send noisy or untrusted public events to a Session whose Agent has only the tools it needs.

For inbound endpoint/client configuration, follow the `mcp-management` skill and its inbound reference (`ctl skill load mcp-management references/inbound.md`).

## Restricted WebUI behavior

Both roles use the normal WebUI login flow. Guests open a restricted chat view. Members use the Workbench with a scoped sidebar. For work Sessions they can search history, create Sessions, stop or continue a turn, rename, fork within the Agent, choose offered models and effort, and work with in-scope Tasks. Additional chat-only Sessions have guest controls. Neither role can administer Agents, move or delete Sessions, or change installation settings. Recognized slash commands and mention-prefixed commands are refused; use the available WebUI controls.

Exact bindings resolve through committed old-to-current Session aliases. A completed move preserves exact-bound access through the old/new IDs when both resolve to the same live Session, including a move to another Agent. Agent scopes instead use the resolved Session's actual current Agent: a move out removes that scope's access, and an old ID prefix does not retain it. Missing or ambiguous references grant nothing. Binding one exact Session does not bind its siblings. Image access also requires a reference in the selected Session's committed history; arbitrary filesystem downloads are not granted.

Before sharing, check the Agent's effective tool rules and execution environment.
<foxwarm-if master-node="true">
Unrestricted commands on `master` give administrator-level access.
</foxwarm-if>
Unrestricted Session tools can read or send messages in other conversations. If a visitor should not see a secret, do not send it to that Session or let its tools return it. Creating a dedicated Agent/Session or restricting its rules and default Node is an `agent-management` skill workflow.

## Troubleshooting

- **Login denied:** check the token's declared surface, privately verify the token, and confirm the change was applied through Management Center › Config file or `set_config`, not only by editing the file.
- **Browser login works but `/mcp` fails:** cookies are not MCP authentication. Send one `Authorization: Bearer <identity-token>` header and declare `mcp: {}`; the instance token is not a valid substitute.
- **Login succeeds but a Session is absent:** for an exact binding, verify that it and the requested ID resolve to the same live Session. For an Agent scope, check the Session's current Agent membership and refresh the list.
- **MCP authentication works but calls fail:** entry access and concrete tool permission are separate. Inspect the [ordered policy](tool-policy.md), including earlier identity-neutral rules.
