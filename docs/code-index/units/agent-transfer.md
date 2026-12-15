# Unit: Portable Agent transfer

Files: `dotnet/Foxwarm/Transfer/Portable/StandaloneTransfer.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferReports.cs`, `dotnet/Foxwarm.Tests/Transfer/StandaloneTransferTests.cs`, `dotnet/Foxwarm/Transfer/Portable/PortableRecords.cs`, `dotnet/Foxwarm/Transfer/Portable/PortablePackage.cs`, `dotnet/Foxwarm/Transfer/Portable/PortableBounds.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferIdentity.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferSelection.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferHistory.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferInspection.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferArchive.cs`, `dotnet/Foxwarm.Tests/Transfer/PortablePackageTests.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferInspectionTests.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferInspectionTests.Portability.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferAdmissionTests.cs`, `dotnet/Foxwarm.Tests/Transfer/Fixtures/v1.fwagent`

Secondary files: `dotnet/Foxwarm/Program.cs`, `scripts/foxwarm.js`, `dotnet/Foxwarm/Sessions/AgentCatalog.Rules.cs`, `dotnet/Foxwarm/Sessions/AgentFilePaths.cs`, `dotnet/Foxwarm/Sessions/Storage/SqliteArchiveMessageStore.cs`, `dotnet/Foxwarm/Timers/MainTimers.Scheduler.cs`

## D-portable-agent-transfer

**User decisions (2026-12-16).** An administrator moves one Agent with its durable work. Cloud export precedes Cloud import. File mode shares the portable writer; the offline exit path converts a package to a **new** standalone file installation. No file-mode merge or new recovery reader floor. The trusted [single-Agent command](./agent-export.md#d-agent-export), [installation import](./hosted-import.md#d-hosted-import) and [offline tenant export](./hosted-export.md#d-hosted-export) keep their own contracts. Operator-profile physical folders, in-place file WebUI apply and runnable artifacts are deferred.

- **Migrate** leaves the source freeze persisted, including after failure, until explicit unfreeze. **Backup** releases it after sealing and verification or failure. The snapshot gates the selected Agent; uploads and downloads need no installation downtime. Expiring a job cannot release a migration freeze.
- **Import as** chooses an unused named Agent. A free named source can keep its identity; `main` must be renamed. No implicit suffixes, merges or overwrites.
- No secret store, keys or credential documents. Report omitted secret names. **History is not scrubbed**: tell administrators before export that conversations can contain credentials. Require review of memory, skills and policy before activation.
- Use an uncompressed `.fwagent` stream with authenticated Range downloads and resumable 1 MiB uploads. Beta limits: 512 MiB per package and cumulative imported bytes per tenant, one occupied job per tenant, one heavy worker per replica, 2 GiB deployment staging, 24 hours for upload/preview or ready download, seven days of minimal result metadata.

## Portable inventory

The portable core is independent of storage and tenancy. A source adapter selects a settled, consistent view. The reader recomputes counts, bytes, mappings, dependencies and conflicts; source notices are advisory. Inspection has no product-store writes. Only a verified immutable stream and a freshly checked plan can feed publication.

- One Agent's display name, description, inheritability, own durable directories and regular files (including empty directories). No root `tmp` or `.temp`, spill, links, special files, executable modes, installation files or host metadata. Drop and report inheritance, creator and default Node. Refuse restricted creator ancestry, legacy isolation or scripted policy. Retain validated declarative local rules only under unchanged identity. Never import global rules or promote `main` memory to installation scope.
- Every catalog member, including archived and child Sessions, has exactly one readable native v1 authority. Keep presentation, active messages, context blocks, local Archive rows, fork caps, historical provenance and committed identity evidence. Refuse ACP, busy/stopping, queued or unfinished tool work. Reconstruct an idle envelope, excluding prompt snapshots/profile/cache, live spend, questions, waits, Node/cwd, routing, handoff, retries and continuations. Rebuild and persist destination memory once through normal startup before the next request ([prefix stability](../overview.md#d-request-prefix-stability)). Keep historical literals and usage. Strip actionable delivery and artifact handles, retaining labels. No artifact code or resource installation.
- Every referenced image or audio original exactly once, with a verified content ID, size, type and applicable dimensions or duration. No unreferenced payloads, inline substitute bytes, missing-object fallback or network lookups. Use the destination image decoder boundary and ordinary quotas. Probe originals as the image store does: the provider's pixel limit applies when preparing model input. Larger stored images, including TIFF, remain transferable.
- Tasks created by or assigned to selected Sessions, including notes in source order. Resolve aliases; omit mixed actors, owners, attachments or note authors and detach excluded parents with a report. Keep public IDs, user provenance, content and status; allocate note IDs locally. No notification/recovery state. Only self-contained message timers travel; always restore paused. No scripts, internal clocks, pending occurrences, run history or cross-Agent targets.
- Exclude installation configuration and access, inbound bindings, devices, workspaces, platform grants, temporary attachments, approvals, running jobs, reviews, ledgers, journals, diagnostics and derived indexes. Report dependencies such as model keys, Nodes and channel types. Resolve models locally and show the fallback; unset Node can select `master` in file mode. Rebuild derived projections under destination policy, including Vector opt-out.

## Identity and admission

Check catalog and raw authority bindings **before** `SessionAuthorityReader.Normalize` can overlay them. Resolve local aliases through committed reservations and reject ambiguous, cyclic or pending evidence. Preserve the exact ID with unchanged identity. On explicit rename apply `SessionIdentity.Build(destination, leaf)` to every local ID, including old reservations. Unprefixed `x` and legacy `main/x` collide on rebase. Session leaves, including aliases and reservations, must be unique under ordinal case-insensitive comparison so they can become filenames. A case-only rename can therefore conflict even within one Session; the error names both IDs.

`move_session` and Agent creation by Session conversion leave historical names in the old namespace. Transfer drops foreign catalog and authority aliases and reservation edges that cross the Agent boundary in either direction. Report each dropped name with its target Session. Never reserve another Agent's old name, or register source spellings as additional aliases. Select the committed ledger before projecting catalog aliases, so even a Session that moved away and back can omit a local alias whose proof crosses the boundary. Ignore terminal self-rows on export. Archive ownership follows the physical Session key after a move; both stores retain the prior Agent column on older rows.

Rewrite only typed references: catalog, authority, Archive owners and edges, reservation endpoints, Task actors and links, note authors and timer owners/targets. Prose and historical attribution keep their source spelling. Detach an external presentation parent; refuse a missing fork ancestor. Validate cumulative fork caps, DAGs and next sequence/block IDs.

The destination supplies conflicts covering Agent roots, preparations and metadata; canonical, alias, ledger, authority and Archive keys including deleted identities; public Task and timer IDs; and unresolved local references that would silently bind to the addition. Check both directions again at publication. No source generations, sequence allocators, account identity, key, installation document or freeze enter the destination. Recompute the content reader floor from carried metadata and retain the higher existing installation floor.

## `.fwagent` 1.0 wire contract

All integers in framing are unsigned little-endian. `FWAGENT\n`, u16 major and u16 minor precede frames. Each frame has a u8 tag, u32 JSON byte length and u32 payload byte length, followed by one strict UTF-8 object and the declared raw bytes. Only regular files and media have payloads. `PortableTag` and the DTOs in `PortableRecords.cs` own tags and camel-case fields. All required constructor fields, including nullable ones, are present; carriage of a paused timer is implicit in its record kind. No runnable timer state is representable. Write header, Agent, catalog, reservations, branches, Archive messages and blocks, authority envelopes each followed by their own active history, Tasks and notes, timers, Agent tree, media, notices, then trailer. Use stable source order within stores, increasing physical keys within each Archive owner, parents before child files and original order within each history. The trailer binds per-kind counts and lengths and lowercase SHA-256 over the entire prefix before the trailer frame. Require exact EOF. Digests detect corruption; they confer no trust.

Only version 1.0 and its declared native authority schema are understood. Unknown versions, required features, tags and semantic DTO fields fail closed. Read future supported older versions through explicit adapters. Application version, source installation level, portable requirements and hosted schema gates are independent. Historical message payloads retain their existing open data fields under explicit security projection. No archive extraction, decompression, SQL, YAML, path loaders or type activation.

- 512 MiB wire/decoded, 256 MiB structured JSON, 200,000 frames, 2,000 Sessions, 20,000 file/directory entries, 4,096 media objects. Limit graph work to the record budget and parent/branch depth to 128.
- Header and trailer each 64 KiB; each other JSON frame 2 MiB. Depth 48, 100,000 tokens per frame, unique property names, finite numbers and safe integers. Active authority per Session: 16 MiB and 250,000 tokens. Process one Session at a time with bounded report previews.
- File 64 MiB or lower destination bound, image 32 MiB, audio 37 MiB. Relative NFC paths: 32 components, 255 UTF-8 bytes each, 4,096 total, Agent plus path at most 2,560. Reject traversal, drive/UNC, control characters, Windows devices, alternate streams, trailing dot/space, case and normalization collisions, duplicate and file-as-parent entries. Check Session leaves and resulting authority filenames too. New Agent names at most 128 characters.

Timers use increasing ordinal public IDs. History and note indexes start at zero for each owner. A `droppedIdentity` notice has `name` and `targetSessionId`; other notices omit the target. The wire and the reconstructed compact authority both have to fit the per-Session limits. Strip source-account replay metadata from messages and parts, including the nested `compaction.planner.messages` history. Historical SVG originals have the image store's download-only treatment; they carry no dimensions and are never parsed or rendered by inspection.

## Entry points and evidence

The [export service](./agent-transfer-export.md) owns snapshots, storage and cleanup. `PortablePackage.WriteAsync` frames selected records; `VerifyExportAsync` checks source identities and `InspectAsync` applies a destination probe. `PortablePackageTests` checks both directions against `v1.fwagent`.

## Offline conversion

`foxwarm agent convert --input FILE.fwagent --out NEW_DIRECTORY [--import-as NAME]` requires an existing parent and a name for `main`. Both builds validate and stage a new key, minimal config, native stores, authorities and Agent tree, verify and publish by exclusive rename. The sibling `.report.json` lists every omission and remap. Review it, memory, skills and rules, then configure models. Exit: 0 converted, 1 failure, 2 usage.

## Administrator HTTP contract

All paths are relative to the tenant WebUI mount. Require a current [browser administrator](./hosted-accounts.md#d-browser-roles) on the serving owner for every request, including `HEAD` and reports. Use the ordinary same-origin login and cookie Origin checks. No public signature, S3 redirect or model tool. Responses are private, `no-store`. Strings from packages and reports are plain text. JSON uses camel case, integer byte counts, Unix milliseconds and lowercase hexadecimal SHA-256. Opaque IDs and revisions are strings. Optional fields can be absent or null. JSON requests are objects, at most 64 KiB. No body is needed on an action with no arguments.

**Discovery.** `GET ./api/setup/status` → `capabilities.agentTransfers: {export:boolean, import:boolean, admissions:boolean}`. Hide the section when absent (including operator profile). File mode offers export only. Cloud advertises import only when the import lifecycle is available. `admissions:false` stops new jobs and retries; existing jobs, cleanup and unfreeze remain accessible. Source choices and the authoritative frozen list come from `GET ./api/agents` → `agents:[{id,displayName?,frozenForTransfer:boolean,…}]`; refresh after actions and state changes. A freeze can outlive every job. The UI must warn about credentials in conversation history before either export mode.

Below, `T` stands for `./api/agent-transfers`, `J` for `T/{id}`. Create and confirm each take a fresh client `requestId` (UUID string); reuse it only to recover the same logical request. During receipt retention the same key and inputs return the current job, and conflicting reuse is rejected. `Job` responses are the object itself.

| Request | Success and effect |
|---|---|
| `GET T?offset=0&limit=20` | 200 `{jobs:Job[],nextOffset:number|null,occupiedJobId:string|null}`. Newest first, maximum 100 per page. List rows omit `report`, `partSha256` and `missingParts`. The occupied ID includes pending cleanup. |
| `GET J` | 200 `Job`. Poll at 1–2 seconds while active, back off on transient failures. Disconnecting does not cancel work. |
| `POST T` | 202 `Job`. Export: `{requestId,operation:"export",agent,mode:"migrate"|"backup"}`. Import: `{requestId,operation:"import",bytes,partSha256:string[]}`. Reserve capacity before freeze or upload. |
| `GET J/report?offset=0&limit=100` | 200 `{items:Detail[],nextOffset:number|null,total:number}` in report order, maximum 100 per page. Available while the detailed report is retained. |
| `HEAD J/content`, `GET J/content` | Ready export only; see download contract below. |
| `DELETE J` | 202 `Job`. Idempotent cancel before confirmation or purge. Ready, failed, expired and already cancelled jobs all return 202. Stops access immediately; asynchronous cleanup may continue. Never deletes an Agent or undoes a publication. |
| `POST J/retry` | 202 `Job` for a retryable failure. Body `{attempt:number}` names the failed attempt. A repeated request for the preceding attempt returns the current job. An expired export or one that failed on `busy` becomes retryable when cleanup finishes. Export starts a fresh snapshot of the same Agent in the original mode, incrementing `attempt`; import revalidates retained sealed bytes and requires new confirmation. |
| `POST ./api/agents/{name}/unfreeze` | 200 `{agent:string,frozenForTransfer:false}`. Idempotent for an existing Agent; independent of job retention. During its snapshot, wait for completion or cancel it first. |
| `PUT J/parts/{index}` | 204, including an identical retry. Import only; see upload contract below. |
| `POST J/plan` | 202 `Job`. `{importAs?:string}` seals a complete upload or replans a preview, invalidating the previous revision. Omitting the name requests the original if eligible; an invalid or occupied choice yields a blocked preview. |
| `POST J/commit` | 202 `Job`. `{requestId,planRevision,reviewed:true}` confirms only a conflict-free current preview after reviewing memory, skills and rules. Response precedes a short tenant-only restart. Resume polling the same ID after reconnect. |

### Job and report

```ts
type Job = {
  id: string; operation: 'export' | 'import'; attempt: number // starts at 1
  agent?: string; mode?: 'migrate' | 'backup'; importAs?: string
  state: 'queued' | 'exporting' | 'ready' | 'receiving' | 'validating' | 'preview'
       | 'confirmed' | 'applying' | 'complete' | 'failed' | 'cancelled' | 'expired' | 'unknown'
  createdAt: number; updatedAt: number; expiresAt?: number
  progress: { phase: string; bytes: number; totalBytes?: number; records: number }
  retryable: boolean; cancellable: boolean; cleanupPending: boolean
  error?: { code: string; error: string; sessionIds?: string[] }
  bytes?: number; sha256?: string; partSha256?: string[]; missingParts?: number[]
  planRevision?: string; report?: Report
}
type Report = {
  inventory: {kind:string; count:number; jsonBytes:number; payloadBytes:number}[]
  excludedStores: string[]; totals: Record<string, number>; details: Detail[]; detailCount: number
  conflicts: {code:string; name?:string; error:string}[]; conflictCount: number
  sourceAgent: string; importAs?: string; requiresName: boolean; renamed: boolean
  review?: { memory: string[]; skills: string[]; memoryCount: number; skillCount: number; localRules: number }
}
type Detail = {kind:string; name:string; targetSessionId?:string}
```

`agent` is the source name once known, `importAs` the selected destination. `progress.phase` is the state or one of `preflight`, `settling`, `writing`, `checking`, `verifying`, `uploading`, `planning`, `publishing`, `cleanup`. Progress counts processed records and bytes for the current attempt, may reset on a phase change, and is indeterminate without `totalBytes`. `bytes` is the declared import or sealed export length; `sha256` covers all sealed bytes. Render actions from state and flags; unfreeze uses the Agent registry. Keep at most seven days of compact terminal results; expiry and cancellation invalidate content and detailed reports. `cleanupPending` can temporarily prevent a new job after failure or discard.

An import preview includes `review`: `memory` lists Agent-relative top-level `memory/*.md` paths, `skills` lists directory names immediately under `skills/`, each limited to 100 names. `memoryCount` and `skillCount` are the full counts, `localRules` the number of carried local rules. Other reports may omit it.

An occupied or retained Agent name gets one `agent_conflict`. Check derived Session IDs and references again under the next free name. A `complete` import retains a compact `report` for seven days: inventory, totals, and up to 100 omitted secret names for the administrator to re-enter. `details` contains only those `secret` rows; `detailCount` is the retained length and `totals.secret` the full count. There is no further paging, review, secret value or other detail list in a terminal receipt. Cancellation and expiry discard the report.

Inventory kinds are the camel-case record names `header`, `agent`, `member` (Sessions), `reservation`, `branch`, `message` (Archive), `block`, `authority`, `history` (active), `task`, `note`, `timer`, `directory`, `file`, `media`, `notice`. `excludedStores` names omitted families. `totals` counts details by kind; `details` and `conflicts` preview up to 100 each. Page the full detail list when `detailCount` is larger. `secret` names each omitted secret without any value. `droppedIdentity` names an omitted Session ID and `targetSessionId` its successor; `remap` uses the same fields for an ID change. Other kinds include `inherit`, `createdBy`, `node`, `defaultNode`, `model`, `modelFallback`, `channel`, `globalRules`, `excludedFile`, `mixedTask`, `detachedParent`, `detachedTaskParent`, `excludedTimer`, `closedWait`, `closedQuestions`, `artifact`, `fileDelivery`. Show unfamiliar kinds as text. A conflict-free import preview has `conflictCount:0`, `requiresName:false` and a `planRevision`. Conflict codes include `name_required`, `invalid_agent`, `agent_conflict`, `session_conflict`, `task_conflict`, `timer_conflict`, `reference_conflict`, `policy_conflict`, `quota_exceeded`. Never infer that the target is free from the local Agent list.

### Operations and transport

- Export: `queued → exporting → ready`. Preflight, persist the per-Agent freeze, wait up to 30 seconds for accepted work to settle, write and recheck the selection, seal and verify. Busy work is reported, never killed. **Migrate** reuses or creates a freeze and leaves it until explicit unfreeze, including on failure, discard or expiry. **Backup** requires an unfrozen Agent and releases its freeze after verification or ordinary failure/cancellation. An interrupted owner leaves a visible freeze for explicit recovery. Ready content expires 24 hours after publication. `failed`, `cancelled` and `expired` are terminal for the attempt.
- Download with an ordinary authenticated link to `J/content`, never an in-memory browser blob. `HEAD` returns 200 with the full headers and no body. `GET` returns 200 or 206 for one satisfiable `Range: bytes=start-end`, `bytes=start-` or `bytes=-suffix`. A range can cross parts. Ignore malformed or multiple ranges and mismatched `If-Range` (send full 200). A valid unsatisfiable range returns 416 with `Content-Range: bytes */length`; 206 has `Content-Range: bytes start-end/length`. Send exact `Content-Length`, `Accept-Ranges: bytes`, strong `ETag: "<sha256>"`, `Content-Disposition: attachment` with a safe `.fwagent` filename, `application/octet-stream`, `nosniff`, `private, no-store, no-transform`, no content encoding. Recheck login and job on every request; abort ongoing streams on revocation, generation loss, discard or expiry.
- Import: `receiving → validating → preview → confirmed → applying → complete`. Slice a nonempty file into consecutive 1,048,576-byte parts except the possibly shorter last part. Hash each slice, send the ordered list on creation and compare it and `bytes` before resuming a reselected file. `GET J` returns the list and zero-based `missingParts` while receiving. PUT raw `application/octet-stream` with exact length, no content encoding or multipart; the zero-based index fixes the offset. One request per direction at a time. Acknowledge only a durable matching part. Upload and preview share 24 hours from creation. Confirmed work cannot be abandoned until definite failure. `unknown` is an uncertain outcome; wait for recovery, never submit another import.

### Failures

Transfer errors use `{code,error,sessionIds?}` with a stable code, a safe display string and optional busy Session IDs. Authentication, Origin, gateway and listener errors can have other bodies; handle status first. 400 `invalid_request`, `invalid_agent`, `invalid_part`; 401 sign in again; 403 administrator or Origin denied; 404 `not_found` or unsupported route; 409 `job_occupied`, `request_conflict`, `invalid_state`, `agent_frozen`, `busy`, `part_conflict`, `missing_parts`, `stale_plan`, `plan_blocked`; 410 `expired`; 413 `too_large`; 415 `unsupported_encoding`; 422 `invalid_package`, `unsupported_version`, `unsupported_agent`, `digest_mismatch`; 429 `capacity` or ordinary rate limiting (respect `Retry-After`); 503 `admissions_closed`, `unavailable`. Retry network errors and 502/503 with backoff. Asynchronous failures use the same codes or `source_changed`, `interrupted`, `timeout`, `verification_failed`, `quota_exceeded`, `publication_failed`, `internal_error`; rely on `retryable` and never retry a confirmation with a new key after a lost reply.

### Publication boundary

See [Cloud import](./agent-transfer-import.md) for receiving, staging, the generation hand-off, usage accounting and recovery.

Publication must consume only the transformed records from a successful full validation pass over the sealed bytes. That pass includes identity resolution, the entire Archive graph and fork caps, media closure and trailer verification. A preview plan or a separate decode without those checks cannot authorize rows for publication. If publication re-streams the package, it must repeat full validation before making any of those records visible. Bind the revision to bytes, choices, importer and target settings. Recheck under the tenant fence. A confirmed addition drains only that tenant and publishes create-only state in a single pre-start transaction with a durable receipt before normal activation. Cleanup owns job data only.

## Open Questions

Unconfirmed: capacity measurements and worker deadlines for deployment qualification; future portable artifact families and operator-profile adapters.
