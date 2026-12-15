# Unit: WebUI Agent transfers

Files: packages/webui/src/agentTransfers.ts, packages/webui/src/agentTransferUpload.ts, packages/webui/src/components/AgentTransfersPanel.tsx, packages/webui/src/components/AgentTransferJob.tsx, packages/webui/src/components/AgentTransferPreview.tsx, packages/webui/src/components/AgentTransferReport.tsx, packages/webui/src/i18n/en/agentTransfers.ts, packages/webui/src/i18n/zh-CN/agentTransfers.ts, packages/webui/test/agentTransferFixture.mjs, packages/webui/test/setupAgentTransfers.e2e.mjs, packages/webui/test/mainHostAgentTransfers.e2e.mjs, packages/webui/test/hostedAgentTransfers.e2e.mjs, packages/webui/src/components/FrozenAgentLine.tsx

Secondary files: packages/webui/src/components/SetupView.tsx, packages/webui/src/components/SystemAgents.tsx, packages/webui/src/components/SystemAgentLayers.tsx, packages/webui/src/components/SystemView.tsx, packages/webui/src/components/SessionListCore.tsx, packages/webui/src/components/AgentCreationMenu.tsx, packages/webui/src/SimpleApp.tsx, packages/webui/src/App.tsx, packages/webui/src/agentCreation.ts, packages/webui/src/index.css

## Purpose

The browser side of [self-service Agent transfer](./agent-transfer.md#d-portable-agent-transfer): **Setup › Agent transfers**, where an administrator exports one Agent as a `.fwagent` file and imports one, and the frozen state of an Agent wherever Agents are listed. Everything here consumes the [administrator HTTP contract](./agent-transfer.md#administrator-http-contract); this unit adds no route or job semantics.

## Discovery and placement

- Setup shows the **Agent transfers** tab, last after Members, only when `GET ./api/setup/status` carries `capabilities.agentTransfers`, and never in forced first run. Setup is administrator-only, so a scoped identity's WebUI never reaches it; a route answering 403 (a principal that isn't an administrator any more) replaces the panel with the forbidden line. The panel mounts on first open and stays mounted, like MCP, so a job it shows keeps updating while another tab is active.
- `export:false` or `import:false` shows that section as unavailable (file mode shows import that way). `admissions:false` shows a notice and disables Export, Choose file and Retry; download, discard, cancel and Unfreeze stay.
- The Simple mode Setup overlay is the same `SetupView`, so it shows the tab too.

## Behavior

- **Layout.** The latest transfer (the occupied job, else one this page started or picked, else the newest one changed in the last 24 hours unless discarded here), then Export, Import, the frozen Agents with Unfreeze, and the other recent transfers (newest first, paged with Show more; a row opens that job in the top card).
- **Export.** Agent (frozen ones marked), **Migrate** or **Backup** (Backup refused in the form for a frozen Agent), the credentials warning (history is exported as is; saved secrets aren't included and are listed by name) and the freeze note are always visible before Export. Create sends a fresh `requestId`, reused only by transient-failure retries. A 409 `busy` lists the busy Session IDs under the form; an asynchronous `busy` failure lists them in the job card.
- **Job card.** State pill, Migrate or Backup, start time and attempt; server progress (phase label, bytes of total or records, indeterminate without `totalBytes`). Actions come from state and flags: Download (ready export) is an ordinary `<a href="…/content" download>`, so the browser streams to disk and resumes on its own; Retry when `retryable` (with `attempt`), else Export again (prefills the form); Cancel when `cancellable`; Discard for ready (asks first), failed and expired; Unfreeze when the export's Agent is frozen and its snapshot isn't running. Expiry and size come from the job; the card rereads the job when `expiresAt` passes.
- **Import upload** (`agentTransferUpload.ts`, module state so it survives tab switches and Setup closing). A worker created from an inline Blob hashes consecutive 1,048,576-byte slices with `crypto.subtle`; create sends `bytes` and the ordered `partSha256`; parts go one PUT at a time with the slice as body. Network errors, 502, 503 (except `admissions_closed`), 504 and 429 retry with `Retry-After` or 1, 2, 4… seconds (at most 30); the card shows the countdown. After the last part the page rereads `missingParts`, sends any still missing, then `POST plan {}` seals. A reload loses the `File`: the card offers Choose file; a file is accepted only if its size and every slice digest match the job's list, and then only `missingParts` are sent. A mismatch sends nothing. The chosen file's name is kept in `localStorage` (`foxwarm_agent_transfer_upload_v1`) to name the interrupted upload.
- **Preview.** Report sections: conflicts (codes as copy, with the name), contents (Sessions, Archive messages, Tasks, timers, files, images and audio, total size; timers arrive paused), not included (`excludedStores` as labels, unknown names as text; secrets, dropped identities and other omissions by kind) and things to check (dependencies, remaps and unknown kinds as text). Each list shows its first 12 names and one expander labelled with that list's own remaining or total count (Show N more, Show all N, then Show less); opening a list with more entries than the 100-detail preview pages in `GET J/report` once. No list scrolls inside a box. Renamed Sessions start collapsed when every loaded rename follows Import as (`<source>/x → <name>/x`), since the line beside Import as already says so; exceptions such as dropped identities are their own lists. **Import as** is checked by `POST plan {importAs}`, never against the local Agent list; `main` says it needs a new name. The `review` block lists memory files, skills and the number of the Agent's own rules; Import needs the reviewed checkbox, an unchanged checked name, no conflicts and a `planRevision`. Commit sends `reviewed:true` and the display name with a `requestId` stored per job, plan revision and display name (`foxwarm_agent_transfer_commit_v1`), so a lost reply is never repeated under a new key.
- **Display name** (decision, 2026-12-16). Under Import as, an editable field sets the imported Agent's display name; it is sent with the commit, so changing it needs no new plan. It starts as the package's `sourceDisplayName`. When an Agent here already uses that name (trimmed, case-insensitive, from the local Agent list), it starts as `<name> (<new ID>)` and follows Import as until edited, and a note says another Agent uses the name; the note also shows when the typed name is in use. Duplicates are allowed. An empty field imports without a display name, so lists show the ID. The server keeps the package's name when `displayName` is absent, clears it when blank and refuses a multi-line one (`invalid_display_name`).
- **Confirmation refused for capacity.** A 429 `capacity` leaves the job in `preview`: the preview shows the capacity message inline and keeps Import as, the display name and the review, so Import can be sent again under the same key without another validation.
- **After confirmation** the job stays `confirmed` while it prepares files (`progress.phase: "preparing"`, Preparing files) and Foxwarm keeps serving. Only `applying` says Foxwarm restarts briefly; the card polls with backoff through the outage (Reconnecting…) and shows the outcome. `complete` keeps a compact receipt: the card names the new Agent and the secrets to add again from the receipt's secret details, adding "and N more" when `totals.secret` is larger; it shows no report body. An unfamiliar state shows its name.
- **Naming.** Export cards and rows use the local Agent's display name. Import cards name the package's Agent by its ID, and history rows the destination (`importAs`, else the package's Agent): a local Agent with the same ID says nothing about the package.
- **Polling.** Only the card's job, every 1.5 seconds while the server works on it (queued, exporting, receiving, validating, confirmed, applying or cleanup pending), backing off on failures; a 404 reloads the list.
- **Agent registry.** Every action and every observed job state change dispatches `foxwarm:agents-changed` (`notifyAgentsChanged`); App, System › Agents, the panel and Simple mode reload `GET ./api/agents` on it.

### Frozen Agents where Agents are listed

`frozenForTransfer` from `GET ./api/agents` is authoritative. Unfreeze (`useUnfreezeAgent`) asks first, posts `./api/agents/{name}/unfreeze` and dispatches the refresh. The pages that read the Agent list (App, Simple mode, the embedded WebUI) also publish its frozen Agents to a small page-level store (`publishFrozenAgents`, `useAgentFrozen`), for surfaces that only know a Session ID.

The server refuses new Sessions, forks and input in a frozen Agent ([D-agent-export](./agent-transfer.md)), so the WebUI doesn't offer them:

- System › Agents: a Frozen pill in the list row and, in the inspector header, the frozen notice with Unfreeze.
- Session list grouped by Agent: a snowflake beside the group name; the group's + is disabled with the explanation as its tooltip; its context menu disables New session and adds the explanation and Unfreeze (failures in an alert). Fork is disabled for a frozen Agent's Sessions.
- New session: a snowflake on the Agent's tag and, when it is selected, the explanation with Unfreeze, and Create disabled.
- Chat composer: in a Session whose Agent (the ID's prefix, else `main`) is frozen, the editor, attachments and Send are disabled, and the explanation with Unfreeze sits above the input (Unfreeze only outside scoped identities). While it shows, Agent lists read again every 30 seconds.
- Simple mode: when the topics' Agent (`main`) is frozen, a notice under the header says conversations are paused for a transfer, with Resume (the same route); New topic and the composer are disabled, and a failed first topic shows no separate error. It rereads every 30 seconds while frozen, since a Backup export unfreezes by itself.

When an action races a freeze made elsewhere, the server answers `409 {code: "agent_frozen"}`. A message send then leaves a "Message not sent" notice with the explanation and keeps the draft; New session and Fork show the explanation. Each also asks Agent lists to read again, so the surface switches to its frozen state.

## Copy

All visible text, tooltips and labels are in the `agentTransfers` area (also used by the other Agent surfaces for Unfreeze), plus `systemAgents.pill.frozen`, `systemAgents.inspector.frozen`, `agentCreation.frozen` and `simple.paused.*`. Backend codes map to copy in `agentTransfers.ts`; codes without copy show the server's `error` text, and `unsupported_agent`, `unsupported_version` and `invalid_package` show it as a second line.

## Verification

`setupAgentTransfers.e2e.mjs` mounts Setup and System › Agents against `agentTransferFixture.mjs`, which implements the contract in memory and advances a job one step per `GET`: no tab or request without the capability; a 403 principal; Migrate export with the credentials warning, progress, the ready card, the download saved to disk (no `Response.blob()`), the freeze kept and Unfreeze, then Discard; Backup refused for a frozen Agent, an asynchronous busy failure with the Session list, Retry of attempt 1, and the freeze released; a synchronous busy refusal; an expired Migrate export with Retry, Discard and Unfreeze; paused admissions; file mode; an import whose parts get 503 and 429 with `Retry-After`, the blocked `main` preview, a collision, a free name with the suggested display name, review and all 130 details, a confirmation refused for capacity and sent again, and confirmation through three 503s while applying to `complete`; an upload interrupted by a reload that resumes with only the missing parts after a different file is refused; seeded jobs that are validating, failed, preparing (no restart note) and applying (the restart note); and the frozen state in System › Agents. The main flows run in English on a desktop and in Chinese on a phone; `AGENT_TRANSFERS_SCREENSHOT_DIR` runs every combination and collects screenshots of every state.

`mainHostAgentTransfers.e2e.mjs` runs the original App on an owned file-mode Main with its real transfer routes and a scripted model:

- the capability offers export only;
- Migrate: the downloaded file equals the stored package parts byte for byte and the job's SHA-256, a ranged read with `If-Range` resumes it, and a stale validator returns the whole file. The freeze shows in Setup, System › Agents, the session group, New session, the group menu and the composer, Unfreeze from the composer releases it, and Discard frees the slot;
- Backup releases the freeze by itself, and a message sent from the composer gets its reply;
- a running Session makes the export fail as busy, naming it, and Retry succeeds once it settles;
- a job whose expiry was moved into the past no longer downloads, and Retry, Discard and Unfreeze work;
- a message sent after another administrator froze the Agent is refused, explained and kept as a draft;
- Simple mode is paused by a real Migrate export of `main` and resumed, on a desktop and a phone.

`hostedAgentTransfers.e2e.mjs` runs a hosted tenant on PostgreSQL and S3 through the real App; it needs the hosted fixtures:

- the same Migrate path, with the download checked against the job's digest;
- importing that package into the same populated tenant: its own name gives one `agent_conflict`, then a free name is checked, reviewed and confirmed, and its Session arrives with history. The suggested display name `Evaluations (evals-copy)` is stored and shown in the session group;
- `main` from another file-mode installation (`agentTransferSource.mjs`, with an Agent-owned secret, a timer and a 3.5 MB file), given the display name `Field notes`: the upload is cut after two parts and the page reloads, and choosing the file again sends only the missing parts. The preview requires a name, lists the secret and says timers arrive paused. After the import, the timer is paused in System › Timers, the completed card lists the secret to add again, and a new message in the imported Session gets a reply.

Each import also records the time from Import to `complete` and the tenant's availability during the hand-off.

## Open Questions

None.
