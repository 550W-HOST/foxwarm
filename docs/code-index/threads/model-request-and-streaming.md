# Thread: Model request, streaming, retries, images, and journal

## Producer to consumer path

```text
SessionTurnRunner / LocalSessionTurnHost
  -> SessionChatService.ChatCoreAsync
  -> ModelRequestOwner.RequestAsync + ConfiguredModelRequests
     (normal owner requests first append a due Task reminder row to committed history)
  -> concrete provider transport (HTTP/SSE or Responses WebSocket)
  -> completed eligible commentary prefix -> exact turn-host append callback
  -> ChatResult/stream result (uncommitted suffix only)
  -> LocalSessionTurnHost tool loop or canonical assistant append
  -> SessionSaveLane + Archive/JSON authority
```

- **Producer:** `LocalSessionTurnHost` supplies the exact Session snapshot/history, request scope, Agent memory, model settings, and tool definitions. It owns the outer tool loop, strict assistant/tool message pairs, retry safe point, and `SessionToolExecutor` batch calls.
- **Owner:** `SessionChatService.ChatCoreAsync` selects route context and delegates provider-neutral request work to `ModelRequestOwner.RequestAsync`/`ConfiguredModelRequests`; concrete provider units own wire serialization/transport. `SessionChatService` does not own the tool-call loop.
- **Durable boundaries:** `LlmRequestJournalStore.BeginRequestAsync` first persists a neutral manifest after `RequestHistoryRepair.SelectAndRepair` visibility/repair and request-only display projection, before concrete model filtering/image hydration. Later, after the concrete semantic wire payload is formed and immediately before transport, `AppendAttemptStartAsync` persists concrete model/provider/attempt/effective-prompt metadata plus a payload digest; it does not store the hydrated wire body, base64 image data, auth headers, or WebSocket suffix. Canonical assistant/tool messages enter active JSON/Archive only through `LocalSessionTurnHost` and `SessionSaveLane.CommitCanonicalAppendAsync`. Normal Responses streams use that same owner for ordered completed commentary prefixes; detached requests and incomplete function calls have no such commit lane.
- **Consumers:** `LocalSessionTurnHost` executes returned tool calls through `SessionToolExecutor`, appends strict assistant/tool pairs, and decides whether to continue/terminal-stop; WebUI realtime receives deltas/events; DevTools reads journal/response fixtures. Before a normal owner request, `SessionChatService` appends a due Task reminder as a committed history row and sends plain history; no request-only context is added ([D-tasks-reminder-history](../units/tasks-timers.md#d-tasks-reminder-history)).

`ModelRequestOwner.RequestAsync` accepts a `RequestSpec` (captured selection, input with its history provenance, scope, purpose and per-leaf factories), `RequestHooks` and cancellation. `TurnHooks` groups canonical history and selection callbacks. Fast threads also use canonical scope but have no turn callbacks. The setup model check uses a transient model and its own timeout through `ConfiguredModelRequests` directly.

## Provider preparation and transport order

For [search one-shots](../units/toolscript.md#d-toolscript-one-shot-parts), `ModelRequestOwner` checks each selected attempt's serialized body in `AttemptPrepared` using the Responses or Anthropic search-tool predicate. A missing declaration, including one removed by `extraFields.tools`, fails locally before the attempt starts.

After leaf selection, `PrepareSendAsync` in `ModelRequestOwner.Preparation.cs` builds prompt/cache/options and admits the neutral journal manifest. `ExecuteAsync` in `ModelRequestOwner.Send.cs` binds callbacks and calls `PrepareMessagesAsync` before entering provider failure handling. Preparation starts with `ConcreteRequestHistory.PrepareRequest`: request-history repair/visibility is applied before concrete destination filtering. `ImageBlobStore.HydrateAsync` then resolves provider-specific image parts and applies the [Session image budget](./image-blob-lifecycle.md#d-image-request-budget) for eligible concrete requests, followed by `ConfiguredModelRequests.CreatePreparedService`, optional [ordinary-text redaction](../units/model-text-redaction.md), and the provider serializer/transport. The transport invokes the shared `AttemptPrepared` callback only after its concrete semantic payload is complete and before sending HTTP/SSE or a Responses WebSocket suffix/reconnect payload. The owner uses that boundary for active-attempt notification, durable start/abort and dispatch cancellation; see [the journal's two-phase contract](../units/model-journal.md#two-journal-phases-and-failure-behavior). The request-ID draft reset remains earlier, so cancellation there is not evidence of a complete concrete plan.

`AnthropicMessagesService`, `CompletionsChatService`, and Responses services own only provider-specific forms/events. Messages SSE now feeds the existing draft/realtime progress path, then shared JSON/SSE canonical conversion; the normal turn host commits its display-only limit notice after the assistant. Its terminal, watchdog, argument-error and replay contracts are mapped in [Anthropic/Completions](../units/model-anthropic-completions.md). `LocalSessionTurnHost`/`SessionToolExecutor` own the tool-call loop and strict model/tool message append chain.

`ModelRequestOwner.Responses.cs` binds callbacks for a single send. `ResponseChain` settles each response with its own `CurrentResponse` (fixed journal ID and attempt, prepared flag, trace span and redaction stats). `StartSuccessorAsync` settles the confirmed parent and clears its prepared flag before local commits. After child manifest admission it installs the next response and records the observed start with parent linkage. An interrupted transition cannot write another result for the parent. On a retry the loop adopts the send's latest history and timing origin; the live journal cursor already points to the last admitted manifest.

## Completed Responses segments

`ISessionChatService` carries the exact turn host's segment-append callback through `RequestChatService`, `SessionChatService` and the concrete attempt. SSE and WebSocket completed-item events enter the same ordered lane; replayable reasoning/search/image items may precede completed assistant commentary, while gaps, function calls and final-answer items stop prefix commitment. No arbitrary deltas or partial tool batches become history. Delivery follows durable append; local append failure aborts the attempt without provider retry. The successful result contains only the remaining suffix (including an empty complete marker when appropriate); journal results retain the full successful attempt. Session drafts trim committed output indices rather than displaying the same text twice. See [Responses](../units/model-responses.md).

After a failed attempt commits a segment, ordinary retry preparation reads a fresh immutable root even if the queue safe point consumed nothing. Stop retains already committed commentary. `keepReasoningOnError` is opt-in and only retains a contiguous completed encrypted reasoning prefix from an interrupted upstream, never after Stop, response completion or local callback/commit failure. It is not provider execution resumption or a new history authority.

## Distinct image failure classes

Outside [compaction planning](./image-blob-lifecycle.md#d-image-request-budget), a missing history-compatible generated blob and other local preparation/persistence/hydration failures happen before provider send and are `ModelPreparationException` paths; they do not enter provider retry, health, or countable-failure handling. The `all-images-fail` condition is produced while processing provider output/generated-image results, not during send preparation; it is nevertheless non-retryable and non-countable for provider health. A provider HTTP/SSE/WS failure after attempt start follows normal provider retry classification. Concrete serialization and local active-attempt callback failures also stay outside provider retry/health handling, even though serializers run inside the service call.

## Retry and journal ordering

`LocalSessionTurnHost.PrepareRetryAsync` reaches the save-lane safe point, drains leading queue inputs, and reports changes made during that step. `SessionChatService` also compares the captured root's `historyVersion` with the current version at retry and selection adoption. A committed rewrite (including [clear-reasoning](../behaviors/conversation-and-history.md#actions-and-consequences)) invalidates the earlier input even if the queue stayed empty: the next attempt takes a fresh root and journal manifest. Ordinary appends leave the version unchanged.

`ModelRequestOwner.Selection.cs` owns `SelectAndAdoptAsync` and the per-call `RequestRun`. `JournalCursor` tracks the current manifest and its attempt number across sends. A retry safe point with new input restarts timing; an adoption notice refreshes the manifest but preserves elapsed time. Both planner shortening paths and an admitted steering successor release the superseded ID.

`ModelRequestOwner.Retry.cs` separates upstream classification from the decision to retry. `ResolveFailure` handles smaller planner inputs and pre-output credential renewal, or returns the failure classification for ordinary retry, before route health changes. `DecideRetry` accounts for target health and local refusals; `NotifyWaitAndRefreshAsync` owns the addressed wait and the subsequent safe point. Normal provider retry applies backoff and preserves the outer retry budget. A Session's [Retry now](./session-runtime-presentation.md#d-session-retry-now) ends the pending backoff it names (a transient `waitId` on the retry event) early through the request's `RetryBackoffWake`; the attempt count and budget are unchanged. Enabled text-detection failures have a dedicated pre-send classification in that same budget; transient detection failures retry without provider health/failover or an attempt-start record. Other pre-send preparation failures remain outside this retry path. A Task reminder appended before the request is committed history, so retries resend it unchanged and it never changes the logical request by itself. Unchanged-input failover keeps the same ID, and a later leaf prompt override remains on that ID. Retry does not reset the outer budget.

Attempt-start persistence is required before provider transport; failure to make it durable is `LlmJournalPreparationException` and prevents sending that attempt. Result-write failure after a successful provider result is diagnostic-only: the result is returned and provider retry is not duplicated. Journal records are not active Session authority or child-handoff receipts.

`ModelRequestOwner` offers a pre-output context rejection to the ordinary Session's `RecoverContext` hook before normal backoff or final notification. A committed rewrite starts a fresh manifest under the same routing and redaction constraints. The two steps, limits and exclusions are in [context overflow recovery](./context-compaction.md#d-context-overflow-recovery).

Compact-plan failures and context-length/too-large request rejections append the existing-estimator [fixed-prefix breakdown](./context-compaction.md#request-size-failure-diagnostics) to retry/error and journal diagnostics.

Raw request/response/error/stream diagnostics remain a separate best-effort debugging surface with existing recent-file housekeeping, not a second journal. Their producer/redaction contract belongs to [raw diagnostics](../units/model-raw-diagnostics.md).

Main reaches the journal through `ILlmJournalStore` ([storage context](../units/storage-context.md#model-request-journal-and-text-redaction)).

Cross-boundary tests: `RequestLifecycleTests` compares selection adoption with retry input refresh and follows a detector outage through journal numbering and routing. `ImageRequestSizeTests` and `ChatGptRequestTests` cover immediate recovery at the attempt limit. `PlatformModelTests` checks cancellation after the billed wire terminal, and `RequestPrefixTests` follows steering across response boundaries.

## D-model-usage-cost

**Directly requested observable accounting, implemented by a derived pricing/aggregation design.** It depends on [concrete attempt attribution](./model-routing.md#d-model-routing-concrete-attribution) and provider-reported usage, not token estimates. Pricing resolution and stored cost fields make the calculation reproducible; old records without prices are not evidence for invented historical costs.

[2026-10-25] Model-configured token prices and saved cost estimates use fixed USD. A concrete model may supply the complete optional `pricing: { cached, input, output }` block; each rate is a finite nonnegative USD price per million tokens. Named providers put it on individual model objects; a concrete provider without a model list may put it on its own leaf. Virtual routes and root defaults have no pricing inheritance. The supported Models YAML editor uses the shared schema and the ordinary validated configuration installation lane.

For example, fictional rates for one named leaf are configured as:

```yaml
providers:
  example:
    providerType: openai-responses
    models:
      - id: example-model
        pricing: { cached: 0.25, input: 1, output: 4 }
```

`ModelRequestOwner` settles the accepted completion from its captured concrete leaf, including aliases, failover and existing explicit-selection recapture. Ordinary configuration reload does not change an in-flight snapshot. `ModelUsageCost.Complete` promotes an owned copy of `ChatResult.Usage` or the Chat Completions assistant-metadata fallback, then adds optional numeric `cost` in USD. Price cached reads, uncached input and output per million tokens. With `pricing.longContext: {above,cached,input,output,cacheWrite?,cacheWrite12h?}` (also accepts `aboveInputTokens` in place of `above`), use that entire band when the sum of cached and uncached input strictly exceeds the threshold. Each band can price 30-minute and 12-hour cache writes separately (`cacheWrite`, `cacheWrite12h`). Responses `input_tokens_details.cache_write_tokens` and `cache_write_tokens_details.ttl_30m_tokens` / `ttl_12h_tokens` become `cacheWriteTokens`, `cacheWrite30mTokens` and `cacheWrite12hTokens`. These counts are subsets of normalized uncached input. A configured write rate replaces the ordinary input rate for its reported subset; without that rate, the subset remains ordinary input. Counts retain protocol normalization: cached and uncached input do not overlap; full output already contains reasoning; Anthropic cache creation remains uncached input. Missing pricing, absent usage, unusable normalized counts or a non-finite computed result leave cost absent. Genuine zero remains `0`. The optional `contextTokens`/`contextTokensSource` measurement is separate from billed counts; [Anthropic hosted-search accounting](../units/model-anthropic-completions.md#native-hosted-web-search) supplies it when cumulative usage spans server iterations. Cost arithmetic does not use context estimates. A result marked `UsagePricedByService` (an Images API image request) keeps the cost its service computed from `imageGeneration.pricing`, or none; the conversation leaf's rates never apply ([attribution and cost](../units/session-image-generation.md#attribution-and-cost)).

The same saved `usage.cost` travels through the result, final assistant `__meta.usage`, successful journal result and `stats.lastUsage`. Completed commentary prefixes own no usage; the completion suffix owns full usage and cost once, including commentary-only empty suffixes and usage-only results without an assistant. Failed or interrupted prefixes do not acquire an inferred charge. Journal-write failure after generation retains the existing successful-result/no-provider-retry behavior.

When configured on a concrete leaf, tool rates apply independently of the text context band. `pricing.webSearchPerCall` multiplies the provider's billable request count (`tool_usage.web_search.num_requests` in Responses, `usage.server_tool_use.web_search_requests` in Messages), never the number of output items. Search content already counted as model input is not counted again. `pricing.imageGeneration` identifies the pinned image tool model and gives `textInput`, `cachedTextInput`, `imageInput`, `cachedImageInput`, and `imageOutput` in USD per million tokens. Responses normalizes its separate `tool_usage.image_gen` modality and cache counters into `imageGenerationTokens`, and search into `webSearchRequests`. Only reported cached subsets receive cached rates; omitting a tool tariff leaves that component unpriced. No rates are inferred from model IDs. The dedicated Images API remains priced by its own service.

Normal canonical append adds known costs to optional `stats.totalCost` at the existing history/stats commit boundary. A missing cost leaves that subtotal unchanged; a later unpriced usage still replaces `lastUsage`. Clear retains cumulative stats; Fork inherits historical message costs but starts its own subtotal. Ordinary saves, compaction and history removal do not recount, subtract or reprice history. Compact, BTW, Setup and low-level/ToolScript requests keep their existing Session accounting scope: a computed request cost does not add new normal Session-stat writes. These are recorded estimates, not a vendor billing ledger; no backfill, currency conversion or rate-history archive is implied.

Authority validates optional saved cost fields. Catalog schema v3 projects nullable fractional cost, maintains a known-value count alongside its bounded global subtotal, and uses presence-aware descendant windows and live-owner corrections. DTO `tokenUsage.cost` and summary `cost` stay absent when all contributors are unpriced. WebUI request/group/Conversation details and cumulative usage popovers render saved USD estimates; partial recorded amounts never derive missing prices from current model settings. Tiny positive estimates display below the formatter's precision rather than as exact zero. `session status` and `/status` include known last-request and cumulative estimates through the shared status path.

[2026-11-09] Installation-wide usage aggregates the same recorded per-request `usage.cost` values through the journal's [usage ledger](./llm-request-journal.md#d-llm-request-journal-usage-ledger), across every request purpose. Its backfill copies recorded results; it does not reprice requests that were saved without a cost, which remain tokens-only. Setup model checks now save their computed cost in their journal result, like other purposes; they still add nothing to Session stats.

## Canonical units and tests

- [Model configuration/routing](../units/model-configuration.md)
- [Provider-neutral history/wire](../units/model-common-wire.md)
- [Anthropic/Completions](../units/model-anthropic-completions.md)
- [Responses](../units/model-responses.md)
- [Journal](../units/model-journal.md)
- The model adapter and journal units map retained provider-wire, retry, and durability coverage.
