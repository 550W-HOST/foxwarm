# Unit: WebUI Desktop Window Sharing

Files: packages/webui/src/desktopSharing.ts, packages/webui/src/components/DesktopSharing.tsx, packages/webui/src/components/DesktopAccessRequest.tsx, packages/webui/test/desktopSharing.e2e.mjs, packages/webui/test/mainHostDesktopSharing.e2e.mjs
Secondary files: packages/webui/src/components/SystemNodes.tsx, packages/webui/src/components/QuestionCard.tsx, packages/webui/src/sessionQuestions.ts, packages/webui/src/i18n/en/desktopSharing.ts

## Purpose

Lets an administrator who isn't at a computer see and change which of its windows [desktop tools](./node-app-desktop.md) may use: in Management › Nodes details, and in the Chat when an agent asks with `desktop_request_access`.

## Function Index

| Function | File | Description |
|---|---|---|
| `useDesktopSharing(nodeId, options)` | desktopSharing.ts | One computer's setting and shares, its open windows while `listWindows` is set, and the share and stop requests |
| `groupDesktopWindows(windows, filter)` | desktopSharing.ts | Open windows by app, in the computer's order |
| `DesktopWindowPicker(props)` | DesktopSharing.tsx | The window list shared by the Node dialog and the Chat request |
| `DesktopSharing(props)` | DesktopSharing.tsx | The Desktop control section of a Node's details |
| `DesktopAccessRequest(props)` | DesktopAccessRequest.tsx | The question dock's form for a request |
| `useNodeName(nodeId)` | DesktopAccessRequest.tsx | A Node's display name where the page has the directory, else its ID |
| `DesktopRequestCard` | QuestionCard.tsx | A request's timeline card |

## Design Decisions

### D-webui-desktop-sharing

[2026-12-29, user decision] An administrator can choose windows in the WebUI, by window or by whole app. Switching between Off, Selected windows and Entire desktop stays on that computer, so the WebUI shows the setting and where to change it.

- **Titles.** Open windows are listed only while a picker is open. Titles stay in that component's memory, are read with `no-store`, and are never stored, logged or put in an answer. Resolved cards and answer bubbles say only whether anything was shared.
- **Sharing is immediate.** Each Share or Stop sharing button is its own request, and the reply is the new state. A whole app is confirmed first, because it includes dialogs and new windows and lasts across restarts. Windows of a shared app have no button of their own.
- **The limit is said once,** in the section while Selected windows is set: this restricts desktop tools, not agents that can run commands.

### D-webui-desktop-request

A request is a [question](./session-questions.md) whose only item carries `desktopAccess: {node}` and the agent's reason. It reuses the question record, notifications, dock and card.

- The reason is quoted under a label that says the agent wrote it, apart from the interface's own words.
- Several windows and apps can be shared before Done. Done reads the state again and answers `{answers: [{shared: true}]}` when the computer shares anything at that moment (or shares its entire desktop), and skips when nothing is shared. When that read fails, or desktop control is off, nothing is answered and the card says why. It looks at the current state rather than at what was pressed here, so a reload on a phone, or a window shared earlier, isn't reported as a refusal.
- `canDecide: false` shows the reason and that an administrator has to share; nothing is read from the computer. A message in the composer doesn't answer a request.

## Behavior

- **`apps[].id` is opaque.** It identifies an app for stopping and for grouping windows (`appId` on listed windows); the UI shows only names. Windows whose app can't be shared are grouped by app name.
- **Conflicts.** A 409 (the window closed, or the setting changed on the computer) reads everything again and says which it was. 501, 503 and 403 mean an app that can't manage sharing, a computer that is offline and a user who isn't an administrator.
- **Where the section shows.** On Nodes that declare the `desktop-sharing` service. A connected Windows or macOS Foxwarm Node app without it is told to update; other Nodes show nothing. The service isn't listed among the Node's capability tags.
- **One source of state.** `useDesktopSharing` keeps reads and writes of a panel apart: a share or stop drops the read under way, and reads asked for meanwhile, such as the one when the picker closes, run after it. A state other than Selected windows drops the list, and so does losing the computer; the Node dialog also follows the directory's online state. While an answer is being sent, the list is locked.
- With desktop control off or the computer unreachable, only Skip is available.
- Any `desktop_request_access` call is a question card. One that returned at once says that the entire desktop is already available or that desktop control is off (`mode` in its result).
- The footer with Skip and Done stays in view under a long list ([`DockActions`](./session-questions.md)), and every button in the list is at least 44px high on touch screens.

## Tests

`desktopSharing.e2e.mjs` runs the Nodes page and the Chat against a mock of Main's routes. `mainHostDesktopSharing.e2e.mjs` runs a request and the Node section on a real Main with a Node that answers the service, and checks that no title reaches the model, the Session or the log. `FOXWARM_WEBKIT=<module>` runs it in WebKit; `FOXWARM_SCREENSHOT_DIR` saves the main states, and `FOXWARM_DESKTOP_SHARING_SHOTS=all` every state in both languages, themes and sizes.
