using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Telemetry;

namespace Foxwarm.Models;

internal sealed partial class ModelRequestOwner
{
    private async Task<(ChatResult? Result, FailedSend Failure)> ExecuteAsync(
        SendAttempt send,
        AttemptOverview overview,
        CancellationToken cancellationToken
    )
    {
        var run = send.Run;
        var spec = run.Spec;
        var hooks = run.Hooks;
        var cursor = run.Cursor;
        var captured = run.Captured;
        var catalog = captured.Catalog;
        var route = captured.Route;
        var request = captured.Routing;
        var leaf = send.Target.Leaf;
        var attempt = send.Number;
        var instructions = send.Instructions;
        var requestDefaults = send.Defaults;
        var responseEffort = send.ResponseEffort;
        var options = send.Options;
        var redactionStats = options.TextRedactionStats;
        // Rows name the model and API that this attempt actually calls, which is the
        // leaf except for an Images API request.
        var (attributedModel, attributedType) = ImageGenerationRequests.Attribution(
            leaf,
            spec.Purpose
        );
        // Counts only, for the usage overview; never originals or placeholders.
        LlmRedactionRecord? Redaction(string? failureKind) =>
            redactionStats is null
                ? null
                : LlmRedactionRecord.From(
                    redactionStats,
                    spec.SessionId.Length == 0 ? null : spec.SessionId,
                    spec.Purpose,
                    attributedModel,
                    leaf.ProviderKey,
                    attributedType,
                    request is null ? null : route.Key,
                    failureKind
                );
        async Task RecordRedactionAsync(string? failureKind)
        {
            if (
                journal is null
                || cursor.Id is null
                || Redaction(failureKind) is not { } record
            )
                return;
            try
            {
                await journal
                    .AppendRedactionAsync(
                        cursor.Id,
                        cursor.Attempt,
                        record
                    )
                    .ConfigureAwait(false);
            }
            catch (Exception journalError)
            {
                hooks.Warning?.Invoke(journalError);
            }
        }
        if (journal is not null && cursor.Id is not null)
            hooks.JournalRequestStarted?.Invoke(cursor.Id);
        var attemptPrepared = false;
        Activity? attemptSpan = null;
        Activity? StartAttemptSpan(JsonNode payload, int number) =>
            traces?.StartModel(
                spec.SessionId,
                leaf,
                attributedType,
                route.Key,
                spec.Purpose,
                number,
                payload,
                cursor.Id,
                cursor.Id is null ? null : cursor.Attempt
            );
        async Task RecordFailedAttemptAsync(string outcome, JsonObject error)
        {
            if (!attemptPrepared)
                return;
            if (journal is not null && cursor.Id is not null)
                try
                {
                    await journal
                        .AppendAttemptResultAsync(
                            cursor.Id,
                            cursor.Attempt,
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
            if (redactionStats is { Completed: true })
                await RecordRedactionAsync(null).ConfigureAwait(false);
        }
        options = options with
        {
            CommitAssistantSegment =
                spec.Scope == ModelRequestScope.Canonical && hooks.Turn?.CommitAssistantSegment is not null
                    ? async (message, deliver) =>
                    {
                        var meta = message["__meta"]!.AsObject();
                        if (cursor.Id is not null)
                            meta["llmRequestId"] = cursor.Id;
                        meta["llmAttempt"] = cursor.Attempt;
                        meta["modelId"] = leaf.Key;
                        if (responseEffort is null)
                            meta.Remove("effort");
                        else
                            meta["effort"] = responseEffort;
                        if (request is not null)
                            meta["virtualModelKey"] = route.Key;
                        return await hooks.Turn.CommitAssistantSegment(message, deliver)
                            .ConfigureAwait(false);
                    }
                    : null,
            TraceWireResult =
                options.TextRedaction is not null && traces?.NeedsWireResult == true,
            AttemptPrepared = async payload =>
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
                overview.Begin(spec, captured, leaf, attempt);
                if (journal is not null && cursor.Id is not null)
                    await JournalAttemptStartAsync(
                            journal,
                            cursor.Id,
                            cursor.Attempt,
                            attributedModel,
                            request is null ? null : route.Key,
                            attributedType,
                            payload,
                            instructions,
                            cursor.Pending
                        )
                        .ConfigureAwait(false);
                attemptPrepared = true;
                cancellationToken.ThrowIfCancellationRequested();
                attemptSpan = StartAttemptSpan(payload, attempt);
            },
        };
        async Task<ChatResult> SettleAsync(ChatResult result)
        {
            result = result with
            {
                Usage = ModelUsageCost.Complete(leaf, result),
                ConcreteModelId = attributedModel,
            };
            var completedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var duration = Stopwatch
                .GetElapsedTime(run.StartedAt ?? Stopwatch.GetTimestamp())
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
                meta["modelId"] = attributedModel;
                if (responseEffort is null)
                    meta.Remove("effort");
                else
                    meta["effort"] = responseEffort;
                if (cursor.Id is not null)
                {
                    meta["llmRequestId"] = cursor.Id;
                    meta["llmAttempt"] = cursor.Attempt;
                }
                if (result.Usage is not null)
                    meta["usage"] = result.Usage.DeepClone();
                if (redactionStats is { Completed: true })
                    meta["textRedaction"] = redactionStats.ToMeta();
                else
                    meta.Remove("textRedaction");
                if (request is null)
                    meta.Remove("virtualModelKey");
                else
                    meta["virtualModelKey"] = route.Key;
                if (meta.Parent is null)
                    message["__meta"] = meta;
            }
            if (journal is not null && cursor.Id is not null)
            {
                result = result with
                {
                    JournalRequestId = cursor.Id,
                    JournalAttempt = cursor.Attempt,
                };
                try
                {
                    await journal
                        .AppendChatResultAsync(
                            cursor.Id,
                            cursor.Attempt,
                            JournalResult(result),
                            result.ConfirmedSteeringParent
                                ? CancellationToken.None
                                : cancellationToken,
                            new LlmUsageAttribution(leaf.ProviderKey),
                            redactionStats is { Completed: true } ? Redaction(null) : null
                        )
                        .ConfigureAwait(false);
                }
                catch (Exception journalError)
                {
                    hooks.Warning?.Invoke(journalError);
                }
            }
            traces?.CompleteModel(attemptSpan, result);
            FoxwarmTraces.End(attemptSpan, "completed");
            attemptSpan?.Dispose();
            attemptSpan = null;
            return result;
        }
        if (
            hooks.Turn?.Steering is { CanSteer: true }
            && hooks.Turn?.SteeringSettingsUnchanged is not null
            && hooks.Turn?.SteeringNeedsSafePoint is not null
            && spec.Scope == ModelRequestScope.Canonical
            && spec.Purpose == "normal-turn"
            && leaf.ProviderType == "openai-ws"
            && leaf.WsSettings.Steering
            && journal is not null
            && cursor.Id is not null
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
            RequestHistory Mask(RequestHistory rows) =>
                secrets is null
                    ? rows
                    : Foxwarm
                        .Secrets.SecretRequestStage.Apply(
                            secrets,
                            "",
                            null,
                            rows,
                            spec.SessionId
                        )
                        .History;
            options = options with
            {
                Steering = new(
                    hooks.Turn.Steering,
                    hooks.Turn.SteeringSettingsUnchanged,
                    hooks.Turn.SteeringNeedsSafePoint,
                    messages =>
                        ConcreteRequestHistory.Prepare(
                            Mask(RequestHistory.FromMutable(messages)).Messages,
                            leaf.Key,
                            options.HistoryCompatibility
                        ),
                    () => cursor.Id!,
                    async (parent, batch, semanticContext, childRedaction) =>
                    {
                        var parentId = cursor.Id!;
                        var parentAttempt = cursor.Attempt;
                        parent = await SettleAsync(parent);
                        redactionStats = childRedaction;
                        // Never append a second result to the finished parent if the local transition fails.
                        attemptPrepared = false;
                        try
                        {
                            await hooks.Turn.Steering.CommitAsync(parent, batch, leaf.Key);
                            var added = parent.CommittedSegments.ToList();
                            if (parent.AssistantMessage is not null)
                                added.Add(parent.AssistantMessage);
                            added.AddRange(batch.Messages);
                            run.History = run.History.WithContext(
                                Mask(RequestHistory.FromMutable(added)).Messages
                            );
                            var child = await journal.EnqueueRequestAsync(
                                spec.SessionId,
                                spec.Purpose,
                                ++cursor.Iteration,
                                instructions,
                                requestDefaults.Tools ?? new JsonArray(),
                                RequestHistoryRepair.SelectAndRepair(run.History),
                                captured.RouteKey,
                                spec.CacheKey
                            );
                            cursor.AdoptSuccessor(child.RequestId);
                            await child.Completion;
                            var observed = await journal.EnqueueAttemptStartAsync(
                                child.RequestId,
                                1,
                                attributedModel,
                                request is null ? null : route.Key,
                                attributedType,
                                semanticContext,
                                instructions,
                                parentRequestId: parentId,
                                parentAttempt: parentAttempt
                            );
                            await observed.Completion;
                            attemptPrepared = true;
                            attemptSpan = StartAttemptSpan(semanticContext, 1);
                            run.StartedAt = Stopwatch.GetTimestamp();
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
                ),
            };
        }
        var sizeAware = spec.Scope != ModelRequestScope.LowLevel && leaf.ProviderType != "anthropic";
        if (sizeAware)
            options = options with { WireSize = new() };
        var historyOverridden = sizeAware && options.ExtraFields?.ContainsKey(
            leaf.ProviderType == "openai-completions" ? "messages" : "input"
        ) == true;
        var (prepared, imageBudget) = await PrepareMessagesAsync(
            send, sizeAware, historyOverridden, cancellationToken
        );
        var service = ConfiguredModelRequests.CreatePreparedService(
            http, leaf, options, send.ProviderCache, egress,
            send.ObserveProgress(overview, Overview), websockets, spec.Scope
        );
        cancellationToken.ThrowIfCancellationRequested();

        ModelAttemptFailure failure;
        string? sizeDiagnostic = null;
        string? requestCause = null;
        var bodyLimit = false;
        ChatResult? result = null;
        var succeeded = false;
        try
        {
            if (send.AccessFailure is { } accessFailure)
                throw accessFailure;
            if (leaf.IsPlatform)
                await (catalog.PlatformBudget ?? throw new ModelPreparationException("Platform model budget is unavailable."))
                    .AdmitAsync(cancellationToken).ConfigureAwait(false);
            run.StartedAt ??= Stopwatch.GetTimestamp();
            try
            {
                result = await service.ChatAsync(spec.SessionId, prepared, cancellationToken);
            }
            catch (OpenAiResponsesTerminalException error) when (
                options.CompactPrewarm && error.TerminalKind == "response.incomplete"
                && error.Details is { } terminal
                && SessionWait.Text(terminal["incomplete_details"]?["reason"]) == "max_output_tokens"
            )
            {
                // The short output cap is intentional. Settle usage even for SSE/WS
                // terminals that would be retryable failures on an ordinary request.
                result = new ChatResult(null, ResponsesCanonicalConverter.ResponseUsage(terminal));
            }
            if (!result.ConfirmedSteeringParent)
                cancellationToken.ThrowIfCancellationRequested();
            result = await SettleAsync(result);
            if (request is not null && !options.CompactPrewarm)
                routing.Success(request, leaf.Key);
            overview.End("ok");
            succeeded = true;
            return (result, default);
        }
        catch (OperationCanceledException error)
            when (error is SessionTurnShutdownException || cancellationToken.IsCancellationRequested)
        {
            FoxwarmTraces.End(attemptSpan, "cancelled", nameof(OperationCanceledException));
            await RecordFailedAttemptAsync(
                "abort",
                new JsonObject { ["message"] = "Request cancelled.", ["kind"] = "abort" }
            ).ConfigureAwait(false);
            throw;
        }
        catch (TextRedactionException error) when (!attemptPrepared)
        {
            // Nothing was sent: the row records the failure kind without an attempt
            // start or result, so it never reads as a provider attempt.
            await RecordRedactionAsync(error.Kind).ConfigureAwait(false);
            failure = new ModelAttemptFailure(
                error.Message,
                "text-redaction",
                error.Retryable,
                false
            );
        }
        catch (ModelAttemptFailure error) when (error.Platform is not null || error.BeforeSend)
        {
            failure = error;
        }
        catch (Exception) when (!attemptPrepared)
        {
            // Serialization and local attempt callbacks are not provider failures.
            throw;
        }
        catch (ModelPreparationException error)
        {
            FoxwarmTraces.End(attemptSpan, "failed", nameof(ModelPreparationException));
            throw new ModelPreparationException(
                ConfiguredModelRequests.SafeReason(error.Message, leaf),
                error
            );
        }
        catch (UnsupportedResponsesFeatureException)
        {
            FoxwarmTraces.End(
                attemptSpan,
                "failed",
                nameof(UnsupportedResponsesFeatureException)
            );
            throw;
        }
        catch (LlmJournalPreparationException)
        {
            FoxwarmTraces.End(
                attemptSpan,
                "failed",
                nameof(LlmJournalPreparationException)
            );
            throw;
        }
        catch (Exception error)
        {
            failure = ClassifyFailure(error, leaf);
            FoxwarmTraces.End(attemptSpan, "failed", failure.Kind);
            var limitCode = sizeAware ? RequestSizeDiagnostics.LimitCode(error) : null;
            bodyLimit = sizeAware && failure.Cause is null
                && (failure.Status == "413" || limitCode is not null and not "too_many_images");
            requestCause = failure.RequestCause(error, bodyLimit);
            if (bodyLimit && (failure.Retryable || failure.Countable))
                failure = new ModelAttemptFailure(
                    failure.Message, failure.Kind, false, false, failure.Status
                );
            if (
                spec.Purpose == "compact-plan"
                || limitCode is not null
                || RequestSizeDiagnostics.IsSizeFailure(failure)
            )
            {
                sizeDiagnostic = RequestSizeDiagnostics.Breakdown(
                    instructions,
                    requestDefaults.Instructions,
                    requestDefaults.Tools,
                    run.History,
                    ProviderAudioParts.TokensPerSecondForProvider(leaf.ProviderType)
                );
                if (options.WireSize is { } wire)
                    sizeDiagnostic += RequestSizeDiagnostics.Details(
                        wire, imageBudget, spec.PlannerHistory, failure.Status, limitCode
                    );
            }
            await RecordFailedAttemptAsync(
                "failure",
                new JsonObject
                {
                    ["kind"] = failure.Kind,
                    ["message"] =
                        failure.Message + (sizeDiagnostic is null ? "" : "\n" + sizeDiagnostic),
                    ["retryable"] = failure.Retryable,
                    ["countable"] = failure.Countable,
                }
            ).ConfigureAwait(false);
        }
        finally
        {
            attemptSpan?.Dispose();
            if (!succeeded)
                result?.FinalizeHistory(null, hooks.Warning);
        }
        return (null, new FailedSend(
            failure, sizeDiagnostic, requestCause, bodyLimit, historyOverridden, imageBudget,
            send.PlanAccess, send.PlanOutput, options.CompactPrewarm
        ));
    }
}
