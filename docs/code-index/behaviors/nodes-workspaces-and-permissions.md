# Behavior: Nodes, workspaces, and permissions

For developers and Agents changing execution placement, filesystem access, or Node lifecycle. A Node names an execution environment; a Session selects one, and a Provider exposes or manages it. None of these facts alone grants permission, creates an exclusive workspace, or establishes an operating-system sandbox.

Product atlas journeys that show this behavior: [J08 agents](../units/product-atlas.md#j08-agents), [J13 nodes](../units/product-atlas.md#j13-nodes), [J14 files-code](../units/product-atlas.md#j14-files-code).

## Selection routes operations, not the whole Session

**Governing placement constraint; directly selected.** A Node is an execution environment for supported capabilities, not a replacement Session owner or a permission identity. Provider composition and authenticated transports implement that distinction while Session history/control stay with their exact owner.

Session conversation and [turn ownership](./messages-and-turns.md#which-boundary-am-i-observing) do not move to a remote Node when `currentNode` changes. Placement follows the resolved operation:

| Operation | Observable placement |
| --- | --- |
| Direct `read`, `write`, `edit`, `exec`, or `browser_*` | Uses the Session's selected Node. At `master`, uses the local handler; elsewhere, requires that exact Node's capability. |
| `ctl tool call` with `--source node` | Uses its explicit `nodeId`, or the current Node if omitted. An explicit other-Node call does not import the current Node's cwd. |
| Agent memory tools | Use the Agent's memory on Main, not an arbitrary `memory/` directory on the selected Node. |
| Session, Task, topology, and Provider lifecycle operations | Retain their operation-specific owners. Selecting a Node does not turn management tools into remote shell tools. |
| `send_file.node`, `image_write_to_file.node` | Select a file source or destination for a compound operation; delivery/image lookup still has its own owner. |
| File-backed ToolScript `node` | Selects where to read the script, not where its VM runs. Nested calls independently resolve placement and permissions. |
| Code and browser Terminal | Use their own explicit Node/path targets and fixed backend services, not implicit model-tool dispatch. |

The canonical Node-capability set is deliberately narrow. A builtin cannot become a Node tool just because it touches files or has a parameter named `node`. An unavailable Node or unsupported capability fails at that target; it never silently executes on Main. See [placement and compound operations](../threads/tool-dispatch-node-execution.md) and [canonical target resolution](../threads/tool-dispatch-authorization.md#d-dispatch-resolved-target).

### Selecting another Node clears the cwd

- Model-tool `node({ action: "select", nodeId })` validates the target, commits it to the current Session, and **clears the previous cwd**. Subsequent environment calls use the new Node's default until a cwd is established. Failed selection in an ordinary model batch skips unstarted later calls; completed effects remain. ToolScript has its ordinary explicit control flow instead of that model-batch skip rule.
- [2026-12-21, user decision, replacing cwd retention] The user `/node` command and administrator Chat Node picker clear the cwd the same way when the Node really changes, so later calls start in the new Node's default directory; a path from one machine rarely means anything on another. Selecting the current Node again leaves the cwd alone (`SelectNodeAsync(keepCwdWhenUnchanged)`). (user, 2026-12-21) The picker commits only a confirmed exact-owner response, does not send a chat message or start a model turn, and keeps an unavailable current ID visible rather than substituting `master`. Editor workspace Sessions keep their own rule: load selects the project Node and project root again.

[2026-11-10] Legacy isolation no longer restricts selection; a migrated Agent's generated layer denies `node` selection. The model cannot use selection to escape the binding; administrator/user controls retain their existing validation. These differences are owned by [selection prerequisites](../threads/tool-dispatch-authorization.md#d-dispatch-node-selection-batch-prerequisite) and the [Chat Node picker](../units/webui-chat-composer.md#d-composer-session-node-picker).

## Paths belong to an environment and an operation

**Governing interpretation constraint with real caller compatibility.** Resolve paths in the environment and base directory promised by the particular operation. The shared path/file primitives implement those meanings; a selected Node or convenient host filesystem API must not reinterpret another endpoint's path.

A useful file locator is **Node plus path**, with the relevant base directory when the path is relative. The same spelling on two Nodes need not refer to the same bytes. A Session cwd is neither file ownership nor an authorization boundary. Multiple Sessions may share a Node and directory; selection creates no lease or worktree.

| Path situation | Consequence |
| --- | --- |
| Native Main/CLI file tools | Relative paths use Session cwd, otherwise the target's Agent directory. Absolute and home-relative paths retain native meaning. |
| Native Agent-owned exec | Explicit `cwd` takes precedence over Session cwd, then the environment's default: the Agent directory on Main and the .NET CLI, the process directory on the TypeScript CLI, and the Provider/Shell default elsewhere. Reported cwd synchronization supplies the later file/exec default; use explicit cwd for a known target rather than relying on a preceding parallel shell call. History records each run's [Node and cwd](../threads/tools-permissions-and-exec.md#d-exec-placement-record) as evidence, not as a default. |
| Native Main/CLI Agent paths | A leading `$fw_agentdir` or `$fw_tmp` resolves on the target Node. Exec children receive the corresponding actual Agent paths; changing cwd does not change the Agent root. Other leading `$` path names are rejected; shell command text still follows shell expansion. |
| Primitive Provider paths | Ordinary paths are opaque to Main and interpreted by the Provider. Relative file/exec placement uses its supplied context/defaults; native Agent-root tokens are unsupported. Policy directories can't be checked there, so an allow rule with a directory never matches and a deny or ask rule does ([directory rules](../units/remote-directory-rules.md)). |
| `copy_between_nodes`, `send_file` and `image_write_to_file` relative paths | One rule, applied per endpoint: the Session cwd when the endpoint is the Session's current Node and a cwd is set, otherwise that Node's default directory (the Agent directory on Main and CLI Nodes; the environment's default for a Provider). Main sends the cwd only for the current Node: as `sessionCwd` on the transfer frames to CLI Nodes, as `context.cwd` to Providers. A Node that does not know `sessionCwd` ignores it and keeps resolving against its Agent directory until updated. Each endpoint resolves separately. |

Exec `cwd` on a Provider Node is the one exception to the rule above: a relative explicit `cwd` goes to the Provider unchanged and is resolved against its own default directory, because Provider paths are opaque to Main. Prefer explicit locators at cross-Node boundaries. [Attachment storage and file delivery](./files-images-and-attachments.md#storage-does-not-follow-every-node-selection) have their own placement rather than following every selection. Successful native file-tool results retain their actual resolved Node/path for Code actions; older relative-path records must not be reinterpreted using today's cwd. Detailed rules remain in [native paths](../threads/tool-dispatch-node-execution.md#d-dispatch-native-agent-paths-and-code-targets), [transfer semantics](../threads/tool-dispatch-node-execution.md#d-dispatch-generic-node-transfer), and [file delivery](../units/shared-file-delivery.md).

Updating an existing native file through overwrite, exact edit, or patch Update retains its existing permission bits. Configuration and Session-authority installers have separate replacement contracts; this native-file rule does not make ordinary updates atomic. File operations retain ordinary filesystem consequences: `write` protects existing files unless overwrite is explicit and creates missing parents only with `createDirs`; exact `edit` requires one match. Multi-file patches apply sequentially and may leave earlier operations applied when a later one fails. Cross-Node copy may leave a partial destination after failure. Shared semantics do not add transactions, rollback, or permission to overwrite. See [shared file semantics](../threads/tool-dispatch-node-execution.md#d-dispatch-shared-file-semantics).

## Authority has several independent boundaries

**Governing constraints with distinct bases.** Direct product decisions keep administrator operation targets separate from scoped identities and internal tool policy; authenticated transports and retained access data independently constrain who can act. Node selection, Agent inheritance and process placement are not grants of authority. Designs below must evaluate their actual caller and effect rather than invent a universal principal rule.

| Boundary | What it decides | What it does not establish |
| --- | --- | --- |
| Node environment | Available filesystem/process/browser capabilities and their actual effects. | Agent identity, tool authorization, or OS/network containment merely from its Node label. |
| Generic tool policy | Whether this caller may perform this resolved capability with these arguments, paths, and actual Node effects: allow, deny, or ask for an approver's decision first. | Bypass of structural checks, service availability, or the environment's own restrictions. |
| Entry identity | Authority granted to an authenticated inbound MCP or scoped WebUI caller. | A fabricated internal Agent or automatic permission for the runtime Agent in an accessible Session. |
| Member WebUI | [Session-based Code and PTY access](../threads/code-integration.md#d-member-node-access) on a work Session’s current Node with free execution and the requested service. | Node management, a grant carried to another Node, or OS-level separation between users. |
| Administrator WebUI | Existing full-access instance administration and its fixed Code/Terminal routes. | A model tool-policy decision on behalf of a selected Session. |

Legacy isolation is retired: formerly isolated Agents are migrated at startup to a generated local layer. Generic policy can restrict any Agent; an allow passes that layer only. Path checks cover existing static symlink prefixes but are not a race-proof OS sandbox. Actual container, filesystem, process, or network isolation depends on the environment supplied by its operator/Provider. See [permissions](../modules/dotnet-tools.md), [policy evaluation](../threads/tool-dispatch-authorization.md#d-dispatch-generic-tool-authorization), and [entry identities](../units/dotnet-access-identities.md).

Restricted text ingress must classify commands consistently with the actual dispatcher: alternate supported whitespace or mention forms cannot grant management effects, and ordinary non-command text must remain ordinary input. This concerns the [scoped WebUI entry boundary](../modules/webui.md#d-webui-identity-session-scope), not administrator selected-Session authority. The concrete admission and command paths are in [WebUI](../units/dotnet-webui-core.md) and [Router ingress](../units/message-routing.md).

A [skill run grant](./automation-and-scheduled-work.md#run-a-skill-as-a-configured-session) admits one delegated invocation. The execution Session's live policy and each resolved Node's service boundaries govern its effects.

### Discoverable is not necessarily invocable

Discovery, default schema injection, strict authorization, and execution are separate stages:

1. Discovery projects available capabilities through current policy and structural visibility. A definite denial is hidden; an argument-dependent possible allow may remain visible. The model's Node list is part of this stage: it lists the current Node and Nodes where a Node tool or file transfer might be allowed; selection and management alone do not list a Node. Administrator Node surfaces are not filtered. See [Node list visibility](../units/node-list-visibility.md). The model's Session list and `list_agents` likewise show its own Session and Agent plus those its policy might let it read, message, assign to, stop, rename or manage; see [Session and Agent list visibility](../units/session-list-visibility.md).
2. Invocation resolves the actual builtin, MCP server, or Node capability. `ctl` and ToolScript do not substitute their wrapper identity for the concrete operation.
3. Strict authorization evaluates the actual arguments and affected endpoints. A multi-Node allow must cover every endpoint; a matching Node deny can stop the operation. An `ask` outcome makes the call wait for an approver; discovery treats it as possibly invocable ([approval waits](./execution-and-waiting.md#a-call-can-wait-for-approval)).
4. The target still validates its own paths, advertised capabilities, connection, and service requirements. A visible tool may therefore reject a particular request.

An authorized operator can ask how stages 2–3 would decide a call by an existing Session, or how a candidate policy would change that, with the hidden [`explain_tool_authorization`](../units/tool-authorization.md#authorization-explanation) builtin. It does not run stage 4.

The [programmatic consumer](./automation-and-scheduled-work.md#what-does-the-program-consume-and-what-does-the-model-receive) can receive structured discovery descriptors in addition to readable output; this does not widen invocation authority. Conversely, omission from the default model schema does not mean removal: supported hidden tools may be found through discovery and invoked when authorized. A Node listed as connected may be protocol-incompatible or lack a requested capability. These are different failures, not reasons to fall back to Main. See [unified discovery](../units/tools-registry.md#d-tools-unified-discovery) and [resolved authorization](../threads/tool-dispatch-authorization.md).

## Node authorization forests

**User goal:** granting a Node can cover its authorization subtree. **Approved derived design:** Main owns explicit parent relationships, independently of physical hosting. **Review-selected rules (2026-10-30, subject to user revision):** the selectors, delegation, lifecycle and admission limits below implement that goal.

### Parent relationships

`parentNode` describes delegated tool scope, not physical hosting or isolation. Roots have no parent; `master` has no implicit children. Native parents are assigned through `node_create_auth_token(parentNode:P)` and can be changed through the administrator Node parent endpoint. Executable Node parents default to startup-only `nodeProviders.<id>.parentNode`. An opt-in dynamic Provider can accept an explicit same-Provider parent at creation; Main persists that edge across restarts. Model tools and Node clients cannot reparent existing identities. Missing parents, cycles and malformed ancestry are rejected; known offline ancestors remain valid.

### Selectors

These meanings apply to both global and Agent-local rules:

| Selector | Matches |
| --- | --- |
| Bare ID or literal `*` pattern | The endpoint or any matching ancestor: a parent grant covers its subtree. |
| `{exact: ID}` or an exact-ID list | Only the named endpoint(s). |
| `{current:true}` | Exactly the initiating Session's selected Node. |
| `{provider: ID}` | The endpoint's exact provider namespace. |

Rules retain ordered first-match evaluation and the original initiator's facts. A multi-endpoint allow must cover every endpoint in one rule; a deny needs any endpoint. Separate allows are not combined. Discovery visibility is not execution permission. Incoming Node history, message and event access remains exact selected/bound Node plus the existing per-exec completion grant; Agent-local layers apply after it.

### Delegation

- Credential creation, executable create and fresh explicit-ID ensure require permission for that concrete operation against the parent before effects. Read/exec permission alone does not grant delegation. Credential creation also retains its Main file-path restrictions.
- A caller whose Agent has `createdBy` must name a parent for a new identity and an explicit ID for ensure. Existing-identity ensure requires permission for that identity and preserves its parent, without requiring a prior list call.
- Top-level Agents may create roots by omitting the parent and retain omitted-ID ensure. Without an ID, ensure has no advance Node-subtree target check; existing non-subtree policy still applies.
- Ordinary inbound MCP keeps root pairing support but gains neither executable lifecycle access nor internal Agent authority. Delegated internal callers use parented private credential creation instead of root pairing.

### Removal and limits

- Descendants block ordinary native revocation and executable destroy. Native `node_remove(cascade:true)` requires removal permission for every member before any revocation or disconnect; one denial leaves the whole subtree unchanged. Native cascades containing executable-provider Nodes are rejected. The caller can request `destroy(cascade:true)` within a single executable Provider after authorizing every member, deepest first for effects. External failures stop the sequence with a list of confirmed removals.
- Native revocation disconnects approved connections; it does not terminate clients, destroy environments or rebind Sessions. External effects are not rolled back or automatically replayed.
- Referenced parent names remain reserved. Unclaimed pairings cannot be parents; native rename requires a detached, descendant-free identity. Disappeared provider parents remain known offline while referenced and are pruned once unreferenced.
- `nodeTree.maxDepth` defaults to 16, with root depth zero; `nodeTree.maxChildren` defaults to 256 direct children. Both are nonnegative admission limits. Lowering them does not invalidate unchanged existing edges.

### Upgrade implications

Without parent edges, existing Node selector matches are unchanged. Adding an edge can make an earlier parent allow shadow a later child deny, or extend a parent deny to descendants. Review rule order and use `{exact: ...}` for self-only grants; Foxwarm does not rewrite policy intentions. Older Main binaries that ignore ancestry are unsafe readers of state using these relationships, so downgrade requires an explicit compatible-version/state decision.

Implementation owners: [native registry mutations and cascade](../units/external-nodes.md#registry-mutation-and-subtree-removal), [provider inventory and lifecycle admission](../units/dotnet-node-providers.md#ancestry-admission-and-lifecycle), and [resolved authorization facts](../units/tool-authorization.md#policy-selectors-and-authoritative-facts).

## Lifecycle and platform differences are explicit

Inspect a Provider's advertised operations, parameter schemas, and retention description before create/ensure/destroy. Core routes lifecycle to the exact Provider; it does not prescribe that destroy deletes data, releases every external resource, or stops processes in every backend. A migrated Agent's generated layer denies select/create/ensure/destroy through this management surface. Selection and inspect are not lifecycle creation.

Revoking an authenticated Node with `node_remove` is different again: it removes approval and disconnects the active runtime, but does not stop the client, destroy its environment, delete files, or rebind Sessions/Agents. Persisted selection can therefore name an unavailable Node. See [Node management](../modules/dotnet-nodes.md).

| Environment or surface | Observable difference or current limit |
| --- | --- |
| Native Main and authenticated CLI Node | Share canonical file behavior, but paths, home, installed programs, OS permissions, and optional capabilities remain target-local. Native exec launches Bash on POSIX and PowerShell on Windows; command syntax is not translated. Windows native Agent environment variables are case-insensitive; POSIX variables are not. |
| Primitive executable Provider | Core derives file tools from read/read-write primitives and exec from optional process backends with same-Node logs. No resident custom tool is implied. A Provider may additionally declare the fixed Code/Terminal services (`vscode-fs`, `vscode-git`, `vscode-pty`) and serve them over its [optional persistent service channel](../threads/tool-dispatch-node-execution.md#d-dispatch-provider-service-channel); without that declaration the Node has no Code/PTY support. Provider-qualified Node IDs remain intact across routing. |
| Shell HTTP Node | Exec-only, with bounded output samples and no persistent full-log/restart-reconciliation guarantee. |
| Code integration | Uses slash-based URI paths. Managed Windows Main maps absolute native drives to `/C:/...` (and the drive root `/C:`) at the Code boundary; native Session/tool paths stay native. UNC/device mapping is unsupported. See [Code URI mapping](../threads/code-integration.md#d-code-real-path-uri). |

Execution interruption, background retention, and transport-specific completion limits belong to [execution and waiting](./execution-and-waiting.md), not to Node selection. Browser surface/resource lifetime belongs to [Workbench and Chat](./workbench-and-chat.md), with service mechanics in [Code integration](../threads/code-integration.md).
