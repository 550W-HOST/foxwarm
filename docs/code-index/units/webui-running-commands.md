# Unit: webui-running-commands

Files: packages/webui/src/components/RunningCommands.tsx, packages/webui/src/components/BackgroundActivity.tsx, packages/webui/test/mainHostStatusBackground.e2e.mjs, packages/webui/test/mainHostDescendantActivity.e2e.mjs, packages/webui/src/components/execLinks.tsx, packages/webui/test/chatExecLinks.e2e.mjs

Secondary files: packages/webui/src/components/Chat.tsx, packages/webui/src/components/ProcessingStatus.tsx, packages/webui/src/components/SystemSessions.tsx, packages/webui/src/components/ChatTimeline.tsx, packages/webui/src/components/ToolTimelineItems.tsx

## Purpose

Shows a Session's [background commands](./tools-local-io.md#d-exec-list-stop) with a Stop action, and links each background receipt to its completion event.

## Key exports

- `BackgroundActivity` — the line under the status text: running commands and running child Sessions; `RunningCommands` — its command trigger and popover; `RunningCommandList` — the list with Stop, also used by the System inspector; `runningCommandLabel` — a row's collapsed text (summary or first command line); `useRunningCommands`, `fetchRunningCommands`, `stopRunningCommand` — the HTTP calls.
- `ExecIdLink`, `withLeadingExecLink`, `leadingExecId` — the leading `[execId]` link; `indexExecLinks`, `ExecLinkContext`, `findExecLink`, `flashExecLink`, `counterpartRole` — Chat's jump controller.

## Running background commands

**Directly requested (2026-11-18), design approved by the coordinator.** While a Session has [background commands](./tools-local-io.md#d-exec-list-stop), the [line under the status](#the-line-under-the-status) shows how many, also when idle. Its popover lists each command (Node when not `master`, elapsed time) with a Stop action that reads `Stopping…` until the row disappears; refusals show inline (`This Node can't stop commands.` and similar) and can be retried. The count is the Session DTO's `runningExecs`, carried by realtime state and, since 2026-12-21, by the `/history` response's `session` too. Chat replaces its Session record with a history response's `session` unless a realtime state arrived while that read was in flight, so before the field was added a history read started after the latest realtime state hid the count until the next state change, and the prefetched history a new tab opens with showed none; the list is fetched from `GET /api/sessions/{id}/execs` only while the popover is open and refreshed every 2 seconds, and Stop posts to `POST /api/sessions/{id}/execs/{execId}/stop`. Both routes resolve the Session like Session Stop and are not offered to scoped WebUI identities. The [System inspector](./webui-system-view.md) reuses `RunningCommandList` under "Running commands", shown only when the catalog row has a count, so inspecting a Session never loads it just to look for commands.

### The line under the status

**[2027-01-01, user request; coordinator design]** The count used to follow the status text and moved whenever that text changed length. It now stands in a second line of small muted text, together with the number of running child Sessions, starting where the status text starts (past the fox).

- Copy: `1 command running`, `2 child sessions running`, together `1 command · 2 child sessions running`; a zero part is left out. On a narrow screen the end is cut, never wrapped.
- Nothing moves: the status slot is 56px, a 32px status line and this 24px line, which stays empty while nothing runs. A Session without a status keeps its text line empty too. A control's outcome (a failed Stop) takes the line while it is free, else one more below it.
- **[2027-01-01, user decision] The child number counts what the Session panel calls running**: Sessions that execute, wait for a command, another Session or a wake, or have something queued. One that waits only for the user (a question or an approval), failed, or stopped isn't counted, nor is an [old wait](./live-overview.md#d-attention-window). It is `running` of the [descendant-activity read](./webui-simple-mode.md#api), which the Session list already makes for its rows and which now includes every open Session (`badgeIds` in `boundedSessionList.ts`): all depths, listed or not, refreshed with the list and never polled. The list's own branch icon keeps `busy`: the list tells running and waiting Sessions apart everywhere. `mainHostDescendantActivity.e2e.mjs` compares the number with the panel's classification.
- The command part opens its list. The Session part opens the [Session panel](./webui-session-panel.md) at Child sessions, unfolded; without a panel (phones, pop-up windows) it is plain text. Under a coarse pointer the touch areas reach past the line, mostly downward, without making it taller.
- Simple mode, WebUI identities and members, who don't get these numbers, keep the one-line row with the status at its bottom.

`mainHostStatusBackground.e2e.mjs` covers the numbers, positions, both actions and the phone; `statusCopyWipe.e2e.mjs` the slot with every combination.

**Directly requested (2026-11-22).** A collapsed row shows the exec call's `summary` (the purpose the collapsed exec card shows), or the command's first non-blank line in monospace when the call gave none (`runningCommandLabel`). Tapping or clicking the row (a chevron marks it; no hover-only controls) expands the full command, rendered like the expanded [exec tool card](./webui-tool-timeline.md): `ExecCommandText` with inline-marked, language-highlighted heredoc bodies, in a bounded scrolling block. The summary stays as the row heading; Node, elapsed time and Stop are unchanged. On coarse pointers the row toggle and Stop are at least 40px tall. The summary comes from the list rows' additive `summary` field ([D-exec-list-stop](./tools-local-io.md#d-exec-list-stop)). `chatExecLinks.e2e.mjs` covers the summary and first-line fallback, the expanded highlighted heredoc, Stop on a row, and tap expand/collapse on a phone viewport.

**Directly requested (2026-11-22).** The popover opens above its trigger and stays inside the viewport on phones in portrait and landscape, also with a row expanded and when the trigger sits at the right end of its line. While open it follows the trigger each frame: the shared `clampAnchoredMenuHorizontally` shifts it sideways inside the Chat pane and the viewport (the same placement the Session settings menu uses), and its height is capped at the room above the trigger below the top safe area, so a long list scrolls inside it. It stays hidden until placed. `chatExecLinks.e2e.mjs` checks the bounds at 360×780 and 844×390 with the trigger pushed to the right edge, collapsed and expanded.

`Chat` also owns the [execId link](./webui-tool-timeline.md#exec-id-links) controller: `indexExecLinks` records which receipts and completion events loaded history contains, a mounted counterpart is scrolled to and flashed directly, and one hidden in a collapsed group or an older window is revealed through the same `searchTarget` path Search uses, then flashed once mounted. The scrolling, waiting and giving up are Chat's shared [jump](./webui-chat-viewport.md#jumps). `chatExecLinks.e2e.mjs` covers both and the control
