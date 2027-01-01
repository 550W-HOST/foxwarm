# Module: WebUI

The React client is shared with the .NET host. Current .NET authentication and integration gaps are documented in the [.NET WebUI boundary](../threads/dotnet-webui-boundary.md).

- [Interactive artifacts](../threads/webui-artifacts.md) — versioned chart and sandboxed React content, modular publication and rendering.

## Responsibility

Owns the browser application and WebUI-facing server surface: workbench/session navigation, chat/history streaming, message/tool rendering, composer/ASR, setup/settings, terminal client, and optional Code integration. Start with [Workbench and Chat](../behaviors/workbench-and-chat.md) for surface/resource lifetimes, [files and attachments](../behaviors/files-images-and-attachments.md) for ingress/delivery, or [conversation and history](../behaviors/conversation-and-history.md) for history authority and projection.

## Modules and units

- [Runtime status](../units/webui-runtime-status.md) — explicit operation labels, semantic fox poses, details and system-event cards.

- [webui-login](../units/webui-login.md) — asset-independent token sign-in, shared fox/theme rendering, generated public HTML and authentication feedback.

- [webui-app](../units/webui-app.md) — authenticated entry, routing, restricted WebUI identity chat root, global administrator list state, embedded leaf roots, URL helpers, and Code frame host.
- [webui-session-list](../units/webui-session-list.md) — hierarchy, search, order, pinning, row menu and display titles.
- [webui-session-idle-notifications](../units/webui-session-idle-notifications.md) — browser-local Notify when idle.
- [session-new-results](../units/session-new-results.md) — the Session list's New result mark, seen per viewer across devices.
- [webui-session-drag](../units/webui-session-drag.md) — dragging rows to panes and other rows, and what stays still meanwhile.
- [webui-session-list-first-load](../units/webui-session-list-first-load.md) — loading, failed first load and Retry before the list's empty state, and rows kept across refreshes.
- [webui-sidebar-navigation](../units/webui-sidebar-navigation.md) — the Sidebar navigation row, the Nodes menu and the rail entries.
- [webui-session-row](../units/webui-session-row.md) — Normal/Detailed row rendering, browser-local density and field preferences, status line priority, and Node display.
- [webui-simple-mode](../units/webui-simple-mode.md) — one-conversation mode: mode setting and first-run choice, topics, progress cards, the topic's subtree dock and the behaviour prompt section.
- [webui-simple-sidebar](../units/webui-simple-sidebar.md) — simple mode's frame: the sidebar (topics by day, background work with Stop, reminders, account card and menu), the background-work view, Settings and the phone drawer.
- [session-brief](../units/session-brief.md) — a read-only, current account of a Session beside its conversation.
- [webui-session-panel](../units/webui-session-panel.md) — the optional panel beside a Session's conversation: its subtree's requests, brief, child Sessions, Tasks and files.
- [webui-session-question-hint](../units/webui-session-question-hint.md) — floating hint that leads back to the scrolled-away `Needs your answer` section.
- [webui-nodes](../units/webui-nodes.md) — System's Nodes section: Node directory, status, Session placement and onboarding.
- [webui-node-previews](../units/webui-node-previews.md) — a Node's port list, opening private HTTP previews in a new window, and the `preview-enter` sign-in bounce.
- [webui-management](../units/webui-management.md) — Management Center navigation, split sections, editor ownership, old layouts and links.
- [webui-system-view](../units/webui-system-view.md) — runtime and resource sections, bounded catalog and inspectors.
- [webui-session-sequence](../units/webui-session-sequence.md) — Management Timeline: Session columns with paired deliveries.
- [webui-session-waterfall](../units/webui-session-waterfall.md) — The Timeline's waterfall: model and tool calls along a time axis.
- [webui-chat](../units/webui-chat.md) — per-session history, logical realtime events, sending/commands, ASR, and viewport state.
- [webui-chat-viewport](../units/webui-chat-viewport.md) — scrolling, follow intent, and viewport state.
- [webui-tasks](../units/webui-tasks.md) — read-only bounded task Table/Board, details, manual refresh and singleton/popup navigation.
- [webui-proposals](../units/webui-proposals.md) — memory and skill proposals: list, decisions including edit then accept, per-Agent review settings, and a Session's review bar.
- [webui-logs](../units/webui-logs.md) — bounded fixed-file logger history, live tail, approximate date navigation, and the browser-local log with its download.
- [webui-realtime](../units/webui-realtime.md) — one page-scoped multiplexed WebSocket, revisioned logical subscriptions, and server hub.
- [webui-demo](../units/webui-demo.md) — separate static demo build that replays recorded API and realtime data read-only for the website.
- [product-atlas](../units/product-atlas.md) — journey manifest, screenshot switch, tours over the demo's fictional installation and the generator of the browsable atlas and its agent index.
- [webui-chat-composer](../units/webui-chat-composer.md) — draft/input, autocomplete, attachments, and send controls.
- [webui-composer-model-picker](../units/webui-composer-model-picker.md) — the composer's model and effort picker.
- [webui-running-commands](../units/webui-running-commands.md) — a Session's background commands with Stop, and execId links between receipts and completion events.
- [WebUI timeline](./webui-timeline.md) — focused module for Timeline modes, pane-local Search, Reasoning, Conversation and Activity contracts, with navigation to the rendering units.
- [webui-workbench](../units/webui-workbench.md) — persisted tab/pane layout and compatibility normalization.
- [webui-desktop-sharing](../units/webui-desktop-sharing.md) — sharing a computer's windows with desktop tools from Node details and from an agent's request.
- [webui-long-output](../units/webui-long-output.md) — height limit of long tool output, opening it in place and Find inside it.
- [webui-workbench-tabs](../units/webui-workbench-tabs.md) — the tab strip: widths, reveal, keyboard use and close order.
- [webui-window-frame](../units/webui-window-frame.md) — title-area layout and window drag for the Desktop hosts and the PWA window-controls overlay.
- [webui-workbench-content](../units/webui-workbench-content.md) — stable tab instances, shared slot geometry, current-pane headers/focus, and content error isolation.
- [webui-setup-view](../units/webui-setup-view.md), [Provider settings](../units/webui-provider-settings.md), [Sites and API keys](../units/webui-model-keys.md), [Tool authorization panel](../units/webui-setup-authorization.md), [Models platform view](../units/webui-models-platform.md), [webui-settings](../units/dotnet-webui-tasks-relations.md), [settings menu](../units/webui-settings-menu.md).
- [webui-agent-transfers](../units/webui-agent-transfers.md) — Management › Agent transfers: export (Migrate or Backup) with download to disk, and frozen Agents with Unfreeze where Agents are listed.
- [webui-agent-transfer-import](../units/webui-agent-transfer-import.md) — Management › Agent transfers › Import, where the server offers it: resumable upload, preview with Import as, the display name and review, progress and receipt; a layer over the transfer UI.
- [webui-i18n](../units/webui-i18n.md) — browser-local language choice, typed English catalogs with on-demand Simplified Chinese, fallback rules and locale-aware formatting ([D-webui-i18n](../units/webui-i18n.md#d-webui-i18n)).
- [webui-theme-system](../units/webui-theme-system.md) — versioned portable manifests, built-ins, browser-local registry/selection, semantic runtime, Setup management, and renderer adapters.
- [webui-terminal](../units/webui-terminal.md) — xterm browser client.
- [webui-editor](../units/webui-editor.md) (including the [shared Debug/Timeline JSON inspector](../units/webui-editor.md#d-editor-json-inspection)), [small components](../units/webui-small-components.md), [multi-select](../units/webui-multi-select.md), [tooltips](../units/webui-tooltips.md).
- WebUI identity access is defined by `access.identities.<identityId>.surfaces.webui`; there is no persisted WebUI identity-token storage layer.
- Session list/state/history/settings routes and session update streams consume immutable SessionRuntime DTOs; destructive lifecycle and channel-attachment routes retain their explicit manager-owned coordination boundary.
- [VS Code Web routes](../units/code-services.md) and [extensions](../units/vscode-web-extensions.md).

## URL and transport boundaries

- `API_BASE_PATH` is the current page pathname (without trailing slash) plus `/api`.
- REST and compatibility EventSource paths append to `API_BASE_PATH`; current list/Chat realtime uses one `makeWebSocketUrl` connection.
- `makeApiUrl` returns a URL object; `makeWebSocketUrl` changes its protocol to `ws:`/`wss:`.
- Code routes remove the `/api` suffix and append deployment-relative `/vscode-web/`.
- Main WebUI and the persistent Code frame validate exact origin plus window source. Nested Foxwarm leaf iframes post to their parent with `'*'`; the outer Code extension validates exact source plus channel/version/random nonce (not `event.origin`), then sends outer-to-inner messages to the exact leaf `frameOrigin`. These bridges are not API URL transport.
- Top-level tab popups use a separate versioned same-origin URL mode. They mount one Chat, terminal, Search or Management leaf without the workbench store; Code uses its existing standalone `/vscode-web/` URL. Popup target IDs may be URL parameters, but authentication tokens never are.
- Download and extension routes preserve reverse-proxy prefixes and do not assume site root.
- `<base>preview-enter` is a document beside the WebUI root, not a directory: the API base drops that leaf, and sign-in there continues to the same URL. Contract: [webui-node-previews](../units/webui-node-previews.md).

## State ownership

- Each mounted Chat delegates history, queue, draft, and logical runtime subscription ownership to `useChatConversationSync`; rendering, viewport, search, settings requests, and ASR stay in Chat. The page realtime transport owns the physical connection.
- App/Sidebar/Architecture own their list data and logical subscriptions on the shared transport. Stream-triggered refreshes use fixed-delay, non-overlapping coalescing, while the session-list request gate remains latest-wins; the canonical contract is [D-webui-app-global-list-gate](../units/webui-app.md#d-webui-app-global-list-gate).
- Workbench store owns tab/pane/split layout; the shared [stable content host](../units/webui-workbench-content.md#d-workbench-stable-content) owns tab instances independently of that changing layout tree. Chat viewport state is ephemeral in-memory state keyed by canonical Session ID and history mode. Continuous display is separate from active context under [D-webui-continuous-chat-history](../threads/archive-and-recall.md#d-webui-continuous-chat-history).
- Browser-only theme packages/selection, chat/input display preferences, layout, draft, and Code preferences remain local; instance name/icon are server settings.

## Invariants

- Markdown is sanitized; math supports only documented delimiters with trusted rendering disabled.
- Strict commit markers are model-only standalone lines outside code fences and stay inert until clicked.
- CTX-BLOCK expansion is local read-only preview and never mutates active history or queue state.
- Chat/tool/markdown containers remain shrinkable; only intentional inner table/output surfaces own horizontal scrolling.
- Browser terminals are identified by node and cwd, not chat session ID.
- Optional official Code assets remain outside the main WebUI bundle.
- The [first-run status](../units/webui-setup-view.md#d-setup-first-run-surface) forces the dedicated Models surface until model setup is complete.
- Models/app YAML assistance uses frontend-owned static schemas and local unsaved-document suggestions; canonical saves remain backend-validated.
- Built-in and imported themes share one strict manifest/runtime path; theme IDs are not component-rendering branches. Canonical contract: [D-webui-theme-runtime-parity](../units/webui-theme-system.md#d-webui-theme-runtime-parity).
- The browser application and its browser component fixtures use the same React 18 runtime; this does not change the separate CLI/TUI dependencies. See [D-webui-react18-runtime](#d-webui-react18-runtime).

## Canonical threads

- [Global search](../units/webui-global-search.md) — one box for Sessions, message references and on-request message search: the desktop palette, ranked Session search and the compact, cancellable History search; decision [D-webui-global-search](../units/webui-global-search.md#d-webui-global-search).
- [Search tab and mobile Search page](../units/webui-search-view.md) — global search's full view: live Sessions, scope chips, exact `msg#`/`B#`/Task references, and independent result timelines with Open at message; retrieval contract is [D-context-history-search-viewer](../threads/archive-and-recall.md#d-context-history-search-viewer).

- [streaming pipeline](../threads/streaming-pipeline.md)
- [context compaction and recall](../threads/context-compaction-and-recall.md)
- [image blob lifecycle](../threads/image-blob-lifecycle.md)
- [Code integration](../threads/code-integration.md)
- [node communication](../threads/node-communication.md)

## Compatibility

- Existing administrator instance tokens retain their authority; guest identity tokens do not create Sessions or Agents and do not grant agent tool permissions. The scoped browser contract is [D-webui-identity-session-scope](#d-webui-identity-session-scope).

- Supported legacy bracketed system/source history remains renderable.
- Old workbench `workspace`/`file` tabs are removed during read normalization; current writes never recreate them.
- Old `#agents`/`#architecture` and `#setup`/`#oobe` hashes hydrate current singleton system tabs.

## Design decisions

### D-webui-conversation-scroll-display

**User decision (2026-12-03).** Conversation shows the [turn scrollbar](../units/webui-chat-viewport.md#d-chat-conversation-turn-scrollbar) in place of the native scrollbar, because its continuous history mounts only a window and the native scrollbar reflects only that window. Its session-menu entry `Show turn scrollbar` is on by default and stored separately in the browser (`foxwarm.turnRail.show`); turning it off restores the native scrollbar. The rail shows the turns near the reading position by default; `Show all turns` beneath it (and the rail's right-click menu) stores `foxwarm.turnRail.range` (user decision 2026-12-04; mechanism in the turn scrollbar section). In Conversation the minimap stays off and its Show minimap entry is replaced by Show turn scrollbar; the stored minimap and native-scrollbar preferences are not changed. On desktop the [context usage label and legend](../units/webui-chat-viewport.md#d-chat-desktop-context-overview) sit below the turn scrollbar, as in Detailed and computed from the same active history (user request 2026-12-05); they go with the rail column when the native scrollbar returns. Detailed and Grouped continue to honor those preferences. A hidden minimap or turn scrollbar is not mounted and its column reservation is removed; Timeline/Composer shared widths and real native-gutter clearance remain unchanged.

### D-webui-shared-content-width

[2026-10-13] `index.css` owns the shared reading-column geometry: `--foxwarm-content-width` is 1100px, `.foxwarm-content-column` bounds and centers a padding-free column, and `--foxwarm-content-gutter` supplies 16px outer horizontal spacing. History's search/results column, Tasks' Table/Board column and Proposals use that contract; individual cards and modal dialogs retain their own padding and sizing. Chat has its own narrower column, below.

[2026-12-14, user decision] Chat's Timeline and Composer share `.foxwarm-chat-column`, capped by `--foxwarm-chat-content-width`: 880px, the width replies had at 80% of the old 1100px column. Non-user messages fill the column since 2026-12-13 ([chat timeline](../units/webui-chat-timeline.md#design-decisions)), so the narrower column keeps their reading width, centred and without an empty right gutter; user bubbles keep their 80%/85% caps of it. Full width removes only the Timeline's cap; Composer then keeps the shared 1100px page cap, as before (`.foxwarm-chat-root` switches the variable while the Timeline is full width). Simple mode renders the same Chat in the same column and never applies Full width (2026-12-19, user decision).

Desktop Chat reserves `--foxwarm-context-minimap-width` (20px) outside both columns before centering them, based on the effective minimap or Conversation turn-scrollbar visibility and the owning Chat's 768px layout band. View-specific visibility follows [Conversation scroll display](#d-webui-conversation-scroll-display). Disabling the minimap removes both reservations; History and Tasks have no minimap reservation. Chat's existing content/scroller ResizeObserver publishes only the real native scrollbar gutter to `--foxwarm-chat-scrollbar-gutter`, so Composer also centers inside the scroller's usable width when a native scrollbar occupies space. Column sizing stays CSS-owned without another observer, React width state, or scroll owner. Tasks' filter row follows its main column, including the existing desktop inspector clearance; narrow details and New task remain independent modal layouts.

### D-webui-react18-runtime

[2026-09-19] The WebUI uses its locked React and ReactDOM 18.3.1 packages directly for JSX, hooks, and `createRoot`; Vite does not alias React to Preact. Browser component fixtures also resolve the WebUI's React 18 packages, including when their generated entry files live outside the package directory. Vite deduplicates `react` and `react-dom` so shared imports do not bring a second React runtime into the page. Server-side/CLI renderers retain their own dependency boundaries. This keeps production and browser tests on the same rendering semantics without changing application state, message, or tool contracts.

### D-webui-product-language

[2026-08-16] Normal WebUI surfaces use concise product language rather than source comments, storage-path explanations, protocol details, or developer documentation. User actions, useful status, and actionable errors stay visible; implementation diagnostics belong in explicit debug or documentation surfaces instead of ordinary headings, subtitles, and help copy.

### D-webui-dynamic-base-path

**Independent deployment compatibility constraint, directly required for subpath installations.** Browser, stream, embedded and download entry points share the active deployment base. URL helpers implement that contract; a successful root-path fixture cannot justify a site-root assumption elsewhere.

All REST, SSE, WebSocket, download, Code, extension, and embedded URLs derive from the active deployment path/origin. Site-root assumptions are invalid.

### D-webui-download-capabilities

**Derived capability design; proposed and approved for native downloads under [separate preview/download authority](../behaviors/files-images-and-attachments.md#preview-download-and-delivery-have-separate-authority).** Resource-bound signatures let the browser downloader work without exposing the instance token. MAC namespaces and expiry are security/protocol mechanisms with real consumers, not a new login identity or unrestricted path grant.

[2026-10-17] Filesystem and image-blob downloads accept valid resource credentials **or** a valid resource-bound download signature. An invalid or expired signature never overrides valid resource credentials, and generic token-only or static-login middleware must not intercept a valid cookie-less download. `POST /api/download/sign` uses the existing administrator authorization boundary and checks the absolute file path before issuing a 15-minute URL; scoped WebUI identities cannot mint arbitrary filesystem grants. Global blob issuance (`POST /api/blobs/:blobId/download`) is administrator-only. Session blob issuance (`POST /api/sessions/:sessionId/blobs/:blobId/download`) reuses the existing Session scope and committed-reference checks for WebUI identities, including live alias/ownership resolution. A download capability cannot authorize issuance or unrelated routes.

The server derives a download-specific key from the active instance token using a domain-separated HMAC-SHA256, then signs the resource kind, file path or blob ID, optional Session route ID, download filename, preview option and expiry. Global blobs, Session blobs and arbitrary paths occupy distinct MAC namespaces; a grant cannot move between them or between Sessions. Verification uses constant-time MAC comparison and applies only to the download resource's GET/HEAD requests. No additional secret file or database is introduced, and the instance token never enters the URL. Ordinary restart retains grants; activating a different instance token invalidates prior grants. Expiry is checked when the request begins, with no timer interrupting an accepted stream.

Reply-file, expanded tool, image-viewer and unsafe-image attachment download actions obtain a fresh signed URL with their existing browser credentials immediately before handing it to the native browser downloader. Grants stay action-local rather than entering canonical messages or history. Existing unsigned authenticated thumbnails/previews, filename sanitization, allowlisted raster and media previews, HEAD behavior and deployment prefixes remain supported. Explicit blob downloads request attachment disposition without changing their safe MIME; local `blob:`/`data:` sources do not require signatures. Implementation and HTTP/browser evidence: [WebUI routes](../units/dotnet-webui-core.md) and [reply files](../units/webui-reply-files.md).

[2026-12-03] **Agent-store files (approved design for hosted file delivery, §4.5).** Without master, the physical path routes don't exist; a version-2 delivery receipt names a file in an Agent's own store, served by `GET`/`HEAD /api/agents/{agentId}/files?path=<store path>` with the path route's rules: original-name or sanitized `filename` disposition, `nosniff`, `private, no-cache`, inline `preview=1` for [allowlisted raster, audio and video extensions](../units/dotnet-webui-files-images.md) of the stored name and attachment/octet-stream otherwise, HEAD with the length and no body, 404 for a missing file or unknown Agent and 400 for a directory or an invalid store path. The tenant administrator reads it with ordinary credentials. `POST /api/agents/{agentId}/files/download` issues a 15-minute grant to the administrator only after the file exists and returns a relative `files?...` URL. The grant occupies its own MAC namespace (`agent-file`) with the Agent in the scope slot, so it binds tenant (through the tenant's download key), Agent, store path, filename/preview options and expiry, and can't move to another Agent, path, the physical namespace or a Session blob. Scoped WebUI identities get exactly what they have for physical files: neither route is a browser route for them, and only a capability authorizes their read. The receipt itself is never a capability.

### D-webui-workbench-shell

**Selected product design; proposed and approved for one coherent browser workspace.** It serves [surface navigation and layout](../behaviors/workbench-and-chat.md#tabs-select-surfaces-panes-arrange-them). The tab registry, singleton choices and pane store implement that design under the separate resource-lifetime rules.

Chat, terminal, Management, Search and Code use one tab/pane workbench. The [Management Center](../units/webui-management.md#d-webui-management-center) can move a section into its own tab. First run has a dedicated, non-closable surface.

### D-webui-tab-popout

[2026-09-21] Every workbench tab exposes `Move to new window`. A successful synchronous browser popup opens a real same-origin single-leaf URL and then removes the source tab through the ordinary layout-only store action; a blocked popup or cancelled Management unsaved-state warning leaves the source tab unchanged. Popup windows do not mount or persist the normal workbench, do not synchronize state back, and do not restore the source tab when closed. Chat relies only on its existing browser draft persistence and does not transfer page-memory files. Terminal popout requires an existing terminal ID, reattaches to that backend PTY, and never uses the terminal-delete close path. Code uses its existing standalone launch URL rather than moving the embedded iframe.

### D-webui-node-aware-launchers

[2026-08-10] Main-WebUI Code and terminal launch options use the authenticated public node summary and preserve explicit node identity. Terminal choices require an online `vscode-pty` service; Code choices require online `vscode-fs`, while Git remains optional. Offline, incompatible, and stale selected nodes stay visible and disabled in selectors and are never silently replaced with `master`. [2026-12-03] In the Sidebar Nodes menu and System › Nodes, a Node not yet known because the first directory load hasn't settled is shown as `Loading…` with disabled actions; it becomes unavailable only from directory data or after that load fails. [2026-12-03] On desktop the Sidebar Nodes menu and System › Nodes rows replace the Code and Terminal launchers ([D-sidebar-navigation](../units/webui-sidebar-navigation.md#d-sidebar-navigation)): each Node row opens at the current Session's cwd on its Node and at `/` elsewhere, and unavailable actions stay visible and disabled with their reason. In the mobile Code and Terminal tool forms, selecting a different node resets that form's draft path to the neutral absolute POSIX root `/`; this is selection-driven draft behavior only, with no per-node path cache or persistence before submission. A Chat header terminal uses that session's `currentNode` and cwd without showing a selector; desktop lower-pane reuse requires the same normalized node and cwd. The mobile Code tool's target remains a browser-local preference, while session/tool/commit Code actions retain their own node targets. Code still uses the single persistent multi-root workbench defined by [D-code-persistent-workspace](../threads/code-integration.md#d-code-persistent-workspace), and all remote operations retain the fixed-service boundary in [D-code-fixed-remote-services](../threads/code-integration.md#d-code-fixed-remote-services).

### D-webui-session-stream-ownership

**Derived synchronization design for [mounted surface ownership](../behaviors/workbench-and-chat.md#mounted-visible-and-running-are-independent) and timely [observable turn results](../behaviors/messages-and-turns.md#from-send-to-an-observable-result).** Logical subscriptions follow actual consumers. Multiplexing transport must not turn a list projection into Chat authority or make rendering recreate a live subscription.

Mounted Chat owns per-session state and one logical session subscription. New input does not discard an active model draft ([send/draft contract](../units/webui-chat.md#d-webui-active-draft-send)); explicit Tool/group disclosure remains mounted-Session-local ([disclosure contract](../units/webui-tool-timeline.md#d-webui-tool-group-collapse)). List consumers own logical subscriptions for loaded/current/open/watch rows. One page transport multiplexes them without turning list updates into an all-Session payload or substituting list projections for Chat runtime state. Physical transport and ordering are canonical in [D-webui-multiplexed-realtime](../threads/streaming-pipeline.md#d-webui-multiplexed-realtime); browser cache/query completeness is canonical in [D-main-catalog-indexed-boundary](../threads/main-catalog-storage-and-indexed-queries.md#d-main-catalog-indexed-boundary).

### D-webui-history-bootstrap

**Derived bounded-loading design for [active-backed history](../behaviors/conversation-and-history.md#conversation-is-an-active-backed-projection).** Tail/prefix loading and explicit Debug ownership avoid making ordinary Chat pay for diagnostic serialization. Request sizes and modal implementation are mechanisms; completeness and ownership remain the governing constraints.

[2026-08-02; updated 2026-12-28] Conversation opens a [display page with tail facts](../units/dotnet-webui-history-list.md) and a per-session subscription. Only Detailed and Grouped bootstrap the active history. For [windowed ACP history](../units/webui-chat-loaded-rows.md#windowed-acp-history) the recent tail suffices and older pages load on demand. For native Sessions the first registered load requests the newest 100 committed rows with the lightweight persistent system snapshot, queue preview, canonical session state, exact sequence frontier, history version, and guarded prefix length, then issues at most one request for that older prefix. The recent rows may paint immediately, but the context overview remains hidden until the complete committed history is present. Both responses share one request generation and replay newer committed stream rows before acceptance. The full debug-file payload is diagnostic data and must be fetched only after the user explicitly opens Debug, never as a mount or ordinary refresh dependency. Debug is a separately mounted modal lifetime: Open and each explicit Refresh fetch and serialize one immutable snapshot, while ordinary history, stream, model, and render updates neither reconstruct nor stringify it. Parsed payload, serialized text, copy state, request controller, and callbacks over those values remain modal-owned; Close, session replacement, and unmount abort or invalidate pending work and release that ownership, and reopening captures fresh state. The large Chat component must not own the serialized diagnostic text.

### D-webui-history-image-boundary

History, message streams, CTX expansion, and Debug expose authenticated deployment-relative image blob references rather than base64 or legacy paths. The cross-module persistence/provider/retention contract is canonical in [D-image-blob-canonical-lifecycle](../threads/image-blob-lifecycle.md#d-image-blob-canonical-lifecycle).

### D-webui-model-settings-navigation

The Chat model popup reuses the page-lifetime singleton `/api/models` result; opening it does not refresh model metadata. Its settings action reveals the Models section and requests focus for the Models YAML editor without creating a second instance: normal App uses the workbench callback, while Code-embedded Chat uses the nonce-bound fixed bridge to activate the Setup custom editor and deliver a one-shot focus signal. Neither path mutates the hash directly. A Models focus request is one-shot: the owner that receives it clears the request after its SetupView consumes it, so later remounts, tab switches, or ordinary Management activations do not replay focus; each explicit picker request switches to Models and focuses again. A successful Models save and the picker’s explicit Refresh action invalidate only the current JavaScript context’s model cache and notify mounted Chat consumers to load the new shared result. Failed saves preserve the cache; ASR and command caches are unaffected. Existing latest-request gates prevent pre-refresh responses from replacing newer options. Separate popup windows and Code leaf iframes do not synchronize these caches; their Chat pickers can explicitly Refresh. This preserves workbench ownership, split-pane behavior, Code editor identity, and deployment subpaths.

### D-webui-settings-placement

[2026-09-06; updated 2026-12-19] The global sidebar settings control is one gear button whose menu starts with Appearance settings…, then quick color mode, reload, Logs and, on the standalone page, Switch to simple mode. [2026-12-19, UI walkthrough] This replaces the split button (gear for Appearance beside a 20px chevron for the menu), whose two parts had two names and hid the way back to simple mode behind the small chevron. This applies to the expanded, rail and Code-embedded sidebars. The [mobile shell](../threads/webui-mobile-shell.md#d-mobile-shell-presentation) puts these sections under Manage. Logs behavior is canonical in [D-webui-logs-fixed-file-and-near-time](../units/webui-logs.md#d-webui-logs-fixed-file-and-near-time). Browser-local Input and Chat preferences belong in each Chat session header menu, where `Show user message metadata` defaults off and hides only already-classified lightweight direct-user metadata; attachment descriptor tags remain visible, and heavy/system-like cards are unchanged. All ordinary and embedded Chat roots read/write the same local-storage keys and consume `storage` updates without echo writes. [2026-12-17, user decision] Appearance combines the former General section with device preferences. **Instance identity** pairs the instance name and tab icon, previews both and saves or cancels both together. It is visible to everyone on the instance. **This device** holds browser-local language ([D-webui-i18n](../units/webui-i18n.md#d-webui-i18n)), theme and color mode, and loading previews. Legacy Setup links open Appearance; explicit model-configuration navigation still activates and focuses Models. Moving controls does not change their browser-local versus server-backed authority.

### D-webui-removed-workspace

The former custom workspace/file browser remains removed. Persisted records are discarded; Code is the supported browser editing integration.

### D-webui-identity-session-scope

**Selected access design; requested and approved for restricted browser conversations.** It serves the [independent authority boundaries](../behaviors/nodes-workspaces-and-permissions.md#authority-has-several-independent-boundaries) while preserving administrator access. Canonical alias/ownership checks implement the scope; a selected Session ID or visible result must not be reinterpreted as a user principal or new tool permission.

[2026-10-08; updated 2026-10-10] A `webui` access identity grants browser chat, history, live events, and attachment uploads within `access.identities.<identityId>.surfaces.webui.sessions`. Each entry is either an exact Session ID or `<agent>/*` with an ASCII-letter/digit/underscore/hyphen Agent name; bare `*` and other wildcard patterns are rejected. Exact bindings resolve committed aliases and continue following the same Session across moves. Agent scopes cover that Agent's current and future Sessions by actual catalog ownership, including the unprefixed IDs of the `main` Agent; they never compare ID prefixes. Requested aliases resolve to the current canonical Session before ownership is checked, so an old alias under a scoped Agent cannot authorize a Session moved out of that Agent. Missing or ambiguous references do not grant access. Auth and restricted Chat selection lists project currently accessible canonical IDs on each request, not a permanent login-time expansion. HTTP reads and attachment/message ingestion recheck the same scope at their existing authorization boundaries; WebSocket and compatibility SSE output also recheck current scope before Session payloads are sent, ending stale canonical streams after moves. Other WebUI routes and streams require the [role checks](../units/dotnet-access-identities.md#browser-route-classification); the restricted guest root cannot mount workbench, popup, embedded, Setup, Code, terminal, sidebar, model, debug, or management surfaces. WebUI identity messages reject leading slash and mention-prefixed slash commands before router dispatch, and uploads bind the file to the same identity and Session before ingestion. Existing administrator instance-token behavior is unchanged. The identity grants no agent execution/tool permissions: tool results in an accessible Session remain ordinary unredacted chat content. Browser image blobs require both an accessible Session and a reference in its active history or a sequence-proven effective Archive message; arbitrary filesystem access and path-download signature issuance remain administrator-only; scoped blob downloads use the resource-bound capabilities described above.

[2026-12-21, user decision] Members enter the full Workbench. Actual catalog ownership in `agents` grants work, and additional `sessions` grant guest operations inside that Workbench. The list includes both scopes; searches and Tasks use work only. Setup stays administrator-only. Members can open [Code and terminals](../threads/code-integration.md#d-member-node-access) from an eligible work Session. Agent sharing warns when unrestricted execution on `master` effectively grants administrator access; it never changes the Agent’s rules.

[2026-12-21, user decision] [Cloud guest accounts](../units/hosted-accounts.md#d-browser-roles) use these same Session checks, selection list and restricted chat root. They can sign out and answer questions. Approval decisions remain restricted to administrators and configured identity approvers. The [route classification](../units/dotnet-access-identities.md#browser-route-classification) lists all direct browser permissions. Administrators can share a Session from its menu or edit the complete grant in Members. A scope or role edit keeps the login, closes the affected account's live streams and clears staged uploads. Reconnection refreshes the role and available Sessions. Removing a member revokes their logins. Already admitted input continues under the Agent's tool policy.

[2026-11-09, user decision] Cost visibility follows the same scope through structured usage data only. Message `__meta.usage` (including `cost`) reaches a scoped identity only in the history and live events of Sessions it can access; Session projections omit `tokenUsage`; installation usage (`GET /api/usage`, System › Usage) and the status bar Total are administrator-only and absent from the restricted root. Message text is not filtered: a Task completion notice in an accessible creator Session keeps its `Task owner usage` line even when the owner Session is outside the scope, like any other result reported into that Session.

## Canonical ownership

Commit marker ownership: [D-code-model-commit-marker](../threads/code-integration.md#d-code-model-commit-marker). Chat follow ownership: [D-chat-user-follow-intent](../units/webui-chat-viewport.md#d-chat-user-follow-intent). Optimistic/history ordering ownership: [D-streaming-optimistic-message-identity](../threads/streaming-pipeline.md#d-streaming-optimistic-message-identity). YAML assistance ownership: [D-editor-local-yaml-assistance](../units/webui-editor.md#d-editor-local-yaml-assistance).

Mobile presentation: [mobile shell](../threads/webui-mobile-shell.md). User attachments: [attachment presentation](../threads/webui-attachment-presentation.md).

- [Reply file grids](../units/webui-reply-files.md) expose successful deliveries outside process disclosure.
