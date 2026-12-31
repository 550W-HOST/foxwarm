# Unit: VS Code Web package and extensions

Files: packages/vscode-web/workSession.ts, packages/vscode-web/README.md, packages/vscode-web/package.json, packages/vscode-web/code-oss-version.json, packages/vscode-web/yaml-extension-version.json, packages/vscode-web/Dockerfile.code-oss, packages/vscode-web/scripts/build-code-docker.mjs, packages/vscode-web/scripts/build-code-oss.mjs, packages/vscode-web/scripts/prepare-assets.mjs, packages/vscode-web/scripts/prepare-yaml-extension.mjs, packages/vscode-web/scripts/yaml-extension-assets.mjs, packages/vscode-web/foxwarm-fs/, packages/vscode-web/foxwarm-terminal/, packages/vscode-web/foxwarm-scm/, packages/vscode-web/foxwarm-webui/, skills/webui-markers/SKILL.md
Secondary files: package.json, .gitignore, Dockerfile

## Purpose

Owns optional workbench-asset preparation plus the four Foxwarm browser extensions that provide filesystem/workspace, backend terminal, read-only SCM/commit, and embedded Foxwarm WebUI behavior inside official Code for the Web.

Cross-module contract: [Code integration](../threads/code-integration.md).

## Asset preparation

- `npm run build:code` builds the pinned MIT Code - OSS source in the dedicated Node 24.18.0 Docker builder, matching the pinned upstream `.nvmrc` minimum, and publishes required ignored assets.
- `build:code:local` is the explicit host-native alternative for an environment with matching Node/native prerequisites.
- Before an uncached dependency install, both build paths run upstream `build/npm/preinstall.ts` explicitly, matching upstream CI. This installs and overlays Electron headers before `npm ci` compiles native addons; npm's root preinstall lifecycle runs after dependency installation. Header preparation failure stops the build before `npm ci` or the ready-cache marker.
- The current Code - OSS pin is stable `1.141.0` at commit `2a59476c9bfcb90b3ddc372c36762471b7dfad1c`; the version file remains the source of truth for the builder.
- `npm run download:code` fetches the pinned Microsoft `web-standalone` product build for licensed/internal use; its product license is distinct from Code - OSS MIT.
- Asset regression coverage distinguishes the root server's pinned Node 24 trixie build/runtime stages, required by its native runtime dependencies, from the Code OSS builder, node runtime, and unrelated test images that remain on bookworm.
- Package-local `prepare:assets` remains an alias of pinned download.
- Workbench assets and source/dependency caches are intentionally absent from Git and ordinary `npm run build`. The source producer includes upstream LICENSE.txt and ThirdPartyNotices.txt in its complete output; [release packaging](./release-packages.md) bundles that output in Desktop and publishes a standalone Code asset for servers.
- Both workbench preparation paths also download, SHA-256 verify, license-check, and extract the pinned stable `redhat.vscode-yaml` Web extension from Open VSX. The reviewed MIT license and notices are tracked; the artifact remains in ignored optional assets. Preparation applies only a fail-closed exact bundle patch so the telemetry library recognizes the effective disabled default; all other vendor files remain byte-for-byte unchanged.

## Member workspaces

`workSession.ts` reads the launching Session and Node through the workbench’s `foxwarm.workSession` command at activation. The file, terminal and SCM extensions attach them to service requests and terminal WebSocket URLs. An administrator workbench returns null. A [member workbench](../threads/code-integration.md#d-member-node-access) omits the nested WebUI extension, managed roots and configuration discovery. Its folder command opens a new single folder on that same Node, retaining the launching Session. The server decides access on each request.

## `foxwarm-fs`

The filesystem and SCM extensions share the URI reader and builder in `foxwarm-fs/src/foxwarmUri.ts`.

- Registers the writable, case-sensitive `foxwarm` filesystem provider.
- Preferred URI: `foxwarm://node+<nodeId>/<absolute-path>`; reads the earlier `foxwarm://node/<nodeId>/...` form and writes current shape.
- Implements stat/read-directory/read-file/write-file/create-directory/delete/rename through authenticated routes. During parallel Explorer and editor reads, the provider honors a hosted owner’s HTTP 429 `Retry-After` delay (positive whole seconds, up to five seconds of waiting per GET). Longer or persistent refusals reach Code as errors. Mutations are never automatically replayed. The [Agent files authority](./code-services.md#hosted-agent-files) uses the same operations and containment-aware folder and file commands, with the store as file owner. SCM skips these folders and the Agent files workspace has no terminal extension.
- Contributes Add Folder and fixed hidden add-folder/open-file bridge handling. Folder additions deduplicate covered paths and replace contained roots. File requests add a containing cwd or parent as needed, then wait for the WebUI extension’s startup restoration before showing the text document and focusing/revealing the file in Explorer. A file request that names a directory reveals it in Explorer instead, adding its containing cwd or the directory itself when uncovered, so callers that cannot tell files from directories ([reply file links](./webui-tool-timeline.md#d-webui-code-file-links)) send one request kind.
- Treats `foxwarm://workspace/<name>`, a persisted workspace of a runtime without master, as a file reached by name (`codeWorkspace` query): stat, read and write only. The workspace and terminal extensions read its Node from the name.
- Contributes Open in Viewer for readable files, which shows them in the WebUI's viewer for [notes](./webui-document-notes.md).
- Contributes command-palette actions for the authoritative master app and data roots. An empty roots response (no master) sets `foxwarm-fs.noManagedRoots`, which hides them. They use the fixed authenticated workspace-roots response and route to master’s workbench. Containment-aware additions preserve unrelated roots, assign stable labels to exact roots, and focus/reveal the target in Explorer.
- Activates the optional Red Hat YAML contributor API and supplies bundled shared App/Models schemas, including executable Node-provider definitions, only for exact authoritative master config URIs. Missing YAML assets or APIs log and leave filesystem commands active.
- The supported path is Foxwarm's per-Node persistent multi-root workbench. A custom filesystem can activate before saved workspace roots load; commands distinguish an empty saved workspace from this startup snapshot before mutating folders. The commands wait for its ordinary folder-change event and keep no global/workspace reload intent; direct bare empty/single-folder launches do not guarantee focus after a workbench reload.
- File watching is a no-op except immediate local events for provider writes; search providers are absent.

## `foxwarm-terminal`

- Registers a browser `Pseudoterminal` profile over Foxwarm terminal REST/WebSocket routes.
- Accepts the shared Core Node ID grammar (`isCoreNodeId`), so Provider-qualified Nodes (`provider/local`, URI authority `node+provider%2Flocal`) can create terminals like native Nodes.
- Derives cwd from the first `foxwarm` workspace folder; an empty Node workspace retains its Node identity from the persistent workspace filename.
- Restores backend terminals inside the current workspace after Code reload without POSTing duplicate PTYs.
- User terminal close kills/deletes the backend. Extension/window reload and non-user exit only detach.
- The browser WebSocket automatically answers the terminal route's server-originated protocol pings, so transport keepalive requires no extension application-message changes and does not alter detach/kill semantics.
- Contributes new/toggle/editor/open-here commands. Remote PTY requires advertised `vscode-pty`.
- Terminal-scoped `code` helper supports one existing POSIX file/folder or goto target via local capability IPC.

## `foxwarm-scm`

- Discovers every workspace root, deduplicates canonical Git top-levels, and creates one read-only Source Control provider per repository.
- Shows one working-tree Changes group, individual immutable/working diffs, and multi-diff.
- Supports direct commit details in a dedicated Activity Bar view and optional editor panel, with first-parent/root immutable diffs and binary-safe listing.
- Submodule status derives Gitlink metadata/current submodule HEAD without spawning a fallback Git process for the missing porcelain field.
- Implements no staging, commit, push, branch, credentials, watcher, blame, or history graph.

## `foxwarm-webui`

- Contributes the Foxwarm Activity Bar sidebar plus read-only custom editors for session Chat, Agents, and Setup.
- Embeds strict leaf WebUI roots (`foxwarmEmbed=sidebar|chat|agents|setup`) through exact-source and random-nonce checked fixed messages.
- Deterministic target URIs deduplicate editors. Workspace-scoped state independently restores each Node’s open targets; the former global target and session-only keys are read for migration and cleared on the new write.
- `foxwarm-webui.waitForEditorRestore` is a hidden contributed command returning the existing single startup-restoration promise. Its activation completes without waiting for restoration; the filesystem extension awaits the receipt before `showTextDocument`. Restoration keeps its per-target error handling, and an explicit editor-open failure propagates without a retry.
- Tab-group events publish the active Foxwarm target for singular sidebar selection plus all active Foxwarm Chat editor-group session IDs for the browser-local unread visibility contract; ordinary editors clear singular sidebar selection.
- Embedded Chat can request `open-setup` with the fixed `focus: models` field. The controller activates the stable Setup editor, waits for its nonce-bound ready message, and forwards one fixed Models-focus signal; arbitrary focus targets or commands are not bridged.
- `open-agents` may name an Agent and its Overview or Rules tab. The controller opens the Agents editor and, once that leaf reports `agents-ready`, sends one `show-agent`; a later `open-agents` without an Agent leaves the shown page alone.
- Sidebar terminal actions invoke the Code terminal extension rather than nesting a WebUI terminal.
- Same-origin cookie auth is current. Separate isolated webview origins do not yet have scoped credential exchange.

The WebUI extension test reads legacy editor restore state and checks the workspace-scoped write. `mainHostCode.e2e.mjs` exercises the live workbench, including YAML diagnostics, terminal attachment, and explicit file display after workspace restoration.

## Commit markers

`skills/webui-markers/SKILL.md` documents the strict standalone model-authored `<foxwarm-commit node="..." path="..." id="..." />` grammar. The extension resolves the repository/commit only after a user click and opens immutable details. Planned, guessed, malformed, user-authored, and fenced-code examples are not actions.

## Dependencies

- Official browser extension API (`vscode`).
- Shared VS Code node-service/Git details modules.
- WebUI fixed bridges and backend route/terminal services.
- Shared pure config schemas and the pinned MIT Red Hat YAML Web extension.
- esbuild for the four browser-extension bundles.

## Compatibility

- Filesystem URI reader accepts the earlier authority/path shape; new links use `node+<id>` authority.
- WebUI editor restoration reads the former session-only state and writes current generalized state.
- Package-local pinned prepare command remains an alias; large workbench assets remain optional.

## Canonical ownership

- Browser-extension workbench architecture and optional assets: [D-code-official-workbench](../threads/code-integration.md#d-code-official-workbench).
- Terminal detach/reattach/kill lifecycle: [D-code-terminal-lifecycle](../threads/code-integration.md#d-code-terminal-lifecycle).
- Read-only SCM/commit boundary: [D-code-read-only-scm](../threads/code-integration.md#d-code-read-only-scm).
- Commit marker interaction: [D-code-model-commit-marker](../threads/code-integration.md#d-code-model-commit-marker).
- Master app/data folder commands: [D-code-master-workspace-roots](../threads/code-integration.md#d-code-master-workspace-roots).
- Config schema reuse and exact association: [D-code-config-schema-assistance](../threads/code-integration.md#d-code-config-schema-assistance).
