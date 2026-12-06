# Thread: canonical LLM request journal

## Overview

This thread owns durable reconstruction of Foxwarm's provider-neutral LLM inputs for training and audit use. It spans normal turns, compact planning, BTW side requests, ToolScript one-shot requests, the model CLI, setup tests, and direct `requestLlmOnce` callers.

The journal records canonical inputs and observed attempt metadata. It does not claim exact HTTP wire replay.

## Durable model

The journal uses `state/llm-request-journal.sqlite` as its sole runtime authority. Its dedicated SQLite/WAL database remains isolated from the conversation archive so a short-lived model CLI cannot lock ordinary session archive writes.

- Prompt strings, complete tool-definition arrays, and individual canonical messages are content-addressed objects.
- A request manifest references those objects and identifies its purpose, optional session, iteration, requested model key, and a hash of the prompt-cache key.
- The first request is a message-list checkpoint. Later same-session requests use common-prefix deltas, with a checkpoint at least every eight links.
- Reconstruction follows only the bounded manifest chain and verifies every referenced object exists.
- Each physical provider attempt has an append-only start record with the selected concrete model, protocol, virtual key when applicable, and a hash of the semantic provider payload. The request prompt is the first attempt's effective prompt; a later attempt may reference a different content-addressed prompt object, while an absent reference inherits the request prompt.
- Attempt results contain normalized success output or bounded failure/abort metadata. Auth headers and provider-hydrated request bodies are never stored.
- Successful normal assistant messages carry `llmRequestId` and `llmAttempt` metadata linking them to the journal. If a normal Responses stream fails after a commentary prefix was committed, or the exact-owner retry safe point changes committed context through queued input or ready compaction, the next bounded physical attempt starts a new logical request ID and manifest built from current committed history; the prior attempt records its failure. Queue ownership and unchanged-context identity are canonical in [D-pipeline-retry-input-safe-point](./message-processing-pipeline.md#d-pipeline-retry-input-safe-point). [Canonical streaming contract](./streaming-pipeline.md#d-streaming-early-commentary-commit). An opted-in encrypted-reasoning checkpoint after upstream stream failure uses the same new-request/journal boundary only if the original attempt budget permits retry; see [D-streaming-keep-reasoning-on-error](./streaming-pipeline.md#d-streaming-keep-reasoning-on-error). Ephemeral compact, BTW, ToolScript, CLI, and setup outputs remain reconstructable through attempt results even though they do not all become ordinary session assistant rows.

## Request flow

1. `requestLlmOnce` repairs canonical tool-call adjacency and strips unsupported legacy provider-image helper keys and display-only `FunctionResponse.__meta` Code targets from its structured-cloned input before journaling or provider hydration. A failed Responses stream after committed commentary may rebuild canonical input from current durable history for a new logical request; that rebuilt input undergoes the same display-only scrub before the second journal manifest and wire send. Caller/durable history retains the metadata for Code.
2. It content-addresses the system prompt, exact tool schema, and canonical internal messages. Normal chat history includes only the narrow historical concrete `modelId` provenance needed to reconstruct attempt-specific reasoning compatibility decisions; unrelated `__meta` remains excluded.
3. It durably appends the request manifest before any provider send.
4. Each concrete retry/failover attempt appends its start record before `axios.post`.
5. Clone-only image hydration and other provider-boundary preparation remain outside the canonical manifest. Immediately before provider serialization, the selected concrete attempt filters historical model-specific reasoning on its clone; extra fields, sanitation, headers, and optional compression remain ordinary provider-boundary behavior. Different failover attempts may therefore have different semantic payload hashes from the same canonical manifest; the filtering contract is [D-model-routing-history-reasoning-compatibility](./model-routing.md#d-model-routing-history-reasoning-compatibility).
6. A normalized attempt result is appended after success/failure/abort.
7. A successful result carries its request identity back through `chat` to assistant history metadata.

Cancellation before retry-owner preparation finishes does not start another attempt. Once a concrete request plan is prepared, cancellation uses the existing attempt-start/abort-result path even if no provider send occurs. The dispatch guard prevents that send; an attempt-start record alone is not evidence of dispatch. Active-attempt notifications are skipped for an already-cancelled plan, and cancellation during their awaited callback reaches the same abort journal path. Callback failures remain local preparation failures outside provider retry classification.

## Compatibility and recovery

### Server-started responses

A confirmed WebSocket steering successor has its own request, attempt, result and usage row. Its start records `origin: server-steer`, `parentRequestId` and `parentAttempt`. The manifest describes the inherited context plus the settled parent output and the input sent to the successor. Its digest describes that effective semantic input, not a client-issued create frame. It can be recorded only after observing the successor. Explicit dispatches retain the before-send manifest/start boundary. A control without a successor does not create a journal request; its input remains owned by the Session queue. Existing start records have no origin or parent fields; export, import and reconstruction preserve this distinction.

Existing session message/block archives remain readable and unchanged. They do not receive fabricated historical request manifests. `reconstructLlmRequest` reports an unknown/legacy request as `legacy-partial` with named missing facts rather than guessing from current history or prompt snapshots.

`foxwarm archive export-jsonl --output <directory>` provides an explicit SQLite-backed compatibility export for training and inspection.

The one-time SQLite-only startup migration streams and strictly verifies any legacy active JSONL before moving it under the migration backup tree. Shared stateful UTF-8 LF/CRLF framing preserves literal U+2028/U+2029 inside JSON strings, and an incremental import offset advances only after its selected source range succeeds. Normal runtime never reads or appends that JSONL. SQLite uses WAL, `synchronous=FULL`, immediate writer transactions, and a bounded busy timeout for concurrent server and short-lived CLI writers. A request manifest and every attempt start commit before the corresponding provider send.

Full request/attempt row structure, request and attempt-prompt object type/hash integrity, bounded delta ancestry, and reconstructed message count are checked during import and reconstruction. Corrupt records fail closed and are never labeled complete. Reconstruction retains the request-level prompt and also resolves the effective prompt for every attempt.

Request listing uses a stable `(createdAt, requestId)` composite cursor, including when multiple requests share one millisecond timestamp.

## Usage ledger

The journal also keeps `llm_usage`, a derived per-attempt summary of successful results used for [installation usage](../units/usage-overview.md): request/attempt identity, completion time, the recorded Session ID, purpose, concrete model, provider, protocol, virtual route, and the recorded cached/input/output tokens and cost. It stores no Agent: usage is attributed to Agents when it is read ([D-llm-request-journal-usage-ledger](#d-llm-request-journal-usage-ledger)). The table and its time index are additive and nothing reads them for reconstruction, so an older Foxwarm that ignores them keeps working on the same database.

A live success writes its ledger row in the result's own writer command, inside a separate savepoint: if the ledger cannot be written (for example because the table was removed), only that row is rolled back and the result still commits; the store then asks for a backfill pass. Creating the table on an existing database is cheap because it starts empty; no index is built over existing journal tables.

Results committed without a ledger row (from before the table existed, by an older version after a downgrade, or after a ledger write failed) are added by a background backfill from each result's recorded `usage`. Metadata checkpoints bound the covered range of attempt-result row IDs: `usage-ledger-high` moves forward with every live result written while all earlier results are covered, so a restart rescans nothing that was recorded live; results above it are added oldest first, then history below `usage-ledger-low` newest first. Reads and row preparation run on a separate read-only connection; the writer only inserts prepared batches (500 rows) and moves the checkpoint in the same command, so live journal commands wait at most for one such insert. A missing ledger table is recreated and its checkpoints reset, and an empty ledger whose checkpoints claim covered results is reset the same way, so removing or emptying the table rebuilds it. Recorded costs are copied as recorded; a result without a cost stays tokens-only and no current price is applied ([D-model-usage-cost](./model-request-and-streaming.md#d-model-usage-cost)).

Redacting attempts also write a row to the additive `llm_redaction` table, keyed by request and attempt number, with counts, labels and detection time; a detection failure that consumed an attempt number without any send is a row with a `failure_kind` and no attempt start or result. The table is not read by reconstruction, the usage ledger or provider health, and its rows are never backfilled ([text redaction observability](../units/model-text-redaction-observability.md#d-model-text-redaction-observability)).

## Security boundary

The canonical journal contains the same model-visible prompt/message classes needed for training and must be protected like session archives. It stores no authorization headers, API keys, provider-hydrated image expansion, or semantic provider payload body. Physical attempts store only a payload SHA-256 digest.

Provider-specific wire replay is explicitly outside this contract. Exact wire capture would require a separate opt-in security and retention design.

The `openai-ws` transport does not alter this boundary. The journal records the
complete provider-neutral request and the complete semantic Responses payload;
process-local prefix fingerprints, response IDs, socket identity, and wire
suffixes are not persisted.

## Design decisions

### D-llm-request-journal-canonical-boundary

**Selected evidence design; proposed and approved for reproducible request diagnostics and later analysis.** It serves [attempt attribution](./model-routing.md#d-model-routing-concrete-attribution) and preserves the canonical request before transport hydration. Real stored journal records independently constrain readers; the journal does not authorize replaying uncertain external effects or persisting duplicate image bytes.

[2026-08-03, updated 2026-09-08] Foxwarm durably records each provider-neutral LLM request before the first provider send using content-addressed prompt, tool-schema, and canonical-message objects plus a bounded checkpoint/delta manifest. The same narrow journal covers normal turns and every current one-shot/side/compact caller. Physical attempts record concrete routing and semantic-payload hashes, while successful assistant rows link to the request identity.

The request prompt is the first attempt's effective system prompt, so attempt 1 cannot carry a differing prompt override. A later attempt whose effective prompt differs stores only an optional reference to another existing content-addressed prompt object; attempts without that reference inherit the request prompt. Reconstruction exposes each attempt's effective prompt and fails closed when an override reference is present but empty, missing, malformed, or points to the wrong object kind. This additive record shape preserves old attempts and does not store raw provider payloads.

The normal journal never stores auth headers or provider-hydrated request payloads and does not claim exact HTTP wire replay. Existing archives remain legacy-partial rather than receiving inferred request records. A post-response journal-result failure is observable but must not re-enter provider retry logic and create a duplicate successful generation.

[2026-08-03] The dedicated SQLite database is the sole runtime authority. Legacy JSONL is a migration-only input that is strictly imported, verified, and moved to migration backup before completion; runtime does not dual-write it. SQLite commits use durable WAL/FULL boundaries, and compatibility JSONL is generated only by explicit export.

### D-llm-request-journal-usage-ledger

[2026-11-09, user decision] Installation-wide usage is read from a derived ledger inside the journal database rather than from Session stats or the Session catalog, because only the journal records every request purpose (normal turns, compaction, BTW, ToolScript, titles, setup checks, CLI and low-level calls) and outlives Session deletion. The ledger is written in the success result's own writer batch, not by a separate subscriber, so it cannot drift from the journal; older results enter through a resumable newest-first backfill. It stores only counters and identities already present in the journal, never prompt content. It is a reporting projection with no budgets, limits or blocking, and it never fails a result write. Removing or emptying the table loses nothing: the next backfill pass rebuilds it from attempt results.

[2026-11-16, user decision] Rows name the model and protocol an attempt actually called. An Images API image request records the image model (`<providerKey>/<imageModel>`) and protocol `openai-images`, not the conversation leaf; the conversation model remains the request's `requested_model_key` ([attribution](../units/session-image-generation.md#d-image-generation-images-api-attribution)). Model keys in the ledger need not exist in the catalog.

[2026-11-09, user decision] Spend belongs to the Agent that currently owns the Session, resolved when usage is read, so a Session's whole history follows it when it moves to another Agent. Deleted Sessions are attributed to the Agent recorded in their retained Archive. The ledger therefore records the Session ID, not a request-time Agent snapshot.

## Modules and units

- [model-cli](../units/model-cli.md)
- [model-journal](../units/model-journal.md)
- [usage-overview](../units/usage-overview.md)
