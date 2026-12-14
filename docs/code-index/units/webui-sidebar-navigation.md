# Unit: webui-sidebar-navigation

Files: packages/webui/src/components/SidebarNav.tsx, packages/webui/src/components/NodesMenu.tsx, packages/webui/src/nodeLaunch.ts
Secondary files: packages/webui/src/components/Sidebar.tsx, packages/webui/src/components/CollapsedSidebar.tsx, packages/webui/src/components/NodeLaunchActions.tsx, packages/webui/src/components/NodeOnboardingModal.tsx, packages/webui/src/components/TerminalList.tsx, packages/webui/src/App.tsx

## Purpose

The desktop Sidebar's top: the brand row, the navigation row and the Nodes menu, which launches Code and terminals on any Node. The collapsed rail carries the same entries. The Session list below them is [webui-session-list](./webui-session-list.md).

## Function Index

| Symbol | File | Role |
| --- | --- | --- |
| `SidebarNavRow` | SidebarNav.tsx | One row of 32px navigation buttons; shows every label beside its icon when all fit the measured row width, otherwise none. |
| `useNodesMenu` / `PendingApprovalsDot` | NodesMenu.tsx | The Nodes popover and onboarding-modal state for one trigger (below the Sidebar row, beside the rail), and the approvals dot on that trigger. |
| `nodeLaunchDefaultPath` / `orderNodeLaunchTargets` / `filterNodeLaunchTargets` / `nodeLaunchTitle` / `navLabelsFit` | nodeLaunch.ts | Launch path defaults, Node row order and filter, launch tooltips, and the all-or-nothing label decision. |

## Design Decisions

[2026-12-14] User decision: Ctrl/Cmd+B shows or hides the sidebar, and the collapse and expand buttons' tooltips name the key; rules in [D-webui-workbench-shortcuts](./webui-workbench.md#d-webui-workbench-shortcuts).

### D-sidebar-navigation

[2026-11-03] User decision. The expanded desktop sidebar has, top to bottom: a brand row with the settings split button (`GlobalUiSettingsMenu`: gear opens Setup, attached dropdown opens the menu downward; [2026-11-12]) and the collapse button; compact 32px icon + text navigation rows `System`, `Tasks`, `Search`, `Code ▾`, `Terminal ▾` (`SidebarNavItem`, `data-sidebar-nav=<id>`; the focused tab's entry is highlighted; the Code and Terminal Node/path options stay at the row end); then the Session list. There is no sidebar footer. `Search` opens the History search tab (reusing a blank one); its icon is a magnifier, while the workbench tab keeps the History icon. `Terminal` here creates a new terminal tab, while the status bar's `Terminal panel` toggles the bottom panel. [2026-11-13] With a [window frame provider](./webui-window-frame.md#d-window-frame) the brand row's blank space and the band above the sidebar or rail move the window, extended to the window edges; the sidebar organisation is unchanged. Under the macOS traffic lights the sidebar and rail content start below them.

[2026-12-03] User decision, superseding the five navigation rows. The navigation is one row of icon buttons with tooltips, `System`, `Tasks`, `Search`, `Nodes` (`SidebarNavRow`, `data-sidebar-nav=<id>`). When the measured row is wide enough for every label, all labels show beside their icons; otherwise none does, so a label is never cut. The Code and Terminal rows are gone, with their remembered-path launchers.

- `Nodes` opens a popover (`NodesMenu`; below the button in the Sidebar, beside the rail button in the collapsed rail). Opening refreshes the Node directory and the running-terminal registry. Top to bottom: a `<n> pending approval(s)` row while Node approvals wait (opens New nodes); `Filter nodes`, focused on fine pointers; Node rows; the global open-in-new-window option; `Running terminals`; and a footer with `New nodes` (onboarding modal) and `All nodes` (System › Nodes).
- Node rows: the current Session's Node first, tagged `Current Session` (kept when missing from the directory: `Loading…` with its actions disabled until App's first directory load completes or fails, unavailable after that), then directory order. Each shows its status badges and the Code and Terminal actions shared with System › Nodes (`NodeLaunchActions`). Actions open at the current Session's cwd on its Node and at `/` elsewhere; there is no per-Node path memory. An action the Node can't serve is `aria-disabled` and its tooltip adds the availability reason. Selecting the Node name opens a `Path` editor with `Open Code` (absolute POSIX path required) and `New terminal`.
- The button shows the running-terminal count and, while approvals wait, a dot. On desktop App owns one shared pending-approvals poller (`useNodePendingApprovals` with `background`), paused while the page is hidden. It polls every 30 s while only the dot needs the count, and every 5 s while the Nodes popover, a visible System › Nodes or the New nodes modal shows the approvals; each of these loads at once when it opens (`watched` for System › Nodes, `watch()` registrations for the popover and modal). [2026-12-03, coordinator decision] System › Nodes uses this poller and polls on its own only where App doesn't (mobile, popup and embedded leaves), at 5 s while mounted.
- The button is highlighted while the focused tab is Code or a terminal. Up and Down move between the filter and Node names; Escape closes and returns focus to the button; an outside press or focus moving into an embedded frame such as Code closes it ([shared dismissal](./webui-settings-menu.md)).
- The Code-embedded sidebar is unchanged: its fixed `open-terminal` host message has no Node or path, so it keeps its own launcher. The mobile home keeps its Code and Terminal tool forms with the remembered Code Node and path.

- The collapsed rail keeps the same entries at the top: expand, the stacked Setup gear/settings dropdown, then System, Tasks, Search and Nodes icons; `New session` leads the Session rail. Mobile keeps its own shell contract.

[2026-12-07] User decision ([D-proposals-v1](./proposals.md#d-proposals-v1)): a `Proposals` entry joins the row after `Tasks` (`data-sidebar-nav=proposals`), with the open proposal count as trailing text; the collapsed rail shows it after Tasks with a dot while proposals are open, and the mobile home lists it in the More menu. It opens the [Proposals tab](./webui-proposals.md).

[2026-12-14] User decision ([D-webui-global-search](./webui-global-search.md#d-webui-global-search)): `Search` leaves the navigation row, which is `System`, `Tasks`, `Proposals`, `Nodes`; the Session list's search field at the top of the list takes its place. The collapsed rail keeps its Search button (`data-global-search-rail`, tooltip `Search (Ctrl+K)`), which opens the palette and leaves the rail collapsed; it is never highlighted. The mobile home's Search tab still opens the History search page.
