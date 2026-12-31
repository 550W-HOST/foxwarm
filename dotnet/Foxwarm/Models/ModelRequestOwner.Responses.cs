using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Telemetry;

namespace Foxwarm.Models;

internal sealed partial class ModelRequestOwner
{
    // A WebSocket send can finish several successive responses. Only this object advances
    // the cursor during a send. A child starts with no prepared result to fail or abort.
    private sealed class ResponseChain(
        SendAttempt send,
        AttemptOverview overview,
        ILlmJournalStore? journal,
        FoxwarmTraces? traces,
        Foxwarm.Secrets.InstanceSecrets? secrets,
        CancellationToken cancellationToken
    )
    {
        private sealed class CurrentResponse(string? id, int attempt, TextRedactionStats? stats)
        {
            internal string? Id { get; } = id;
            internal int Attempt { get; } = attempt;
            internal TextRedactionStats? Stats { get; } = stats;
            internal bool Prepared { get; set; }
            internal Activity? Span { get; set; }
        }

        private CurrentResponse current = new(
            send.Cursor.Id, send.Cursor.Attempt, send.Options.TextRedactionStats
        );
        private readonly RequestSpec spec = send.Spec;
        private readonly RequestHooks hooks = send.Hooks;
        private readonly JournalCursor cursor = send.Cursor;
        private readonly CapturedRequest captured = send.Captured;
        private readonly ConcreteHostModel leaf = send.Target.Leaf;
        private readonly (string Model, string Type) attribution =
            ImageGenerationRequests.Attribution(send.Target.Leaf, send.Spec.Purpose);

        internal bool Prepared => current.Prepared;
        internal Activity? Span => current.Span;

        internal ResponsesClientOptions Bind()
        {
            if (current.Id is not null)
                hooks.JournalRequestStarted?.Invoke(current.Id);
            var options = send.Options with
            {
                CommitAssistantSegment = spec.Scope == ModelRequestScope.Canonical
                    && hooks.Turn?.CommitAssistantSegment is not null ? CommitSegmentAsync : null,
                TraceWireResult = send.Options.TextRedaction is not null && traces?.NeedsWireResult == true,
                AttemptPrepared = PreparedAsync,
            };
            if (
                hooks.Turn?.Steering is { CanSteer: true }
                && hooks.Turn?.SteeringSettingsUnchanged is not null
                && hooks.Turn?.SteeringNeedsSafePoint is not null
                && spec.Scope == ModelRequestScope.Canonical
                && spec.Purpose == "normal-turn"
                && leaf.ProviderType == "openai-ws"
                && leaf.WsSettings.Steering
                && journal is not null
                && current.Id is not null
                && (
                    options.ExtraFields is null
                    || !options.ExtraFields.Any(pair =>
                        pair.Key
                            is "input"
                                or "conversation"
                                or "context_management"
                                or "agents"
                                or "agent"
                                or "background"
                                or "stream_id"
                                or "generate"
                    )
                )
            )
            {
                options = options with
                {
                    Steering = new(
                        hooks.Turn.Steering,
                        hooks.Turn.SteeringSettingsUnchanged,
                        hooks.Turn.SteeringNeedsSafePoint,
                        messages => ConcreteRequestHistory.Prepare(
                            Mask(RequestHistory.FromMutable(messages)).Messages,
                            leaf.Key,
                            send.Options.HistoryCompatibility
                        ),
                        () => current.Id!,
                        StartSuccessorAsync
                    ),
                };
            }
            return options;
        }

        private async Task<JsonObject> CommitSegmentAsync(JsonObject message, bool deliver)
        {
            var response = current;
            var meta = message["__meta"]!.AsObject();
            if (response.Id is not null)
                meta["llmRequestId"] = response.Id;
            meta["llmAttempt"] = response.Attempt;
            meta["modelId"] = leaf.Key;
            if (send.ResponseEffort is null)
                meta.Remove("effort");
            else
                meta["effort"] = send.ResponseEffort;
            if (captured.Routing is not null)
                meta["virtualModelKey"] = captured.Route.Key;
            return await hooks.Turn!.CommitAssistantSegment!(message, deliver)
                .ConfigureAwait(false);
        }

        private async Task PreparedAsync(JsonNode payload)
        {
            // Check the selected attempt's final tools, including extraFields overrides.
            if (captured.RequireWebSearch && !DeclaresWebSearch(leaf, payload))
                throw new ModelPreparationException(
                    "Web search is unavailable. In models.yaml, set the web-search alias under providers to a model with native web search enabled (webSearch: true)."
                );
            // Serializers call this only after the complete semantic body exists.
            // A cancelled plan still records its durable start/abort, without a new notice.
            if (!cancellationToken.IsCancellationRequested)
                hooks.BeginAttempt?.Invoke();
            overview.Begin(spec, captured, leaf, send.Number);
            if (journal is not null && current.Id is not null)
                await JournalAttemptStartAsync(
                        journal,
                        current.Id,
                        current.Attempt,
                        attribution.Model,
                        captured.Routing is null ? null : captured.Route.Key,
                        attribution.Type,
                        payload,
                        send.Instructions,
                        cursor.Pending
                    )
                    .ConfigureAwait(false);
            current.Prepared = true;
            cancellationToken.ThrowIfCancellationRequested();
            current.Span = StartAttemptSpan(payload, send.Number);
        }

        // Counts only, for the usage overview; never originals or placeholders.
        private LlmRedactionRecord? Redaction(string? failureKind) =>
            current.Stats is null
                ? null
                : LlmRedactionRecord.From(
                    current.Stats,
                    spec.SessionId.Length == 0 ? null : spec.SessionId,
                    spec.Purpose,
                    attribution.Model,
                    leaf.ProviderKey,
                    attribution.Type,
                    captured.Routing is null ? null : captured.Route.Key,
                    failureKind
                );

        internal async Task RecordRedactionAsync(string? failureKind)
        {
            if (
                journal is null
                || current.Id is null
                || Redaction(failureKind) is not { } record
            )
                return;
            try
            {
                await journal
                    .AppendRedactionAsync(
                        current.Id,
                        current.Attempt,
                        record
                    )
                    .ConfigureAwait(false);
            }
            catch (Exception journalError)
            {
                hooks.Warning?.Invoke(journalError);
            }
        }

        private Activity? StartAttemptSpan(JsonNode payload, int number) =>
            traces?.StartModel(
                spec.SessionId,
                leaf,
                attribution.Type,
                captured.Route.Key,
                spec.Purpose,
                number,
                payload,
                current.Id,
                current.Id is null ? null : current.Attempt
            );

        internal async Task RecordFailedAttemptAsync(string outcome, JsonObject error)
        {
            if (!current.Prepared)
                return;
            if (journal is not null && current.Id is not null)
                try
                {
                    await journal
                        .AppendAttemptResultAsync(
                            current.Id,
                            current.Attempt,
                            outcome,
                            null,
                            error
                        )
                        .ConfigureAwait(false);
                }
                catch (Exception journalError)
                {
                    hooks.Warning?.Invoke(journalError);
                }
            if (current.Stats is { Completed: true })
                await RecordRedactionAsync(null).ConfigureAwait(false);
        }

        internal async Task<ChatResult> SettleAsync(ChatResult result)
        {
            result = result with
            {
                Usage = ModelUsageCost.Complete(leaf, result),
                ConcreteModelId = attribution.Model,
            };
            var completedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var duration = Stopwatch
                .GetElapsedTime(send.StartedAt ?? Stopwatch.GetTimestamp())
                .TotalMilliseconds;
            if (result.AssistantMessage is JsonObject message)
            {
                var meta = message["__meta"] as JsonObject ?? new JsonObject();
                meta["timestamp"] = completedAt;
                meta["llmRequestTiming"] = new JsonObject
                {
                    ["startedAt"] = completedAt - duration,
                    ["completedAt"] = completedAt,
                    ["durationMs"] = duration,
                };
                meta["modelId"] = attribution.Model;
                if (send.ResponseEffort is null)
                    meta.Remove("effort");
                else
                    meta["effort"] = send.ResponseEffort;
                if (current.Id is not null)
                {
                    meta["llmRequestId"] = current.Id;
                    meta["llmAttempt"] = current.Attempt;
                }
                if (result.Usage is not null)
                    meta["usage"] = result.Usage.DeepClone();
                if (current.Stats is { Completed: true })
                    meta["textRedaction"] = current.Stats.ToMeta();
                else
                    meta.Remove("textRedaction");
                if (captured.Routing is null)
                    meta.Remove("virtualModelKey");
                else
                    meta["virtualModelKey"] = captured.Route.Key;
                if (meta.Parent is null)
                    message["__meta"] = meta;
            }
            if (journal is not null && current.Id is not null)
            {
                result = result with
                {
                    JournalRequestId = current.Id,
                    JournalAttempt = current.Attempt,
                };
                try
                {
                    await journal
                        .AppendChatResultAsync(
                            current.Id,
                            current.Attempt,
                            JournalResult(result),
                            result.ConfirmedSteeringParent
                                ? CancellationToken.None
                                : cancellationToken,
                            new LlmUsageAttribution(leaf.ProviderKey),
                            current.Stats is { Completed: true } ? Redaction(null) : null
                        )
                        .ConfigureAwait(false);
                }
                catch (Exception journalError)
                {
                    hooks.Warning?.Invoke(journalError);
                }
            }
            traces?.CompleteModel(current.Span, result);
            FoxwarmTraces.End(current.Span, "completed");
            current.Span?.Dispose();
            current.Span = null;
            return result;
        }

        private RequestHistory Mask(RequestHistory rows) =>
            secrets is null
                ? rows
                : Foxwarm.Secrets.SecretRequestStage.Apply(secrets, "", null, rows, spec.SessionId).History;

        private async Task StartSuccessorAsync(
            ChatResult parent,
            SteeredInputs batch,
            JsonObject semanticContext,
            TextRedactionStats? childRedaction
        )
        {
            var previous = current;
            parent = await SettleAsync(parent);
            // Never append a second result to the finished parent if the local transition fails.
            current.Prepared = false;
            try
            {
                await hooks.Turn!.Steering!.CommitAsync(parent, batch, leaf.Key);
                var added = parent.CommittedSegments.ToList();
                if (parent.AssistantMessage is not null)
                    added.Add(parent.AssistantMessage);
                added.AddRange(batch.Messages);
                send.History = send.History.WithContext(
                    Mask(RequestHistory.FromMutable(added)).Messages
                );
                var child = await journal!.EnqueueRequestAsync(
                    spec.SessionId,
                    spec.Purpose,
                    ++cursor.Iteration,
                    send.Instructions,
                    send.Defaults.Tools ?? new JsonArray(),
                    RequestHistoryRepair.SelectAndRepair(send.History),
                    captured.RouteKey,
                    spec.CacheKey
                );
                cursor.AdoptSuccessor(child.RequestId);
                current = new(child.RequestId, 1, childRedaction);
                await child.Completion;
                var observed = await journal.EnqueueAttemptStartAsync(
                    child.RequestId,
                    1,
                    attribution.Model,
                    captured.Routing is null ? null : captured.Route.Key,
                    attribution.Type,
                    semanticContext,
                    send.Instructions,
                    parentRequestId: previous.Id,
                    parentAttempt: previous.Attempt
                );
                await observed.Completion;
                current.Prepared = true;
                current.Span = StartAttemptSpan(semanticContext, 1);
                send.StartedAt = Stopwatch.GetTimestamp();
                hooks.JournalRequestStarted?.Invoke(child.RequestId);
            }
            catch (Exception error)
                when (error is not OperationCanceledException
                    && error is not AuthorityCommittedException
                )
            {
                throw new ModelPreparationException(
                    "Could not commit the observed steering transition.",
                    error
                );
            }
        }
    }

    private static bool DeclaresWebSearch(ConcreteHostModel leaf, JsonNode payload) =>
        payload is JsonObject body && leaf.ProviderType switch
        {
            "openai" or "openai-responses" or "openai-ws" => ResponsesRequestPlan.HasSearchTool(body),
            "anthropic" => AnthropicRequestSerializer.HasSearchTool(body),
            _ => false,
        };

    private static ChatResult JournalResult(ChatResult result)
    {
        if (result.CommittedSegments.Count == 0)
            return result;
        var assistant = result.AssistantMessage is null
            ? new JsonObject { ["role"] = "model" }
            : (JsonObject)result.AssistantMessage.DeepClone();
        assistant["parts"] = new JsonArray(
            result
                .CommittedSegments.Append(result.AssistantMessage)
                .Where(message => message is not null)
                .SelectMany(message => message!["parts"] as JsonArray ?? [])
                .Select(part => part?.DeepClone())
                .ToArray()
        );
        return result with { AssistantMessage = assistant };
    }

    private static async Task JournalAttemptStartAsync(
        ILlmJournalStore store,
        string requestId,
        int attempt,
        string concreteModelId,
        string? virtualModelKey,
        string providerType,
        JsonNode payload,
        string effectivePrompt,
        Task manifestCompletion
    )
    {
        try
        {
            var receipt = await store
                .EnqueueAttemptStartAsync(
                    requestId,
                    attempt,
                    concreteModelId,
                    virtualModelKey,
                    providerType,
                    payload,
                    effectivePrompt
                )
                .ConfigureAwait(false);
            await Task.WhenAll(manifestCompletion, receipt.Completion).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            throw new LlmJournalPreparationException(
                "LLM journal attempt start could not be made durable.",
                error
            );
        }
    }
}
