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
        internal Func<int?, CancellationToken, Task<RequestHistory?>>? RecoverContext { get; init; }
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
                // A steered child may have changed both the retry input and the timing origin.
                run.History = send.History;
                run.StartedAt = send.StartedAt;
                var (failed, retryImmediately) = ResolveFailure(run, send, outcome.Failure);
                var failure = failed.Failure;
                if (failed.ContextRejected && !send.HasOutput
                    && hooks.Turn?.RecoverContext is { } recover)
                {
                    var available = RequestSizeDiagnostics.ReportedLimit(failure.Message)
                        - CompactCandidateBuilder.Tokens(send.Instructions)
                        - CompactCandidateBuilder.Tokens(send.Defaults.Tools?.ToJsonText() ?? "");
                    if (await recover(available, cancellationToken) is { } recovered)
                    {
                        run.RefreshAfterRetry(recovered);
                        retryImmediately = true;
                    }
                }
                if (retryImmediately)
                {
                    if (attempt == run.Limit)
                        run.Limit++;
                    overview.End("error", failure.Status, failure.Kind, retry: true);
                    continue;
                }
                var decision = DecideRetry(run, send, failure);
                overview.End("error", failure.Status, failure.Kind, !decision.Final, decision.Cooldown);
                await NotifyWaitAndRefreshAsync(run, send, failed, decision, cancellationToken);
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
}
