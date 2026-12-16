# Unit: WebUI Agent transfers

Files: packages/webui/src/agentTransfers.ts, packages/webui/src/components/AgentTransfersPanel.tsx, packages/webui/src/components/AgentTransferJob.tsx, packages/webui/src/components/AgentTransferReport.tsx, packages/webui/src/components/FrozenAgentLine.tsx, packages/webui/src/i18n/en/agentTransfers.ts, packages/webui/src/i18n/zh-CN/agentTransfers.ts, packages/webui/test/agentTransferFixture.mjs, packages/webui/test/setupAgentTransfers.e2e.mjs, packages/webui/test/mainHostAgentTransfers.e2e.mjs

Secondary files: packages/webui/src/components/SetupView.tsx, packages/webui/src/components/SystemAgents.tsx, packages/webui/src/components/SystemAgentLayers.tsx, packages/webui/src/components/SystemView.tsx, packages/webui/src/components/SessionListCore.tsx, packages/webui/src/components/AgentCreationMenu.tsx, packages/webui/src/components/ChatComposer.tsx, packages/webui/src/SimpleApp.tsx, packages/webui/src/App.tsx, packages/webui/src/EmbeddedWebUiApp.tsx, packages/webui/src/attachmentSend.ts, packages/webui/src/agentCreation.ts, packages/webui/src/index.css

## Purpose

The browser side of [portable Agent export](./agent-transfer.md#portable-agent-export): **Setup › Agent transfers**, where an administrator exports one Agent as a `.fwagent` file, and the frozen state of an Agent wherever Agents are listed. A file is turned into a new installation offline with `foxwarm agent convert` ([offline conversion](./agent-transfer.md#offline-conversion)). Everything here consumes the [administrator HTTP contract](./agent-transfer.md#administrator-http-contract); this unit adds no route or job semantics.

## Discovery and placement

- Setup shows the **Agent transfers** tab, last, only when `GET ./api/setup/status` carries `capabilities.agentTransfers`, and never in forced first run. Setup is administrator-only, so a scoped identity's WebUI never reaches it; a route answering 403 (a principal that isn't an administrator any more) replaces the panel with the forbidden line. The panel mounts on first open and stays mounted, like MCP, so a job it shows keeps updating while another tab is active.
- The panel offers export; `export:false` shows that section as unavailable. `admissions:false` shows a notice and disables Export and Retry; download, discard, cancel and Unfreeze stay.
- The Simple mode Setup overlay is the same `SetupView`, so it shows the tab too.

## Behavior

- **Layout.** The latest transfer (the occupied job, else one this page started or picked, else the newest one changed in the last 24 hours unless discarded here), then Export, the frozen Agents with Unfreeze, and the other recent transfers (newest first, paged with Show more; a row opens that job in the top card).
- **Export.** Agent (the shared `Select`, [D-webui-shared-select](./webui-small-components.md#d-webui-shared-select); frozen ones marked), **Migrate** or **Backup** (Backup refused in the form for a frozen Agent), the credentials warning (history is exported as is; saved secrets aren't included and are listed by name) and the freeze note (no new work while frozen; timers and notifications due meanwhile may be missed, so export when the Agent is idle) are always visible before Export. Create sends a fresh `requestId`, reused only by transient-failure retries. Session IDs a refusal carries are listed under the form (a 409) or in the job card (a job failure). `busy` covers both running work and queued input in an idle Session (which can't enter while the Agent is frozen), so its advice names both: wait for or stop running Sessions; unfreeze and handle a queue, then retry. Any other code that lists Sessions (such as a name collision) shows them under a neutral heading without advice. While a job holds the installation's single slot, Export is disabled with a hint: a `ready` file holds it even after its download, so the hint says to download and discard it or wait for its expiry; any other occupying job says to finish or discard the current transfer.
- **Job card** (`AgentTransferJob.tsx`). State pill, Migrate or Backup, start time and attempt; server progress (phase label, bytes of total or records, indeterminate without `totalBytes`). Actions come from state and flags: Download (ready export) is an ordinary `<a href="…/content" download>`, so the browser streams to disk and resumes on its own; Retry when `retryable` (with `attempt`), else Export again (prefills the form); Cancel when `cancellable`; Discard for a ready file (asks first, then rereads the job and deletes only if it still shows this card's ready attempt); Dismiss for failed and expired, which only removes the card from this page and reloads, because a retry elsewhere may have made a newer file under the same job ID that `DELETE` would remove; Unfreeze when the export's Agent is frozen and its snapshot isn't running. Expiry and size come from the job; the card rereads the job when `expiresAt` passes. An unfamiliar state shows its name.
- **Report** (`AgentTransferReport.tsx`, a ready export). Contents (Sessions, Archive messages, Tasks, timers, files, images and audio, total size), not included (`excludedStores` as labels, unknown names as text; secrets, dropped identities and other omissions by kind) and things to check (dependencies and unknown kinds as text). Each list shows its first 12 names and one expander (Show N more, then Show less); opening a list with more entries than the 100-detail preview reads every page of `GET J/report` once, following `nextOffset` to the end (it stops only if the offset stops advancing), and groups the details by kind in one pass. No list scrolls inside a box.
- **Naming.** Cards and rows use the local Agent's display name.
- **Polling.** Only the card's job, every 1.5 seconds while the server works on it (queued, exporting or cleanup pending), backing off on failures; a 404 reloads the list.
- **Agent registry.** Every action and every observed job state change dispatches `foxwarm:agents-changed` (`notifyAgentsChanged`); App, System › Agents, the panel and Simple mode reload `GET ./api/agents` on it.

### Frozen Agents where Agents are listed

`frozenForTransfer` from `GET ./api/agents` is authoritative. Unfreeze (`useUnfreezeAgent`) asks first, posts `./api/agents/{name}/unfreeze` and dispatches the refresh. The pages that read the Agent list (App, Simple mode, the embedded sidebar) also publish its frozen Agents to a small page-level store (`publishFrozenAgents`, `useAgentFrozen`), for surfaces that only know a Session ID; the embedded sidebar reads again on `foxwarm:agents-changed`. Administrator roots without that list (a chat popup window, the embedded chat) mount `useFrozenAgentsSource`, which reads `GET ./api/agents` at start, on `foxwarm:agents-changed` and when the window regains focus (the embedded sidebar is another document). Scoped identities use their own root, which mounts no source: they have no Agent list permission and rely on the 409 refusal.

The server refuses new Sessions, forks and input in a frozen Agent ([D-agent-export](./agent-export.md#d-agent-export), [WebUI refusal](./dotnet-webui-core.md)), so the WebUI doesn't offer them:

- System › Agents: a Frozen pill in the list row and, in the inspector header, the frozen notice with Unfreeze; the row's + and the inspector's New session are disabled with the explanation as their tooltip.
- Session list grouped by Agent: a snowflake beside the group name; the group's + is disabled with the explanation as its tooltip; its context menu disables New session and adds the explanation and Unfreeze (failures in an alert). Fork is disabled for a frozen Agent's Sessions.
- New session: a snowflake on the Agent's tag and, when it is selected, the explanation with Unfreeze, and Create disabled. The sidebar's direct-create button (an installation with only `main`) is disabled while `main` is frozen; its options control still opens the dialog.
- Chat composer: in a Session whose owning Agent is frozen (Chat's loaded Session record, `agent` or its canonical ID's prefix, else an alias the caller resolved; nothing until known, so an old link to a Session moved to another Agent never shows or unfreezes the old prefix's Agent), the editor, attachments and Send are disabled, and the explanation with Unfreeze sits above the input (Unfreeze only outside scoped identities). While it shows, Agent lists read again every 30 seconds.
- Simple mode: when the topics' Agent (`main`) is frozen, a notice under the header says conversations are paused for a transfer, with Resume (the same route); New topic and the composer are disabled, and a failed first topic shows no separate error. It rereads every 30 seconds while frozen, since a Backup export unfreezes by itself. When conversations resume and no topic is open, the page starts the topic it couldn't start while paused.

When an action races a freeze made elsewhere, the server answers `409 {code: "agent_frozen"}`. A message send then leaves a "Message not sent" notice with the explanation and keeps the draft; New session (including from System › Agents) and Fork show the explanation in an alert. Each also asks Agent lists to read again, so the surface switches to its frozen state.

## Copy

All visible text, tooltips and labels are in the `agentTransfers` area (also used by the other Agent surfaces for Unfreeze), plus `systemAgents.pill.frozen`, `systemAgents.inspector.frozen`, `agentCreation.frozen`, `chat.send.notSent`, `composer.placeholder.frozen` and `simple.paused.*`. Backend codes map to copy in `agentTransfers.ts`; codes without copy show the server's `error` text, and `unsupported_agent` shows it as a second line.

## Verification

`setupAgentTransfers.e2e.mjs` mounts Setup and System › Agents against `agentTransferFixture.mjs`, which implements the export contract in memory and advances a job one step per `GET`: no tab or request without the capability; a 403 principal; the Agent `Select` as a drawn list on a desktop and the system picker on a touch screen; Migrate export with the credentials warning, progress, the ready card and its slot hint, the download saved to disk (no `Response.blob()`), the freeze kept and Unfreeze, then Discard; Backup refused for a frozen Agent, an asynchronous busy failure with the Session list and its advice, Retry of attempt 1, and the freeze released; a synchronous busy refusal; an expired Migrate export with Retry, Discard and Unfreeze; paused admissions; seeded jobs waiting for running work (with the in-progress slot hint), failed and retryable as the server reports it (Dismiss sends no request), failed with a name collision whose Sessions show under the neutral heading, cancelled with Export again, failed with the server's detail, and cleaning up after a cancel; and the frozen state in System › Agents. The main flows run in English on a desktop and in Chinese on a phone; `AGENT_TRANSFERS_SCREENSHOT_DIR` runs every combination and collects screenshots of every state.

`mainHostAgentTransfers.e2e.mjs` runs the original App on an owned file-mode Main with its real transfer routes and a scripted model:

- the capability offers export only;
- Migrate (choosing the Agent through the `Select` list): the downloaded file equals the stored package parts byte for byte and the job's SHA-256, a ranged read with `If-Range` resumes it, and a stale validator returns the whole file. The ready file's slot hint shows after the download. The freeze shows in Setup, System › Agents, the session group, New session, the group menu and the composer, Unfreeze from the composer releases it, and Discard frees the slot;
- Backup releases the freeze by itself, and a message sent from the composer gets its reply;
- the Backup file the browser downloaded goes through this build's `foxwarm agent convert` into a new directory, which boots as an installation listing the Agent and its Session with history;
- a running Session makes the export fail as busy, naming it, and Retry succeeds once it settles;
- a job whose expiry was moved into the past no longer downloads, and Retry, Discard and Unfreeze work;
- a message sent after another administrator froze the Agent is refused, explained and kept as a draft;
- Simple mode is paused by a real Migrate export of `main` and resumed, on a desktop and a phone;
- an idle Session's queued message makes Migrate busy with the advice for both cases; after another client removes it and retries, Dismiss on the page's stale failed card sends no `DELETE` and the newer ready attempt survives;
- a name collision (`MyWork`, `mywork`) fails `invalid_package` and lists both under the neutral heading;
- an old link to a Session moved from `main` to `team`: frozen `main` leaves it writable, frozen `team` locks it and its Unfreeze releases `team`;
- the embedded chat and sidebar and a chat popup, opened while frozen, show it; Unfreeze from the sidebar's group menu re-enables its +, the embedded chat follows on focus, and the popup's own Unfreeze re-enables its composer;
- System › Agents disables New session for a frozen Agent, and a creation racing a freeze made elsewhere shows the explanation without an unhandled rejection;
- 130 excluded links make a report whose list reads both pages and shows every name;
- Simple mode with no topic and a frozen `main` starts a topic once Resume unfreezes it.

## Open Questions

None.
