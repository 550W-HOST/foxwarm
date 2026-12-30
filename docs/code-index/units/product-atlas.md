# Unit: product-atlas

Files: packages/webui/atlas/journeys.yaml, packages/webui/atlas/generate.mjs, packages/webui/atlas/render-html.mjs, packages/webui/atlas/render-markdown.mjs, packages/webui/atlas/run-tours.mjs, packages/webui/atlas/tour-host.mjs, packages/webui/atlas/tours/, packages/webui/test/screenshots.mjs, packages/webui/test/productAtlas.test.mjs
Secondary files: package.json, packages/webui/demo/scripts/generate.mjs, packages/webui/demo/scripts/main-host.mjs, docs/code-index/behaviors/

## Purpose

Shows what the WebUI looks like along the paths users take, so product, design and review work can start from screens instead of prose. One command runs scripted tours and selected browser tests, collects their screenshots and writes a self-contained directory: a static HTML atlas for people and a Markdown index for agents. The output is generated, never committed; it is served from wherever an installation keeps generated material.

## Key contracts

- **Journeys are the shared vocabulary.** `journeys.yaml` lists the journeys (`J01`…) and their ordered steps; `J03.streaming` names one step. IDs are stable once published: titles may change, new journeys and steps take new IDs. The atlas, the behavior docs (each links the journeys that show it) and any reference library of comparable products use the same IDs. Each step names its sources: a tour, or a test file with glob patterns for the PNG names it writes.
- **One screenshot switch.** `FOXWARM_SCREENSHOT_DIR` turns on product screenshots in every browser test and tour, through `packages/webui/test/screenshots.mjs`. Unset, nothing is written and screenshot-only variants don't run. `screenshotDir(import.meta.url)` gives each file its own subdirectory. `shot(page, { journey, step, caption })` writes a PNG and a JSON record beside it: journey, step, caption, locale, viewport, device (phone at 600 px and below), mode (simple when `[data-simple-app]` is mounted), theme, source file relative to the repository and commit (`FOXWARM_SCREENSHOT_COMMIT`, else `git rev-parse HEAD`). A repeated name in one process gets a counter. The test runner's `FOXWARM_E2E_SCREENSHOT_DIR` stays the per-attempt diagnostics directory ([test runner](./test-runner.md)).
- **Tours only photograph.** `tours/<name>.mjs` export a default `async (t)` and optional scripted model `turns`. They make no assertions; `t.step(label, action)` reports a failed screen and moves on, and the run exits 1 if any step failed. They drive a fictional Tidepool installation: the [demo generator](./webui-demo.md#generator)'s showcase data and gallery Sessions, generated through the real runtime with the tours' turns added (`generateData({ extraTurns })`), so every screen is real WebUI over real Main state. The first-run tour starts a second Main without Models (`startMain({ models: false })`). Browser-local preferences (locale, theme, timeline view) are preset per browser context; installation settings a tour changes (simple mode) are restored before it returns. The runner stops the Tidepool Main, the browser and anything a tour registers with `t.closeOnExit()` on every way out, including SIGTERM: Main runs in a process group of its own, so killing the runner's group wouldn't reach it. A tour that shoots a step must be listed in that step's sources, because the generator runs only the tours the selected journeys list; `productAtlas.test.mjs` checks this for literal `shot()` calls.
- **Variants are chosen, not multiplied.** Tours shoot desktop at 1440 × 900 and phone at 390 × 844 (2× scale), in English and Chinese, simple and full mode, where the difference matters for that step.
- **Self-contained output.** `--out` receives `index.html`, `journeys/<J..-slug>.html`, `index.md`, `<J..-slug>.md`, `atlas.json`, `assets/` and `img/<J..-slug>/`. Pages use only relative links and no external assets, so a copy under any path of a static file server works. Raw screenshots and run logs stay in `--raw` (default `<out>.raw`); `--render-only` rebuilds the atlas from them and fails, leaving `--out` alone, when `--raw` is missing. Both directories are deleted before they are written, so the generator refuses overlapping directories, ones that contain the checkout, the working directory or the home directory, and non-empty ones that aren't an earlier atlas (`atlas.json`) or raw directory (`_logs/`). `_logs/run.json` records the commit a run captured; a re-render reports that commit, or `unknown` when the raw directory doesn't record it.
- **Agent index.** `index.md` lists journeys with coverage and failed runs; each journey file lists every step's screenshots as `image path — caption — locale, device, mode, theme, viewport — source @ commit`. Image paths are relative to the atlas root, where the Markdown files live. Test screenshots without a record are placed by the manifest's patterns, at the first step whose patterns match; their variant is inferred from the file name, or from the source's `mode` where the name doesn't say, and marked so. Their viewport is unknown, so the image size is listed instead.

## Generator

`npm run atlas -- --out <dir> [--journeys J03,J05] [--tours a,b|none] [--tests a,b|none] [--parallel 2] [--render-only]` (needs a Debug Main with the current WebUI, `DOTNET_ROOT` and Chromium, like the browser tests):

1. Selects the tours and tests that the chosen journeys name.
2. Runs the tours in one process against one Tidepool installation (`run-tours.mjs`), then each test with `node --test`, at most two at a time, all with `FOXWARM_SCREENSHOT_DIR` set to the raw directory. A failing test still contributes the screenshots it took.
3. Places each PNG by its record or by the manifest patterns, copies it into the output and renders HTML and Markdown. Steps without screenshots and unplaced files are listed.

`run-tours.mjs --serve` keeps a Tidepool installation running and `--attach <state>` runs tours against it, for writing tours without regenerating the data each time.

Run it before each release and whenever a review needs current screens. The output reflects the checkout's commit, the fictional data and the tours' timing; screenshots are not compared between runs.

`productAtlas.test.mjs` checks the switch (nothing written when off; record fields, per-file directory and counters when on), the manifest (unique IDs, existing behavior docs, tours and tests) and the generator's placement and output with a stand-in page. Tours have no tests of their own: a changed screen shows up as a failed step in the run's summary.

## Journeys

### J01 first-run

First run. Open a new installation, sign in, connect the first model and choose how to use Foxwarm. Steps: `sign-in`, `connect-model`, `provider-form`, `mode-choice`, `welcome`. Behaviors: [configuration-and-activation](../behaviors/configuration-and-activation.md), [models-and-requests](../behaviors/models-and-requests.md).

### J02 models

Models. Add model connections, pick the default model and switch the model of a conversation. Steps: `models-section`, `add-connection`, `default-model`, `model-picker`, `runtime-switch`, `platform-models`. Behaviors: [models-and-requests](../behaviors/models-and-requests.md), [configuration-and-activation](../behaviors/configuration-and-activation.md).

### J03 conversation

Conversation. Send a message, watch the reply stream, stop and continue, queue more input, attach files and answer questions. Steps: `compose`, `mentions`, `streaming`, `reply`, `turn-files`, `stop-continue`, `send-failed`, `queued-input`, `attachments`, `question`. Behaviors: [messages-and-turns](../behaviors/messages-and-turns.md), [execution-and-waiting](../behaviors/execution-and-waiting.md), [files-images-and-attachments](../behaviors/files-images-and-attachments.md), [workbench-and-chat](../behaviors/workbench-and-chat.md).

### J04 session-list

Session list and search. Find, create, pin and organize Sessions, browse child Sessions and search history. Steps: `list`, `new-session`, `row-menu`, `children`, `list-modes`, `filter`, `history-search`. Behaviors: [sessions-and-agents](../behaviors/sessions-and-agents.md), [conversation-and-history](../behaviors/conversation-and-history.md).

### J05 background-work

Background work and Tasks. Follow long-running commands, delegated child Sessions, Tasks and the live Overview. Steps: `running-command`, `delegation`, `tasks`, `task-answer`, `task-delivery`, `overview`, `activity`. Behaviors: [collaboration-and-tasks](../behaviors/collaboration-and-tasks.md), [execution-and-waiting](../behaviors/execution-and-waiting.md), [persistence-and-recovery](../behaviors/persistence-and-recovery.md).

### J06 channels

Channels. Connect a chat app, bind it to a Session and see messages from other apps. Steps: `channels-section`, `add-channel`, `channel-message`. Behaviors: [channels-and-replies](../behaviors/channels-and-replies.md).

### J07 memory

Memory. See what an Agent remembers, edit it, and review the memory changes it proposes. Steps: `memory-files`, `edit-memory`, `memory-warning`, `proposals`, `review-process`, `compaction-recall`. Behaviors: [conversation-and-history](../behaviors/conversation-and-history.md), [sessions-and-agents](../behaviors/sessions-and-agents.md).

### J08 agents

Agents, permissions and skills. Create an Agent, adjust what it may do, give it skills and move Agents between installations. Steps: `agents-section`, `create-agent`, `agent-template-form`, `agent-choices`, `agent-detail`, `skills`, `permissions`, `approval`, `transfers`. Behaviors: [sessions-and-agents](../behaviors/sessions-and-agents.md), [nodes-workspaces-and-permissions](../behaviors/nodes-workspaces-and-permissions.md).

### J09 usage-cost

Usage and cost. See what a turn cost, usage over time and remaining budget. Steps: `turn-usage`, `usage-section`, `platform-budget`. Behaviors: [models-and-requests](../behaviors/models-and-requests.md), [collaboration-and-tasks](../behaviors/collaboration-and-tasks.md).

### J10 settings

Management and settings. Find any setting from one Management Center, change appearance, notifications, secrets and configuration. Steps: `manage-home`, `manage-search`, `appearance`, `notifications`, `secrets`, `config`. Behaviors: [configuration-and-activation](../behaviors/configuration-and-activation.md), [workbench-and-chat](../behaviors/workbench-and-chat.md).

### J11 mobile

On a phone. The main paths on a 390 px phone screen. Steps: `session-list`, `chat`, `composer`, `manage-home`, `simple-mode`. Behaviors: [workbench-and-chat](../behaviors/workbench-and-chat.md).

### J12 simple-full

Simple and full mode. One conversation with progress cards and a question dock, and the switch to the full workbench. Steps: `simple-home`, `simple-sidebar`, `progress-cards`, `topics`, `simple-settings`, `switch-mode`. Behaviors: [workbench-and-chat](../behaviors/workbench-and-chat.md), [collaboration-and-tasks](../behaviors/collaboration-and-tasks.md).

### J13 nodes

Nodes. Add a computer as a Node, choose where a Session runs and preview ports it serves. Steps: `nodes-section`, `add-node`, `session-node`, `ports-preview`, `web-previews`. Behaviors: [nodes-workspaces-and-permissions](../behaviors/nodes-workspaces-and-permissions.md).

### J14 files-code

Files, Code and Terminal. Open files the Agent mentions, review changes, edit in Code and use a terminal. Steps: `file-link`, `document-notes`, `patch`, `session-files`, `code`, `terminal`. Behaviors: [files-images-and-attachments](../behaviors/files-images-and-attachments.md), [workbench-and-chat](../behaviors/workbench-and-chat.md), [nodes-workspaces-and-permissions](../behaviors/nodes-workspaces-and-permissions.md).

### J15 tool-activity

Tool activity and timeline views. Read what the Agent did at three levels of detail, from the conversation to every tool call. Steps: `conversation-view`, `grouped-view`, `detailed-view`, `tool-card`, `errors`. Behaviors: [execution-and-waiting](../behaviors/execution-and-waiting.md), [messages-and-turns](../behaviors/messages-and-turns.md), [conversation-and-history](../behaviors/conversation-and-history.md).

### J16 workbench

Workbench layout. Arrange Sessions and tools in tabs and split panes. Steps: `tabs`, `split`, `pane-menu`, `session-panel`. Behaviors: [workbench-and-chat](../behaviors/workbench-and-chat.md).

### J17 automation

Timers, webhooks and scripts. Schedule work, react to external events and run ToolScript programs. Steps: `timers`, `timer-examples`, `webhooks`, `toolscript`. Behaviors: [automation-and-scheduled-work](../behaviors/automation-and-scheduled-work.md).

### J18 accounts

Accounts and members. Sign in with an account, invite members and manage a hosted instance. Steps: `account-sign-in`, `account-pages`, `members`, `connected-services`. Behaviors: [configuration-and-activation](../behaviors/configuration-and-activation.md).
