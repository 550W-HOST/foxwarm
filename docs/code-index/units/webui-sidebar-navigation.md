# Unit: webui-sidebar-navigation

Files: packages/webui/src/components/SidebarNav.tsx, packages/webui/src/components/NodesMenu.tsx, packages/webui/src/components/NodeMenuList.tsx, packages/webui/src/nodeLaunch.ts, packages/webui/test/sidebarNav.e2e.mjs
Secondary files: packages/webui/src/components/Sidebar.tsx, packages/webui/src/components/CollapsedSidebar.tsx, packages/webui/src/components/NodeLaunchActions.tsx, packages/webui/src/components/NodeOnboardingModal.tsx, packages/webui/src/components/TerminalList.tsx, packages/webui/src/App.tsx

## Purpose

The desktop Sidebar's top: the brand row, the navigation row and the Nodes menu, which launches Code and terminals on any Node. The collapsed rail carries the same entries. The Session list below them is [webui-session-list](./webui-session-list.md).

## Function Index

| Symbol | File | Role |
| --- | --- | --- |
| `SidebarNavRow` | SidebarNav.tsx | One row of 32px navigation buttons; shows icons with labels when all fit the measured row width, else labels alone when those fit, else icons alone. |
| `useNodesMenu` / `PendingApprovalsDot` | NodesMenu.tsx | The Nodes popover and onboarding-modal state for one trigger (below the Sidebar row, beside the rail), and the approvals dot on that trigger. |
| `NodeMenuRow` / `NodeMenuFilter` / `useSteadyNodeRows` / `moveNodeMenuFocus` | NodeMenuList.tsx | The Node rows shared with the composer's Node picker. |
| `nodeLaunchDefaultPath` / `orderNodeLaunchTargets` / `filterNodeLaunchTargets` / `nodeLaunchTitle` / `navLabelsFit` | nodeLaunch.ts | Launch path defaults, Node row order and filter, launch tooltips, and the row-wide label fit check. |

## Design Decisions

[2026-12-14] User decision: Ctrl/Cmd+B shows or hides the sidebar, and the collapse and expand buttons' tooltips name the key; rules in [D-webui-workbench-shortcuts](./webui-workbench.md#d-webui-workbench-shortcuts).

### D-sidebar-navigation

[2026-11-03; updated 2026-12-16] The expanded desktop Sidebar has a brand row (the instance name truncates with its full text in the tooltip) with the settings button ([gear and menu](../modules/webui.md#d-webui-settings-placement)) and Collapse, a measured navigation row (`SidebarNavRow`, `data-sidebar-nav=<id>`) and the Session list. The row offers Manage, Proposals and Nodes. Labels show beside all icons when they fit; [2026-12-19, user decision 12] when only the labels fit (English Manage, Proposals and Nodes at the default 256px width, also with a two-digit terminal count) the buttons show the labels without icons, keeping an attention dot on the label; otherwise icons alone with tooltips. All buttons switch together (`data-sidebar-nav-labels` is `full` or `labels`), so a label is never cut. Under a [window frame](./webui-window-frame.md#d-window-frame) the brand's blank space and the band above the sidebar or rail move the window; the controls clear the macOS traffic lights.

- `Nodes` opens a popover (`NodesMenu`; below the button in the Sidebar, beside the rail button in the collapsed rail). Opening refreshes the Node directory and the running-terminal registry. Top to bottom: while Node approvals wait, the pending requests with Approve on each ([`NodePendingList`](./webui-node-onboarding.md) `menu`: the first three, Show all opening New nodes, kept with the approval's result until the popover closes; 2026-12-18, user-approved); `Filter nodes`, focused on fine pointers; Node rows; the global open-in-new-window option; `Running terminals`; and a footer with `New nodes` (onboarding modal) and `All nodes` (Management › Nodes).
- Node rows (`NodeMenuList.tsx`, shared with the composer's [Node picker](./webui-chat-composer.md#d-composer-session-node-picker)): online Nodes first, then the others (user, 2026-12-29), each group starting with the current Session's Node and then in directory order. The order is fixed while the menu is open: a Node that connects or drops changes its status in place, a new one goes last, and the next opening sorts again. The current Session's Node is tagged `Current Session` (kept when missing from the directory: `Loading…` with its actions disabled until App's first directory load completes or fails, unavailable after that; an editor project, which can't open Code or a terminal, isn't listed). Each shows its status badges and the Code and Terminal actions shared with Management › Nodes (`NodeLaunchActions`). Actions open at the current Session's cwd on its Node and at `/` elsewhere; there is no per-Node path memory. An action the Node can't serve is `aria-disabled` and its tooltip adds the availability reason. Selecting the Node name opens a `Path` editor with `Open Code` (absolute POSIX path required) and `New terminal`.
- The button shows a terminal icon with the running-terminal count and, while approvals wait, a dot. On desktop App owns one shared pending-approvals poller (`useNodePendingApprovals` with `background`), paused while the page is hidden. It polls every 30 s while only the dot needs the count, and every 5 s while the Nodes popover, a visible Management › Nodes or the New nodes modal shows the approvals; each of these loads at once when it opens (`watched` for Management › Nodes, `watch()` registrations for the popover and modal). [2026-12-03, coordinator decision] Management › Nodes uses this poller and polls on its own only where App doesn't (mobile, popup and embedded leaves), at 5 s while mounted.
- The button is highlighted while the focused tab is Code or a terminal. Up and Down move between the filter and Node names; Escape closes and returns focus to the button; an outside press or focus moving into an embedded frame such as Code closes it ([shared dismissal](./webui-settings-menu.md)).
- The Code-embedded sidebar is unchanged: its fixed `open-terminal` host message has no Node or path, so it keeps its own launcher. The mobile home keeps its Code and Terminal tool forms with the remembered Code Node and path.

- The collapsed rail keeps Expand, the settings split button, Manage, Proposals, Search and Nodes. The embedded Sidebar sends `open-agents` for Manage and `open-setup` for the gear. [Proposals](./webui-proposals.md) shows the open count in the expanded row, a dot on the rail and the count in the mobile More menu.

[2026-12-14] User decision ([D-webui-global-search](./webui-global-search.md#d-webui-global-search)): `Search` leaves the navigation row; the Session list's search field at the top of the list takes its place. The collapsed rail keeps its Search button (`data-global-search-rail`, tooltip `Search` with the key), which opens the palette and leaves the rail collapsed; it is never highlighted. The mobile home's Search tab still opens the History search page.
