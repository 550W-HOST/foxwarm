# Unit: WebUI Agent import

Files: packages/webui/src/agentTransferImport.ts, packages/webui/src/agentTransferUpload.ts, packages/webui/src/components/AgentTransferImportSection.tsx, packages/webui/src/components/AgentTransferImportJob.tsx, packages/webui/src/components/AgentTransferPreview.tsx, packages/webui/src/i18n/en/agentTransferImport.ts, packages/webui/src/i18n/zh-CN/agentTransferImport.ts, packages/webui/test/agentTransferImportFixture.mjs, packages/webui/test/setupAgentTransferImport.e2e.mjs, packages/webui/test/hostedAgentTransfers.e2e.mjs, packages/webui/test/agentTransferSource.mjs

Secondary files: packages/webui/src/agentTransfers.ts, packages/webui/src/components/AgentTransfersPanel.tsx, packages/webui/src/components/AgentTransferJob.tsx, packages/webui/src/components/AgentTransferReport.tsx

## Purpose

The import half of **Setup › Agent transfers**, where the server offers it (hosted mode): choosing a `.fwagent` file, its resumable upload, the preview with Import as, the display name and the review, and the import's progress and receipt. It consumes the [administrator HTTP contract](./agent-transfer.md#administrator-http-contract) and the [hosted import contract](./agent-transfer-import.md); it adds no route or job semantics. Export, the panel, the frozen state and the shared card pieces belong to [WebUI Agent transfers](./webui-agent-transfers.md).

## Structure

Import is a layer over the export-only transfer UI, so that merging that UI keeps its files whole and this layer applies on top.

- Own modules: `agentTransferImport.ts` (`importApi` with create, plan, commit and part PUT, `PART_SIZE`, the import error codes, `omittedSecrets`), `agentTransferUpload.ts`, `AgentTransferImportSection.tsx` (Choose file and the checking note; `useImportHashing`, `usePreviewExpiry`), `AgentTransferImportJob.tsx` (the import card) and `AgentTransferPreview.tsx` (Import as, the display name, the review, Import and the plan's conflicts), with copy in the `agentTransferImport` area.
- Insert-only hooks in the shared files:
  - `agentTransfers.ts`: the import states and `operation: 'import'` in the unions, the optional import fields of the job and report, the import states in `WORKING`, and `call`, `json`, `jobPath` and `TRANSFERS` exported for `importApi`.
  - `AgentTransfersPanel.tsx`: the import section after Export when `capability.import`, the import card for `operation: 'import'`, the panel subtitle that mentions import, checking a new file counted as holding the slot, the upload cleared when its card is dismissed, a `missingParts` change counted as a job change, the preview's expiry reread, and history rows labelled Import and named by the destination.
  - `AgentTransferJob.tsx`: the import states, phases and tones in the label maps, `ProgressBar` and `ServerProgress` exported, and `busyAdvice` on `SessionIdList`.
  - `AgentTransferReport.tsx`: the `remap` and `modelFallback` labels, `job.planRevision` in the key that resets the expanded lists, and an optional `extension` (lists that start collapsed, a contents note, the secrets hint).

## Discovery and placement

The Import section shows only when the server's `capabilities.agentTransfers.import` is true; the panel subtitle then mentions import. A file-mode installation, whose capability offers export only, shows no import section: a file becomes a new installation offline ([offline conversion](./agent-transfer.md#offline-conversion)). `admissions:false` disables Choose file and Retry. While another transfer holds the slot, Choose file is disabled with the same hint as Export (a `ready` export file: download and discard it or wait for its expiry).

## Behavior

- **Upload** (`agentTransferUpload.ts`, module state so it survives tab switches and Setup closing). A worker created from an inline Blob hashes consecutive 1,048,576-byte slices with `crypto.subtle`; create sends `bytes` and the ordered `partSha256`; parts go one PUT at a time with the slice as body. Network errors, 502, 503 (except `admissions_closed`), 504 and 429 retry with `Retry-After` or 1, 2, 4… seconds (at most 30); the card shows the countdown. After the last part the page rereads `missingParts`, sends any still missing, then `POST plan {}` seals. A reload loses the `File`: the card offers Choose file; a file is accepted only if its size and every slice digest match the job's list, and then only `missingParts` are sent. A mismatch sends nothing. The chosen file's name is kept in `localStorage` (`foxwarm_agent_transfer_upload_v1`) to name the interrupted upload. Checking a new file holds the slot on this page before the server has a job for it.
- **Preview.** The shared report (contents, not included, things to check) with the plan's conflicts above Import as (codes as copy, with the name), a contents note that timers arrive paused, and the import's secrets hint. Renamed Sessions start collapsed behind Show all N when every loaded rename follows Import as (`<source>/x → <name>/x`), since the line beside Import as already says so; exceptions such as dropped identities are their own lists. Opening a list pages through `GET J/report` by `nextOffset`, as for an export. **Import as** is checked by `POST plan {importAs}`, never against the local Agent list; `main` says it needs a new name. The `review` block lists memory files, skills and the number of the Agent's own rules; Import needs the reviewed checkbox, an unchanged checked name, no conflicts and a `planRevision`. Commit sends `reviewed:true` and the display name with a `requestId` stored per job, plan revision and display name (`foxwarm_agent_transfer_commit_v1`), so a lost reply is never repeated under a new key. The card rereads a preview when its `expiresAt` passes.
- **Display name** (decision, 2026-12-16). Under Import as, an editable field sets the imported Agent's display name; it is sent with the commit, so changing it needs no new plan. It starts as the package's `sourceDisplayName`. When an Agent here already uses that name (trimmed, case-insensitive, from the local Agent list), it starts as `<name> (<new ID>)` and follows Import as until edited, and a note says another Agent uses the name; the note also shows when the typed name is in use. Duplicates are allowed. An empty field imports without a display name, so lists show the ID. The server keeps the package's name when `displayName` is absent, clears it when blank and refuses a multi-line one (`invalid_display_name`).
- **Confirmation refused.** A 429 `capacity` or a 409 `busy` leaves the job in `preview`: the preview shows the message inline (for `busy`, that the import didn't start, with the destination's busy Sessions and the import's own advice to wait for or stop them) and keeps Import as, the display name and the review, so Import can be sent again under the same key without another validation.
- **Returned preview.** A confirmed import whose work here doesn't settle (`confirmed` in phase `settling`, up to 30 s) or whose destination changed comes back as `preview` carrying `error` (`busy` with `sessionIds`, or `stale_plan`) and the current report. The card says the import didn't start and lists the busy Sessions with the import's advice; the new `planRevision` resets the review and gives the confirmation a new key. Without a `planRevision` (new conflicts) Import stays unavailable.
- **After confirmation** the job stays `confirmed` while it prepares files (`progress.phase: "preparing"`, Preparing files) and Foxwarm keeps serving. Only `applying` says Foxwarm restarts briefly; the card polls with backoff through the outage (Reconnecting…) and shows the outcome. `complete` keeps a compact receipt: the card names the new Agent and the secrets to add again from the receipt's secret details, adding "and N more" when `totals.secret` is larger; it shows no report body.
- **Card actions.** Continue upload or Choose file while `receiving` and this page isn't sending; Retry when `retryable`; Cancel import when `cancellable` (in the preview, beside Import). Cancel asks first, then rereads the job and cancels only if it still has this card's attempt and plan revision and is still cancellable, stopping this page's upload of it; otherwise the card shows the job as it is now. Failed and expired imports offer Dismiss, which only removes the card from this page: the server has already released what they held. Session IDs on any other refusal show under the shared neutral heading.
- **Naming.** Import cards name the package's Agent by its ID, and history rows the destination (`importAs`, else the package's Agent): a local Agent with the same ID says nothing about the package.
- **Polling.** The panel polls an import's card while it is receiving, validating, confirmed or applying.

## Copy

Import copy is in the `agentTransferImport` area; shared labels (start time, attempt, Retry, Dismiss, cleanup, the neutral Sessions heading, the occupied hints) come from `agentTransfers`. Import error codes map in `agentTransferImport.ts`; `too_large` and `invalid_package` keep their import meaning there while the shared map keeps the export one. Other codes read as for an export. `unsupported_version` and `invalid_package` show the server's text as a second line.

## Verification

`setupAgentTransferImport.e2e.mjs` mounts Setup against `agentTransferFixture.mjs` with `agentTransferImportFixture.mjs`, which adds the import endpoints in memory:

- no import section or import subtitle without the capability, both with it, and a ready export file's hint on Choose file;
- an import whose parts get 503 and 429 with `Retry-After`; the blocked `main` preview with an unfamiliar kind and store; a collision; a free name with the suggested display name, the timers note, review and all 130 details read across two report pages; a confirmation refused for capacity and then as busy (with the import's advice), each sent again; one returned to the preview as busy and reviewed again under a new key; and confirmation through three 503s while applying to `complete`;
- an upload interrupted by a reload that resumes with only the missing parts after a different file is refused;
- seeded jobs that are validating, failed (Dismiss, no Retry), failed with Sessions under the neutral heading, preparing (no restart note) and applying (the restart note);
- stale cards: Dismiss sends no request; an old Cancel over a preview planned again elsewhere, and over one confirmed meanwhile, sends no `DELETE` and shows the job as it is; the same plan still cancellable is cancelled.

The main flow runs in English on a desktop and in Chinese on a phone; `AGENT_TRANSFERS_SCREENSHOT_DIR` runs every combination and collects screenshots.

`hostedAgentTransfers.e2e.mjs` runs a hosted tenant on PostgreSQL and S3 through the real App; it needs the hosted fixtures:

- Migrate export with the download checked against the job's digest;
- importing that package into the same populated tenant: its own name gives one `agent_conflict`, then a free name is checked, reviewed and confirmed. A table lock holds the file preparation while a held model turn starts in `evals/runner`, so the confirmed import comes back as a busy preview naming that Session with the import's advice; after the turn ends, it is reviewed and confirmed again under a new key, and its Session arrives with history. The suggested display name `Evaluations (evals-copy)` is stored and shown in the session group;
- `main` from another file-mode installation (`agentTransferSource.mjs`, with an Agent-owned secret, a timer and a 3.5 MB file), given the display name `Field notes`: the upload is cut after two parts and the page reloads, and choosing the file again sends only the missing parts. The preview requires a name, lists the secret and says timers arrive paused. After the import, the timer is paused in System › Timers, the completed card lists the secret to add again, and a new message in the imported Session gets a reply.

Each import also records the time from Import to `complete` and the tenant's availability during the hand-off.

## Open Questions

None.
