using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Telemetry;

namespace Foxwarm.Models;

internal sealed partial class ModelRequestOwner(
    HttpClient http,
    ResponsesClientOptions defaults,
    ModelRouting routing,
    // The runtime's egress policy for HTTP model requests; file mode passes
    // EgressPolicy.Unguarded. The WebSocket transport carries the same runtime's policy.
    Foxwarm.Net.EgressPolicy egress,
    Func<int, CancellationToken, Task>? delay = null,
    ResponsesWsTransport? websockets = null,
    Foxwarm.Images.ImageBlobStore? images = null,
    ILlmJournalStore? journal = null,
    ModelInteractionDiagnostics? diagnostics = null,
    Func<string, IReadOnlyList<int>>? retryIntervals = null,
    Foxwarm.Secrets.InstanceSecrets? secrets = null,
    FoxwarmTraces? traces = null,
    AnthropicThreadAvailability? threadAvailability = null
)
{
    private readonly AnthropicMessageThreads threads = new(
        threadAvailability ?? new(),
        defaults.Clock
    );

    internal const int DefaultMaxAttempts = 6;

    /// <summary>Reports each attempt to System › Overview; null outside a Main server.</summary>
    internal Foxwarm.Overview.OverviewFeed? Overview { get; init; }

    internal const string RedactionFailoverRefused =
        "Can't fail over to {0}: this request started on a model that uses text redaction, and {0} doesn't. Nothing was sent to {0}.";

    private static bool Redacts(HostModels catalog, string key) =>
        catalog.Contains(key)
        && catalog.Resolve(key).Configuration["textRedaction"] is JsonObject settings
        && TextRedactionOptions.FromResolved(settings) is not null;

    internal static int RetryDelay(int failedAttempt, IReadOnlyList<int>? intervals = null)
    {
        var delays = intervals ?? HostModels.DefaultRetryIntervalsMs;
        return delays[Math.Clamp(failedAttempt - 1, 0, delays.Count - 1)];
    }

    internal sealed record CapturedRequest(
        HostModels Catalog,
        string RouteKey,
        string? RawEffort,
        ConcreteHostModel Route,
        ModelRouting.Request? Routing
    )
    {
        internal bool RequireWebSearch { get; init; }
    }

    internal CapturedRequest Capture(HostModels catalog, string routeKey, string? rawEffort)
    {
        if (rawEffort is not null && !HostModels.Efforts.Contains(rawEffort))
            throw new ModelPreparationException("Invalid requested model effort.");
        routeKey = catalog.Contains(routeKey) ? routeKey : catalog.DefaultKey;
        var route = catalog.Resolve(routeKey);
        var request = route.IsVirtual ? routing.Begin(route.Key, route) : null;
        if (request is null)
            routing.Clear(routeKey);
        return new(catalog, routeKey, rawEffort, route, request);
    }

    internal ConcreteHostModel ResolveConcrete(HostModels catalog, SessionSnapshot snapshot) =>
        ResolveConcrete(catalog, SessionWait.Text(snapshot.AuthorityEnvelope["model"]),
            SessionWait.Text(snapshot.AuthorityEnvelope["promptCacheKey"]) ?? snapshot.Id);

    internal ConcreteHostModel ResolveConcrete(HostModels catalog, string? key, string cacheKey)
    {
        var route = catalog.Resolve(key);
        if (!route.IsVirtual)
            return route;
        var request = routing.Preview(route.Key, route);
        Func<string, bool>? eligible =
            request.Strategy == "failover" && Redacts(catalog, request.Targets[0])
                ? target => Redacts(catalog, target)
                : null;
        var selection = routing.Select(request, cacheKey, eligible);
        return catalog.Resolve(selection.TargetKey);
    }

    internal sealed class RequestSpec(
        string sessionId,
        CapturedRequest selection,
        string cacheKey,
        string turnId,
        RequestHistory history,
        Func<ConcreteHostModel, CancellationToken, Task<string>> prompt,
        ModelRequestScope scope,
        string purpose
    )
    {
        internal string SessionId { get; } = sessionId;
        internal CapturedRequest Selection { get; } = selection;
        internal string CacheKey { get; } = cacheKey;
        internal string TurnId { get; } = turnId;
        internal RequestHistory History { get; } = history;
        internal Func<ConcreteHostModel, CancellationToken, Task<string>> Prompt { get; } = prompt;
        internal ModelRequestScope Scope { get; } = scope;
        internal string Purpose { get; } = purpose;
        internal int Iteration { get; init; }
        internal int MaxAttempts { get; init; } = DefaultMaxAttempts;
        internal Func<ConcreteHostModel, JsonArray>? Definitions { get; init; }
        internal SessionHistory? FullActiveHistory { get; init; }
        internal CompactPlannerHistory? PlannerHistory { get; init; }
        internal Func<ConcreteHostModel, (string Effort, string? Baseline)>? FastThreadEffort { get; init; }
    }

    internal sealed class RequestHooks
    {
        internal Func<ModelRetryEvent, Task<bool>>? Retry { get; init; }
        internal Action? BeginAttempt { get; init; }
        internal Action<string, ResponsesStreamProgress>? Progress { get; init; }
        internal Action<Exception>? Warning { get; init; }
        internal Action<string>? JournalRequestStarted { get; init; }
        internal RetryBackoffWake? RetryWake { get; init; }
        internal TurnHooks? Turn { get; init; }
    }

    internal sealed class TurnHooks
    {
        internal Func<CancellationToken, Task<RequestHistory?>>? PrepareRetry { get; init; }
        internal Func<CapturedRequest?>? RecaptureSelection { get; init; }
        internal Func<ConcreteHostModel, string, bool, CancellationToken, Task<RequestHistory?>>? AdoptSelection { get; init; }
        internal Func<JsonObject, bool, Task<JsonObject>>? CommitAssistantSegment { get; init; }
        internal SessionSteering? Steering { get; init; }
        internal Func<bool>? SteeringSettingsUnchanged { get; init; }
        internal Func<ChatResult, bool>? SteeringNeedsSafePoint { get; init; }
    }

    internal async Task<ChatResult> RequestAsync(
        RequestSpec spec,
        RequestHooks hooks,
        CancellationToken cancellationToken
    )
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(spec.MaxAttempts, 1);
        var run = new RequestRun(spec, hooks, diagnostics, journal);
        var cursor = run.Cursor;
        AttemptOverview? active = null;
        try
        {
            for (var attempt = 1; attempt <= run.Limit; attempt++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var target = await SelectAndAdoptAsync(run, attempt, cancellationToken);
                var send = await PrepareSendAsync(run, target, attempt, cancellationToken);
                var overview = active = new AttemptOverview(Overview);
                var outcome = await ExecuteAsync(send, overview, cancellationToken);
                if (outcome.Result is { } result)
                    return result;

                cancellationToken.ThrowIfCancellationRequested();
                var failed = outcome.Failure;
                if (TryImmediateRecovery(run, failed, out var classified))
                {
                    if (attempt == run.Limit)
                        run.Limit++;
                    overview.End("error", failed.Failure.Status, failed.Failure.Kind, retry: true);
                    continue;
                }
                var decision = DecideRetry(run, send.Target, classified, attempt, failed.CompactPrewarm);
                overview.End("error", classified.Status, classified.Kind, !decision.Final, decision.Cooldown);
                await NotifyWaitAndRefreshAsync(
                    run, send.Target.Leaf, attempt, failed with { Failure = classified }, decision, cancellationToken
                );
            }
            throw new InvalidOperationException("Unreachable attempt limit.");
        }
        catch (Exception preparationOrRequestError)
        {
            active?.End(
                preparationOrRequestError is OperationCanceledException ? "abort" : "error"
            );
            if (run.Interaction is not null)
                await run.Interaction.MoveToErrorAsync().ConfigureAwait(false);
            // Local preparation can fail before the accepted manifest settles. Resolve it before returning.
            try
            {
                await cursor.Pending.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
                when (preparationOrRequestError is OperationCanceledException
                    && cancellationToken.IsCancellationRequested
                )
            {
                // Both failures describe this caller's cancellation; retain its cancellation outcome.
            }
            catch (Exception persistenceError)
                when (!ReferenceEquals(preparationOrRequestError, persistenceError))
            {
                throw new LlmJournalPreparationException(
                    "LLM request preparation and its pending journal write failed.",
                    new AggregateException(preparationOrRequestError, persistenceError)
                );
            }
            throw;
        }
        finally
        {
            // Success, final failure and abort all end the request here.
            cursor.End();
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
