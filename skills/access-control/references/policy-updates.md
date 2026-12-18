# Safe policy updates and troubleshooting

<foxwarm-if master-node="true">
`set_config` with `target: tool-rules` installs a **complete** policy candidate. It does not add one rule or merge for you. The current policy must authorize both `builtin:set_config` and `node:master/read` of the candidate; a candidate cannot grant permission to its own installation.

## Read, merge, review, install

1. Confirm authority and the requested callers, concrete capabilities, targets, and allow/deny outcome. Resolve the data directory before locating `state/tool-authorization.yaml`; use the `foxwarm-maintenance` skill if necessary.
2. Read the entire current policy on `master`. If it is absent, distinguish that from a read failure: absence means internal default-allow compatibility, not an empty deny policy. Do not proceed from a truncated excerpt, expired copy, or unreadable file.
3. Preserve unrelated rules, IDs, `defaultAction`, and intended ordering. Merge only the requested change. Decide whether this is a deny patch or a caller allowlist; a generated rules fragment is neither a complete policy nor an automatic merge. Review earlier broad rules and all external exposure before inserting a new allow. Do not blindly append/prepend a fragment: earlier allows can bypass its restrictions, while new allows ahead of existing denies can expand access. If another operator changed the policy while you prepared the candidate, merge again from the current file rather than replacing their work.
4. Write the full candidate to a new permitted private path on `master`, for example `$fw_tmp/tool-authorization-candidate.yaml`. Native file tools on another selected Node do not write a master candidate; use `ctl tool call` with an explicit master tool ID. Do not overwrite the active authority directly.
5. Inspect the complete candidate and validate version-1 syntax when a local parser is available. Verify expected allowed and denied cases, including unrelated callers and external-unmatched behavior. Keep an authorized recovery path when tightening rules; do not assume an in-Session rollback will remain allowed afterward.
   When permitted, use `explain_tool_authorization` with `policyFilePath` and `compare: true` (see below) to check those cases and the rule ID diff against the active policy before installing.
6. Run `ctl config set tool-rules <candidate-path>`. Successful installation validates the captured bytes and atomically replaces the fixed authority; invalid candidates or installation failures leave the active file unchanged.
7. Check the installed policy and exercise a small permitted read/status call plus a relevant denied call without running a forbidden mutation. Do not equate discovery visibility with permission for every argument set.

Example `ctl` commands (substitute the resolved master policy path for the first one):

```text
tool call node:master/read --args @args
  values: { "args": { "filePath": "<data-directory>/state/tool-authorization.yaml" } }
config set --help
config set tool-rules '$fw_tmp/tool-authorization-candidate.yaml'
```

These examples require the existing permissions; they do not authorize changing live policy. `set_config` has no Node selector and always reads the candidate on `master`. The caller's own rules still apply. Writing the candidate requires its own write permission, separate from the setter's candidate-read check.

</foxwarm-if>
<foxwarm-if master-node="false">
## Read, merge, review, install

An administrator can read the current tenant policy, preview a proposed replacement, and save it in Management Center › Tool authorization. If another writer changed the policy, reopen it and merge the changes before saving again.

For an authorized Agent installation, prepare the complete replacement in the Agent folder. Preserve unrelated rules and their order. Compare the candidate against the active policy with `ctl config explain-auth`, then install it with `ctl config set tool-rules <candidate-path>`. The existing policy must permit the setter and the read of that file; the operator ceiling remains in effect. If the current policy is unavailable to you, ask the administrator for it rather than constructing a replacement from an excerpt.
</foxwarm-if>

## Migration from the former setter

Persisted generic policy and legacy Agent rules naming `set_tool_rules` fail validation with an explicit migration error; the old command is not an alias. Review both allow and deny rules before migrating. For the former policy-only capability, select builtin `set_config` and add `args: { target: tool-rules }` to the generic rule. A simple rename without that condition would also match app and models replacement. Legacy Agent exact rules cannot constrain arguments: use the generic policy for target restrictions and review any broader legacy allow deliberately.

## Effect timing

<foxwarm-if master-node="true">
Main invalidates its policy cache immediately after a successful `set_config` or Management Center › Tool authorization save, so the installed policy applies from the next tool call. Direct edits to `state/tool-authorization.yaml` on disk are picked up after the ten-second recheck window.
</foxwarm-if>
<foxwarm-if master-node="false">
A successful install applies from the next authorization decision.
</foxwarm-if>

<foxwarm-if master-node="true">
Identity edits use `set_config` with `target: config` or Management Center › Config file and apply supported access changes immediately. Other app settings can require restart, as reported by the save result. Outbound MCP updates through `mcp_config` are different again: they publish live connection configuration without restarting. Do not use one lifecycle as a substitute for another.
</foxwarm-if>
<foxwarm-if master-node="false">
Identity edits are saved in Management Center › Config file and apply supported access changes immediately. Outbound MCP updates through `mcp_config` publish live connection configuration without a restart. Do not use one lifecycle as a substitute for another.
</foxwarm-if>

## Explain a decision before or without calling

`ctl config explain-auth` runs the `explain_tool_authorization` builtin. Each probe names an existing caller Session and the concrete tool as a tool ID or source/name descriptor with `args`; the call is resolved at that Session's current Node and evaluated with its real Agent layers, paths and relations, without running it. The result shows the final `decision` (`allow`, `ask` or `deny`; `allowed` is true only for allow), per layer its `decision` and the matching rule (position, ID, action, reason, match, and `approval` for ask) or the default, and the facts used. An ask result adds the combined `approval` options. Denials raised before policy evaluation appear as `precheck`; tool-local validation is not evaluated.

<foxwarm-if master-node="true">
```text
config explain-auth --policy-file-path '$fw_tmp/tool-authorization-candidate.yaml' --compare --probes @probes
  values: { "probes": [ { "sessionId": "<caller-session>", "toolId": "node:<node>/exec", "args": { "command": "true" } } ] }
```
</foxwarm-if>
<foxwarm-if master-node="false">
```text
config explain-auth --probes @probes
  values: { "probes": [ { "sessionId": "<caller-session>", "toolId": "node:<node>/exec", "args": { "command": "true" } } ] }
```
</foxwarm-if>

<foxwarm-if master-node="true">
Without `policyFilePath` it explains the active policy. A candidate replaces only the global layer and is never installed. Scripted policies are expanded first, so converting between hand-written rules and a `script` produces an empty `ruleDiff` when the expanded rules match. `compare` adds per-probe `active`/`candidate`/`changed` (the final decision differs) and a `ruleDiff` of normalized rules by ID (`added`, `removed`, `changed`, `moved`, and a changed `defaultAction`); layout-only YAML changes are not reported, and omitted IDs (`rule-N`) shift with position. The caller needs the builtin grant plus master `read` of the active policy and of the candidate. Up to 256 probes per call. A probe may carry a `label` (up to 200 characters) that is echoed in its result row. `--compact` returns one short row per probe: `index`, `sessionId`, `toolId`, `decision` and `rules` (the layer, rule ID and decision of each layer that matched a rule or did not allow), or `active` and `candidate` of the same shape plus `changed` with `--compare`, and `error` for a probe that failed; it leaves out the facts and rule details. Results beyond about 40,000 characters are saved to a file by the tool output limit, so a batch of hundreds of probes reads best compact or from a ToolScript, which can select from the result before returning it.
</foxwarm-if>
<foxwarm-if master-node="false">
It explains the active policy, including the operator's restrictions. A candidate file comes from the Agent folder and replaces only the global layer in the comparison. Scripted policies are expanded before comparison. `compare` adds per-probe `active`/`candidate`/`changed` (the final decision differs) and a `ruleDiff` of normalized rules by ID (`added`, `removed`, `changed`, `moved`, and a changed `defaultAction`); layout-only YAML changes are not reported, and omitted IDs (`rule-N`) shift with position. The caller needs the builtin grant and read access to the active policy. Up to 256 probes per call. A probe may carry a `label` (up to 200 characters) that is echoed in its result row. `--compact` returns one short row per probe: `index`, `sessionId`, `toolId`, `decision` and `rules` (the layer, rule ID and decision of each layer that matched a rule or did not allow), and `error` for a probe that failed; it leaves out the facts and rule details. Results beyond about 40,000 characters are saved to a file by the tool output limit, so a batch of hundreds of probes reads best compact or from a ToolScript, which can select from the result before returning it.
</foxwarm-if>

## Diagnose a denial

1. Identify the real caller: internal Agent/Session or verified external identity. WebUI bindings do not change internal Session tool authority.
2. Resolve the concrete source/name/server and actual Node from the tool descriptor or `ctl` command. Inspect normalized arguments and source-specific path facts, not just the wrapper name.
3. Walk enabled rules from the beginning. Check all conditions in the first matching rule; later entries are irrelevant once it matches.
4. If no rule matches, apply the internal default or external deny fallback.
5. If policy allows the call, examine Agent-local layers, Node readiness/capabilities, own-attachment restrictions, and tool-local validation. Generic allow cannot override them.
<foxwarm-if master-node="true">
6. For a direct edit to `state/tool-authorization.yaml` outside `set_config` or the Management Center, allow the ten-second recheck window.
</foxwarm-if>

| Symptom | Checks |
| --- | --- |
<foxwarm-if master-node="true">
| Setter denied | Current setter permission and current master read permission for the exact candidate |
</foxwarm-if>
<foxwarm-if master-node="false">
| Setter denied | Current setter permission and permission to read the candidate from the Agent folder |
</foxwarm-if>
| Candidate rejected | Strict field names, version, duplicate IDs, bounded sizes, scalar operators, supported path variables, registered Session-target family, or policy `script` syntax/runtime/determinism error (check the reported script line or output `rule[i]`, and confirm the platform ships the ToolScript worker) |
| Call waits or returns `tool_approval_*` | An `ask` rule or default matched: decide in the WebUI dock, or check `approvers`, the identity's Session scope and `timeoutSeconds`. `tool_approval_unavailable` means the ask applied to an internal step, the call's targets kept changing while it waited, or the Session's pending limit was reached |
| Tool is visible but call denied | Discovery is conservative; argument/path/target conditions are checked strictly at invocation |
| External call unexpectedly allowed | Earlier identity-neutral/broad allow rules; `defaultAction: allow` alone is not the cause |
| External Session rule never matches | Use `args.sessionId` for the target; do not add a Node target to a Node-less operation |
| Policy unavailable | Read permissions/I/O or malformed active YAML; failures close the current turn rather than falling back to an expired policy |

Do not repeatedly retry a mutation with unknown outcome. Diagnose from safe evidence and report the exact blocked boundary when current authority does not permit repair.
