# Unit: webui-agent-creation

Files: packages/webui/src/agentTemplates.ts, packages/webui/src/components/AgentTemplateChooser.tsx, packages/webui/test/mainHostAgentTemplates.e2e.mjs, packages/webui/src/agentPermissions.ts, packages/webui/src/temporaryAgents.ts, packages/webui/src/components/AgentPermissionPicker.tsx, packages/webui/src/components/AgentSettingsSummaries.tsx, packages/webui/src/components/TemporaryAgents.tsx, packages/webui/src/components/useAgentSkills.ts, packages/webui/test/agentPermissions.test.mjs, packages/webui/test/mainHostAgentCreation.e2e.mjs
Secondary files: packages/webui/src/agentCreation.ts, packages/webui/src/createAgent.ts, packages/webui/src/components/AgentCreationMenu.tsx, packages/webui/src/components/AgentSettingsFields.tsx, packages/webui/src/components/SystemAgents.tsx, packages/webui/src/components/SystemView.tsx, skills/agent-management/references/memory-templates/restricted-worker.rules.json, skills/agent-management/references/memory-templates/channel-assistant.rules.json

## Purpose

The purpose templates New agent starts from, what it can choose beyond names and placement (memory source, skill copies, permissions), how an existing Agent's permissions are summarised and replaced, and the cleanup of [temporary Agents](../behaviors/sessions-and-agents.md#temporary-agents). The form itself follows [D-webui-agent-settings-form](./webui-system-agents.md#d-webui-agent-settings-form); the routes are in [dotnet-webui-agents-setup](./dotnet-webui-agents-setup.md).

## Key Exports

- `agentPermissions.ts` — `PERMISSION_TEMPLATES` (imported from the agent-management skill at build time), `describeAgentRules` (what a stored layer amounts to), `chosenRules` (the layer a choice stands for), `uncopiedAncestors`, `rulesNamingAgent`, `hasOwnLayer`, `isAllowlistLayer`, `expandedAgentRules`, `joinNames`.
- `createAgent(request)`, `AgentPartlyCreatedError` (`createAgent.ts`) — the one creation request, used by the App, the embedded sidebar and Management. `agentCreation.ts` keeps the logic without requests, including `buildAgentCreationBody`, and loads without a browser.
- `AgentPermissionPicker` — the choice, its explanation and its warnings. `AgentPermissionsSummary` and `AgentSkillsSummary` — the inspector's counterparts.
- `cleanableAgents`, `cleanUpAgents`, `deleteAgent`, `isFinishedTemporary` (`temporaryAgents.ts`); `FinishedTemporaryAgents`, `TemporaryAgentCleanup` (`TemporaryAgents.tsx`).
- `useAgentSkills(agentId)` — the skill listing with refresh on return, shared with the Skills tab.

## Purpose templates

[2026-12-29, user decision] New agent first asks what the Agent is for. Each template shows a sample result, what it does first, its permissions with the reason, its schedule and what it needs, before anything is created. Blank agent is one click away and gives the plain form; Copy an existing agent opens it with memory and permissions set to copy.

- [2026-12-31, user decision] The built-in templates are Project lead, Weekly check, Channel assistant and Topic watch, in that order, so Project lead is the one shown first. It replaces Code review and Docs upkeep, which were too narrow: one general template whose main Session organizes the work, delegates it to child Sessions, checks and reports. It suggests further Agents when they are useful (a worker for the child Sessions, a shared Agent for common memory, roles such as product and testing) and creates them only after the user agrees. It has no extra limits, because it creates Sessions and Agents, changes files and runs commands, and it needs no separate Node. How it builds that structure is in the agent-management skill, `references/LEAD-AND-WORKERS.md`; the memory only points there.
- Built-in templates are files of the agent-management skill, `references/agent-templates/<id>/`: `template.json` (suggested ID, icon, permission preset or `none`, whether a directory is required, its one question, cron, needs) and `en.md`/`zh-CN.md`, whose front matter is UI copy and whose body is the memory. Main reads them from the bundled skill, so models and the form use the same files and the WebUI bundle doesn't carry them.
- [2026-12-29] An installation's own templates live in the [shared skills directory](./skills.md), `@skills/agent-templates/<id>/`, in the same format. That directory already has editing in Code, import, backup and write permissions, and a folder without `SKILL.md` isn't a skill. `GET /api/agent-templates` (`Skills.AgentTemplatesAsync`) returns the files of both kinds as they are; `readAgentTemplates` parses them, lists the shared ones after the built-in ones and says why one can't be used; Main names a cron it would refuse (`invalidCron`).
- The form always shows the working directory. It is required only with `directory: true` and marked optional otherwise: Project lead can be created before the project has a directory, and its memory asks where files go before writing any.
- A template uses an existing permission preset, or `none` for no rules of its own, and never widens one. What the memory asks for but the preset doesn't enforce ("don't change code") is stated as such in `permissionReason`.
- **Needs** are checked against the installation: a Node other than master, an enabled and configured chat channel, a default model that searches the web (`defaultModelSearchesWeb` of `GET /api/agent-templates`, from the configuration in effect; unknown shows no state). A missing one is named with a link to its section, and doesn't block creation. [user decision] On an installation with only master the user adds a Node or chooses wider permissions in the form; Foxwarm doesn't widen them by itself.
- The form is the shared one, without description, skills and the folded defaults: Node and directory come first. The first online Node other than master is filled in when the template needs one. The memory shows the answer in place and stops following it once edited; an optional question left empty takes its line out. The question shows only while its answer changes the memory: not after an edit, nor with copied or shared memory. The timer's message is shown in full in the template and beside its checkbox, because it can change files and doesn't depend on the memory.
- Create makes the Agent with `initialMemory` and `rules`, puts the first message in the main Session's composer unsent, then creates the timer, only when it was checked. A timer that can't be created is reported on the created Agent. Nothing records which template an Agent came from.

## Permissions

- Choices: No extra limits (default), Read-only, Restricted worker, Chat assistant, Same as an agent, and for a new Agent Custom. A template shows what the Agent can and can't do in fixed plain sentences; the rules themselves stay behind Show rules. **When a template changes, check these sentences against it.**
- The choice only fills `rules`, so nothing records which preset or Agent a layer came from. A layer equal to a template, whatever its key order, is described as that preset. A copy sends the source's stored form, including `{ script, data? }`; an Agent whose layer is invalid can't be a source. The source's rules are the ones it had when it was chosen: the form explains and submits that copy, whatever a list refresh brings.
- Whether an Agent has a layer follows the stored form (`hasOwnLayer`, Main's `HasLocalLayer`), so a script that generates no rules still counts, for the Agent and as an uncopied ancestor.
- A copy says what it leaves out, and only when something is missing: creator ancestors of the source with rules of their own (those that already bind the target are not missing), and enabled installation rules that name the source or its Sessions. The second test mirrors Main's `GlobalRulesNaming`: `match.session` holds exact IDs and only the shorthand `session` takes wildcards. Rules that name the target too are left out, since they apply there anyway. A policy that can't be read is reported as unchecked, with Retry.
- [2026-12-29] Read-only (`read-only.rules.json`) is the preset for an installation whose only machine is master: it reads files on the Session's current Node, its own history and skills, reports to its parent and updates its own Tasks. A first deny keeps Node tools on master out of Foxwarm's `state` directory (`${stateDir}`, wherever `agentsDir` is configured). Any other file the server's account can read stays readable, including other Agents' files, and the form says so. Scripts may run because each call they make is checked against the same rules. `SkillAccessTests.ReadOnly` checks the matrix, including `ctl` forms and nested calls.
- The other two templates refuse everything on master, where new Sessions start by default. The picker warns when the Agent would start there, and New agent then opens Session defaults.
- Custom creates the Agent without rules and opens its Rules tab instead of its main Session; the form says it has no extra limits until then.
- In the inspector, Change permissions replaces the whole own layer through `PUT /api/agents/{id}` `{rules, expectedRules}` after a dialog that names how many rules go. `expectedRules` is the layer the dialog described. When another one is stored by then, Main refuses, and the dialog describes the current layer and asks to confirm again; a list refresh that brings a change does the same.

## Unsaved input

[2026-12-29] Once anything is filled in on New agent, Escape, a press outside, Cancel, the close button and going back to New session first ask whether to discard it (`useConfirm`, with the wording of the channel dialog's buttons). An untouched form, and one whose Agent was already created, closes at once.

## Memory and skills

- Memory starts empty or from the template (`initialMemory`), is copied once (`copyMemoryFrom`) or stays shared (`inheritAgent`). Copying is an action at creation, so the inspector shows only the share.
- Skills to copy come from the own and inherited skills of any Agent (`copySkills: [{agent, name}]`, `agent` being the Agent whose lookup finds the skill). Several source Agents may be used; a name equal to, inside or around a chosen one is disabled, as Main refuses overlapping destinations. An existing Agent has no copy route, so the inspector only counts its skills and links to the Skills tab.

## Creation that stopped halfway

A `409` with `agentCreated: true` means the Agent exists although a later step failed. The dialog then replaces the form with that statement and the error, offers View agent, and can't submit again. Agent and Session lists are read again either way.

In the embedded sidebar, View agent and a Custom creation send `open-agents` with the Agent and tab; the [Code extension](./vscode-web-extensions.md#foxwarm-webui) passes them on to its Agents editor.

## Temporary Agents

- A temporary Agent is finished when Main reports `archived`, or when it has no Session because its child was never created. Finished ones fold into one group under the creator tree, newest activity first when open, and aren't offered for a new Session unless requested by name. One that an unfinished or ordinary Agent was created by or shares memory from stays in the tree, since Main would refuse its deletion.
- Clean up deletes through the ordinary per-Agent route, filling in `confirmAgentId`: Agents that depend on others first. The confirmation lists each Agent with its Session count and folder and asks for no ID. Each request sets `finishedTemporaryOnly`, so Main keeps an Agent that works again by the time its turn comes; one that is already gone is skipped. A failure doesn't stop the rest; the dialog then stays open with the remaining Agents, their current Session counts and the reasons.
- Deleting one temporary Agent from its Settings uses the same confirmation without that condition. The form offers no way to create a temporary Agent: they exist for delegated work.
