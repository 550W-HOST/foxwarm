# Unit: WebUI Tool authorization panel

Files: packages/webui/src/components/ToolAuthorizationPanel.tsx, packages/webui/src/components/ApprovalRulesList.tsx, packages/webui/src/components/PolicyExamples.tsx, packages/webui/src/policyExamples.ts, packages/webui/test/policyExamples.test.mjs, packages/webui/test/mainHostApprovalReview.e2e.mjs, packages/webui/test/mainHostApprovalRules.e2e.mjs, packages/webui/src/components/ManagementAgentsDialog.tsx, packages/webui/test/mainHostSetupAuthorization.e2e.mjs, packages/webui/test/mainHostSetupManagementPolicy.e2e.mjs

## Purpose

The Tool authorization section of [Setup](./webui-setup-view.md): the global policy's YAML editor and its first-policy template. Routes and policy semantics belong to [tool authorization](./tool-authorization.md#setup-editor); the shared editor and save behavior belong to Setup.

## Behavior

- The header switches between Policy and Approval rules. Switching keeps the policy draft mounted. A Node permissions link selects Policy. `ApprovalRulesList` loads [managed rules](./tool-operation-approval-staging.md#approval-rules) on entry and refresh. It shows condition, scope, expiry and status in columns, stacked in narrow panes. Source expands in place with the original trigger, administrator, Session and any reason for inactivity. Confirming Revoke removes one rule; a later approval can set a different duration. A Session scope shows the Session's name (`sessionName`, `sessionExists` in the list response) and links to it. A link from an approval in a conversation (`ManagementFocus` `{approvalRule}`) opens this view on that rule with its source expanded, or says that the rule no longer exists.
- Saving the policy dispatches `INSTALLATION_RULES_CHANGED`, which the Agents section's Rules tab listens to; that tab also reads the policy again whenever it is shown.
- `ToolAuthorizationPanel` loads on mount and Refresh, preserving drafts and their base revisions. A save conflict keeps edits; **Reload policy** or Cancel then fetches the current revision. Below the description, one line says the page needs no change in ordinary use and how to be asked before commands run. An absent policy explains the defaults and shows the [starter](#d-setup-authorization-entry) and the [management Agents template](#d-setup-management-agents). Save and Ctrl/Meta+S skip unedited text. Load, preview and save reveal located errors only in the matching document. Scripted drafts use **Preview rules**. The collapsible `RuleList` below `SaveBar` shows the server expansion and any non-allow default or preview error; saved policies also show load warnings and expose the list for [ineffective rules](./tool-authorization.md#setup-editor).

## Tests

- `mainHostApprovalReview.e2e.mjs`: file changes in the approval card, tabs, buttons on a phone, the rule link after a reload, inserted examples in both editors, the refreshed Rules tab, and New agent's discard question and Read-only preset.
- `policyExamples.test.mjs`: where an example goes in each shape of document.
- `mainHostApprovalRules.e2e.mjs`: approve with a rule, inspect its source, revoke, and surface a save failure while the call completes.

- `mainHostSetupAuthorization.e2e.mjs`: `explain-auth` on starter rules, Node navigation and draft retention, field focus, self-only badges, scoped denial, absent and invalid policies, immediate activation, stale revisions and Reload.
- `mainHostSetupManagementPolicy.e2e.mjs`: the management Agents template drafts without saving, waits for unsaved edits, loses to a policy installed meanwhile, and once saved allows `set_config` only for the chosen Agents (all three targets; later and descendant Agents denied) while inbound MCP stays denied. `FOXWARM_SCREENSHOT_DIR` saves its steps.

## Function index

- `ToolAuthorizationPanel` — loads and saves the policy with its revision, offers Reload after a refusal and reports the absent or unusable active file.
- `policyExamples`, `policyStarter`, `insertPolicyExample` (`policyExamples.ts`) — the one source of the example rules, the commented starter made of them, and their insertion into a draft; `PolicyExamples` is the menu and documentation link.
- `managementPolicy` (`ToolAuthorizationPanel.tsx`) — writes the management Agents template's YAML; `ManagementAgentsDialog` picks its Agents, dropping ones deleted since the draft and adding the ID to a differing display name, and states its scope.

## Design Decisions

### D-setup-authorization-entry

(user, 2026-12-21) An empty Tool authorization editor offers three localized, commented examples: read-only Node access first, then command and directory-write approvals (first match wins). A Node row's **Permissions…** opens it with the exact Node ID via `ManagementFocus`. The Node selection lasts for that visit. Only an untouched starter follows language and target changes; drafts and saved documents show the selector alongside.

[2026-12-29] Both rule editors (the policy and an Agent's own layer) also offer **Insert example** with the same three rules and a link to the website's access control page. An example only changes the draft. It goes after the last deny, or first when there is none, so what a deny decided stays denied. An earlier allow or ask can still match first, and after a closing deny the example has no effect until it is moved up; the comment inserted with it explains the order. The text around it stays as written, comments included, and a layout the insertion can't handle is refused rather than broken. It is unavailable while the YAML has errors or a script generates the rules.

### D-setup-management-agents

(user, 2026-12-24) Full trust stays the default. While no policy exists, **Choose management Agents…** offers an opt-in first policy instead of a permission mode or an administrator role: the dialog writes ordinary global YAML into the editor, and only the existing Save installs it. The draft keeps `defaultAction: allow`, allows `config.write` (`config`, `models`, `tool-rules`) for the chosen Agents, then denies it without a caller selector, so Agents created later are covered. Agents created by a management Agent aren't management Agents.

- It replaces only the untouched starter or its own unedited draft. Other edits must be cancelled first, an existing policy hides the entry, and a policy installed meanwhile makes the save fail as a stale revision.
- No other operation is restricted; limits on MCP, Node and secret management are undecided. Agents with command or file-write access on `master` can still edit the configuration files, and the dialog says so.
