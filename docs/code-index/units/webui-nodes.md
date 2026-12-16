# Unit: webui-nodes

Files: packages/webui/src/components/SystemNodes.tsx, packages/webui/src/components/NodeActionsModal.tsx, packages/webui/src/components/NodeAppPairing.tsx, packages/webui/src/nodeAppPairing.ts, packages/webui/src/components/NodeLaunchActions.tsx, packages/webui/src/useNodeDirectory.ts
Secondary files: packages/webui/src/components/SystemView.tsx, packages/webui/src/components/NodePicker.tsx, packages/webui/src/App.tsx, packages/webui/src/components/WorkbenchStatusBar.tsx, packages/webui/src/PopupWebUiApp.tsx, packages/webui/src/popupWebUi.ts, packages/webui/src/workbench/utils.ts, packages/webui/src/components/NodePortsDialog.tsx

## Purpose

Owns the Nodes section of the [System page](./webui-system-view.md): connected Node status, how many Sessions each Node holds, and explicitly invoked Node onboarding.

## Exports and function index

- `SystemNodes` — the Node table (a compact list below 640 px of pane width and on phones), Online/Total summary, pending approval count ("1 pending approval", "N pending approvals") and the New nodes action. Online/Total count only the `/nodes` directory; a pending pairing is not a Node until approved and appears only in the pending count.
- `NodeLaunchActions` — the Code and Terminal icon actions of a Node row, shared by Management › Nodes (table and list) and the [Sidebar Nodes menu](./webui-sidebar-navigation.md#d-sidebar-navigation). Unavailable actions stay focusable with `aria-disabled` and give the reason in the tooltip.
- `NodeTargetStatus` (StatusBadge.tsx) — a Node's Online/Offline badge with separate Unavailable and Upgrade required warnings, used by both lists; a neutral `Loading…` badge for a Node listed before the first directory load has settled.
- `NodeActionsModal` — native modal dialog for descendant-aware deletion, with abortable requests. Reconnecting is [New nodes' reconnect mode](./webui-node-onboarding.md#reconnect-mode).
- `nodeAppPairingLink(pairing)` (nodeAppPairing.ts) — the Foxwarm Node desktop app's pairing link `foxwarm-node://pair?p=` plus the unpadded base64url of the UTF-8 `JSON.stringify` of exactly the `androidPairing` payload Main returned. The same text is the pairing code pasted into the app. Composed in the browser only; it never enters a request. `nodeAppPlatform(platform)` maps a reported `win32`/`darwin` to the app's platform.
- `NodeAppPairing` — mounted display of one pairing: the Open Foxwarm Node anchor (`href` is the link), Copy pairing code, a read-only code field for manual copy and the paste-on-another-computer hint. Shared by the New nodes app method and its reconnect mode.
- `useNodeDirectory` — directory-only initial read and visibility-aware 30-second refresh, with cancellation and request-identity publication fencing. System owns one instance and passes Node identities to the Nodes section, Session filters, the inspector and Agent isolation choices. The composer [Node picker](./webui-chat-composer.md#d-composer-session-node-picker) owns another, enabled only for a remote current Node; `enabled: false` performs no reads, and `loaded` reports whether any read has succeeded.

## Behavior and integration

- Opening Nodes: the System page's Nodes section, the status-bar Open Nodes action, `#nodes`, the former `#tab/system:nodes` route, a saved former Nodes tab (normalized to the System tab on Nodes) and the `nodes` popup leaf. Navigation uses ordinary system-tab activation, including same-ID reuse and activation of a collapsed pane.
- Status-bar Tasks retains its bounded preview. Nodes lists the complete directory in original order within a locally scrolling region; summary and navigation remain outside that region. Empty data and failed preview reads do not disable the Open actions.
- Summaries and the footer use Online/Total, counting `online === true` independently of protocol compatibility and including Master through the existing directory normalization. Rows also distinguish provider Unavailable/error state; canonical colon-bearing provider IDs remain visible. File/exec support does not imply Code/PTY launch support. Table rows and popup rows report Online/Offline with the [shared Tasks-style status badge](./webui-tasks.md#shared-status-badges), retaining a separate warning badge for Upgrade required and visible protocol explanations.
- [2026-11-27, user decision] Nodes lists no Sessions; the Sidebar's Node grouping is where Sessions are browsed by Node. Each row's Sessions cell shows the catalog count for that Node (`nodeCounts`) and the active Sessions among loaded rows, and opens Sessions (List) filtered to the Node. Placement IDs outside the directory fold into one collapsed row, except start Nodes, which keep an Unavailable row ([D-webui-system-nodes-missing-fold](./webui-system-view.md#d-webui-system-nodes-missing-fold)). [2026-12-03, coordinator decision] Until the section's first directory load completes or fails, such a row is `Loading…` instead, with its actions disabled for the reason `Loading…` (`missingNodeTarget`); Unavailable and Offline come only from directory data, or from a failed first load as before ([D-webui-node-aware-launchers](../modules/webui.md#d-webui-node-aware-launchers)). Row layout, expansion and the row menu are described in [the System view](./webui-system-view.md#nodes-section).
- [2026-12-03, user decision] Rows carry Code and Terminal actions (`NodeLaunchActions`) beside the row menu, opening at the current Session's cwd on its Node and at `/` elsewhere, through App's ordinary Code and terminal launch.
- The visible Nodes section uses the [pending approvals hook](./webui-node-onboarding.md): the desktop App's shared instance when passed in, otherwise its own. Leaving the section, document hiding or modal close preserve the hook/modal cancellation boundaries. Only explicitly opening New nodes mounts the onboarding modal; directory, pending and catalog reads never load setup credentials. Reconnecting an existing Node has the mounted-dialog lifetime below.

## Existing Node actions

[Restart/revocation](./external-nodes.md#d-node-restart-and-revocation) governs the actions. [2026-12-04, user decision] Approved native CLI, Shell and Foxwarm Node app rows (`canReconnectNode`: credential-managed `cli-node` or `shell-node`) offer one **Reconnect…** item in their row menu, replacing the former Start command and app Reconnect items; all native approved rows offer Delete. Master, Provider-owned and unavailable placement rows have no row menu. The Sidebar's Nodes menu has no row menu, so it has no Reconnect… item; its New nodes entry still reaches reconnect mode through the existing-ID link. Reconnect… opens New nodes in [reconnect mode](./webui-node-onboarding.md#reconnect-mode) for that Node: nothing is created, and the chosen platform and method get a replacement credential for the same Node ID, which keeps its child Nodes, Agent references and Session placement. A Node whose list entry has `launch.method: "app"` is the Foxwarm Node desktop app: its type cell reads "Foxwarm Node app · Windows" or "· macOS" from `launch.platform` (plain "Foxwarm Node app" otherwise).

The `masterNode: false` directory omits the synthetic master across launchers and System, including for a Session without a selected Node.

When previews are configured, a Node that can serve them has a Ports button in its row actions, also on master and Provider-owned rows that have no row menu. It opens the [Node previews](./webui-node-previews.md) dialog. Ports sits on the Node row because the port list belongs to one Node and Management › Nodes is where each Node's status and per-Node actions already are; the sidebar Code and Terminal launchers open workbench tabs and choose a Node only as their target.

Reissue requires a second explicit confirmation. Its one-time response and copyable token or pairing code live only in the mounted dialog, with the platform, method and inputs frozen to the issued method. Closing aborts pending requests and discards late responses without retry or implicit revocation. No token enters browser storage or a request URL.

Deletion previews descendants and requires a checked cascade confirmation when children exist. A mixed Provider subtree disables deletion and directs the operator to its Provider. Successful reissue/deletion reuse the ordinary directory refresh; no new realtime subscription is added. [Administrator API ownership](./external-nodes.md#administrator-node-maintenance) keeps authorization and revocation outside the UI.

## Design decisions

### D-webui-nodes-workbench

[2026-10-14; superseded 2026-11-03 by [D-webui-system-page](./webui-system-view.md#d-webui-system-page), user decision] Nodes was a separate operational Workbench page. It is now the Nodes section of System. Setup continues to own configuration and authorization, and ordinary system-tab and popup navigation is still reused instead of another dashboard or host protocol.
