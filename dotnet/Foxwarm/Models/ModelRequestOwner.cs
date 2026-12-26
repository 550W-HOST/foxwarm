using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Telemetry;

namespace Foxwarm.Models;

internal sealed class ModelRequestOwner(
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

    internal Task<ChatResult> RequestAsync(
        string sessionId,
        HostModels catalog,
        string routeKey,
        string? rawEffort,
        string cacheKey,
        string turnId,
        IReadOnlyList<JsonObject> history,
        Func<ConcreteHostModel, CancellationToken, Task<string>> prompt,
        Func<ModelRetryEvent, Task<bool>>? retry,
        Action? beginAttempt,
        Action<string, ResponsesStreamProgress>? progress,
        Action<Exception>? warning,
        CancellationToken cancellationToken,
        ModelRequestScope scope = ModelRequestScope.LowLevel,
        Func<ConcreteHostModel, JsonArray>? definitions = null,
        Func<CancellationToken, Task<IReadOnlyList<JsonObject>?>>? prepareRetry = null,
        string journalPurpose = "low-level",
        int journalIteration = 0,
        Action<string>? journalRequestStarted = null
    ) =>
        RequestAsync(
            sessionId,
            Capture(catalog, routeKey, rawEffort),
            cacheKey,
            turnId,
            history,
            prompt,
            retry,
            beginAttempt,
            progress,
            warning,
            cancellationToken,
            scope,
            definitions,
            prepareRetry,
            journalPurpose,
            journalIteration,
            journalRequestStarted
        );

    internal Task<ChatResult> RequestAsync(
        string sessionId,
        CapturedRequest captured,
        string cacheKey,
        string turnId,
        IReadOnlyList<JsonObject> history,
        Func<ConcreteHostModel, CancellationToken, Task<string>> prompt,
        Func<ModelRetryEvent, Task<bool>>? retry,
        Action? beginAttempt,
        Action<string, ResponsesStreamProgress>? progress,
        Action<Exception>? warning,
        CancellationToken cancellationToken,
        ModelRequestScope scope = ModelRequestScope.LowLevel,
        Func<ConcreteHostModel, JsonArray>? definitions = null,
        Func<CancellationToken, Task<IReadOnlyList<JsonObject>?>>? prepareRetry = null,
        string journalPurpose = "low-level",
        int journalIteration = 0,
        Action<string>? journalRequestStarted = null,
        int maxAttempts = DefaultMaxAttempts
    ) =>
        RequestAsync(
            sessionId,
            captured,
            cacheKey,
            turnId,
            RequestHistory.FromMutable(history),
            prompt,
            retry,
            beginAttempt,
            progress,
            warning,
            cancellationToken,
            scope,
            definitions,
            prepareRetry is null
                ? null
                : async token =>
                    await prepareRetry(token) is { } updated
                        ? RequestHistory.FromMutable(updated)
                        : null,
            journalPurpose,
            journalIteration,
            journalRequestStarted,
            maxAttempts: maxAttempts
        );

    internal async Task<ChatResult> RequestAsync(
        string sessionId,
        CapturedRequest captured,
        string cacheKey,
        string turnId,
        RequestHistory history,
        Func<ConcreteHostModel, CancellationToken, Task<string>> prompt,
        Func<ModelRetryEvent, Task<bool>>? retry,
        Action? beginAttempt,
        Action<string, ResponsesStreamProgress>? progress,
        Action<Exception>? warning,
        CancellationToken cancellationToken,
        ModelRequestScope scope = ModelRequestScope.LowLevel,
        Func<ConcreteHostModel, JsonArray>? definitions = null,
        Func<CancellationToken, Task<RequestHistory?>>? prepareRetry = null,
        string journalPurpose = "low-level",
        int journalIteration = 0,
        Action<string>? journalRequestStarted = null,
        Func<CapturedRequest?>? recaptureSelection = null,
        Func<
            ConcreteHostModel,
            string,
            bool,
            CancellationToken,
            Task<RequestHistory?>
        >? adoptSelection = null,
        Func<JsonObject, bool, Task<JsonObject>>? commitAssistantSegment = null,
        int maxAttempts = DefaultMaxAttempts,
        SessionHistory? fullActiveHistory = null,
        CompactPlannerHistory? plannerHistory = null,
        SessionSteering? steering = null,
        Func<bool>? steeringSettingsUnchanged = null,
        Func<ChatResult, bool>? steeringNeedsSafePoint = null,
        RetryBackoffWake? retryWake = null,
        Func<ConcreteHostModel, (string Effort, string? Baseline)>? fastThreadEffort = null
    )
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxAttempts, 1);
        var catalog = captured.Catalog;
        var route = captured.Route;
        var request = captured.Routing;
        var rawEffort = captured.RawEffort;
        long? requestStarted = null;
        string? journalRequestId = null;
        var journalAttempt = 0;
        Task manifestCompletion = Task.CompletedTask;
        var interaction = diagnostics?.Begin(journalIteration);
        bool? redactionRequired = null;
        // Targets this request's local policies refused: never retried, not counted against
        // their route health, passed over like ineligible ones.
        var refused = new HashSet<string>(StringComparer.Ordinal);
        // The latest refusal, which ends the request if no admissible target is left.
        ModelRetryEvent? lastRefusal = null;
        // The ChatGPT token OpenAI rejected; the request is resent once with a new one.
        Foxwarm.ChatGpt.ChatGptAccess? rejectedAccess = null;
        // The attempt in progress was reported to Overview (counted, and a flight when watched);
        // its end is reported once. Attempts that never reached the prepared stage aren't.
        var overviewOpen = false;
        long overviewFlight = 0;
        void OverviewEnded(
            string outcome,
            string? status = null,
            string? errorKind = null,
            bool retry = false,
            bool cooldown = false
        )
        {
            if (!overviewOpen)
                return;
            overviewOpen = false;
            Overview!.ModelAttemptEnded(overviewFlight, outcome, status, errorKind, retry, cooldown);
            overviewFlight = 0;
        }
        try
        {
            for (var attempt = 1; attempt <= maxAttempts; attempt++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var explicitSelectionChanged = false;
                if (
                    attempt > 1
                    && scope == ModelRequestScope.Canonical
                    && recaptureSelection?.Invoke() is { } next
                )
                {
                    captured = next;
                    catalog = next.Catalog;
                    route = next.Route;
                    request = next.Routing;
                    rawEffort = next.RawEffort;
                    explicitSelectionChanged = true;
                    interaction = diagnostics?.Begin(journalIteration);
                    requestStarted = null;
                    // The replaced request is over: its start data goes.
                    EndJournalRequest(journal, journalRequestId);
                    journalRequestId = null;
                    journalAttempt = 0;
                }
                if (explicitSelectionChanged)
                {
                    redactionRequired = null;
                    refused.Clear();
                    lastRefusal = null;
                }
                // Route health is shared by every Session. When a failover route's primary
                // target redacts, every request on it admits only redacting targets from its
                // first attempt, so a cooling primary never starts a request on a plain one.
                if (
                    redactionRequired is null
                    && request is { Strategy: "failover" }
                    && Redacts(catalog, request.Targets[0])
                )
                    redactionRequired = true;
                var redactingCatalog = catalog;
                Func<string, bool>? redacting =
                    redactionRequired == true ? target => Redacts(redactingCatalog, target) : null;
                Func<string, bool>? eligible =
                    refused.Count == 0
                        ? redacting
                        : target => !refused.Contains(target) && redacting?.Invoke(target) != false;
                var selection = request is null
                    ? null
                    : routing.Select(request, cacheKey, eligible);
                var leaf =
                    selection is null ? route
                    : catalog.Contains(selection.TargetKey) ? catalog.Resolve(selection.TargetKey)
                    : throw new ModelPreparationException(
                        "Virtual target is missing from the captured catalog."
                    );
                if (leaf.IsVirtual)
                    throw new ModelPreparationException("Virtual targets must be concrete models.");
                // A request that started on a redacting model never fails over to one that
                // would receive its originals.
                redactionRequired ??=
                    leaf.Configuration["textRedaction"] is JsonObject started
                    && TextRedactionOptions.FromResolved(started) is not null;
                // Selection falls back to an ineligible target when nothing else is left (route
                // health can also change between the refusal and this selection): a refused
                // target is never tried again, the request ends with its refusal.
                if (refused.Contains(leaf.Key) && lastRefusal is { } ended)
                    throw new ModelRequestException(
                        ended.Platform is not null
                            ? ended.Reason
                            : $"API request failed after {ended.Attempt} attempts: {ended.Reason}",
                        ended with { NextAttempt = null, DelayMs = null, Final = true },
                        scope
                    );
                if (redactionRequired == true && !Redacts(catalog, leaf.Key))
                    throw new ModelPreparationException(
                        string.Format(RedactionFailoverRefused, leaf.Key)
                    );
                var thread =
                    scope == ModelRequestScope.Canonical && journalPurpose == "normal-turn"
                        ? threads.Begin(leaf, sessionId, cacheKey)
                        : null;
                leaf.RequireSecrets();
                var fast = fastThreadEffort?.Invoke(leaf);
                var fastEffort = fast?.Effort;
                var baseline = fast?.Baseline ?? rawEffort;
                var effort =
                    baseline is not null && leaf.AllowedEfforts.Contains(baseline)
                        ? baseline
                        : fastEffort ?? leaf.DefaultEffort!;
                if (scope == ModelRequestScope.Canonical && adoptSelection is not null)
                {
                    var updated = await adoptSelection(
                        leaf,
                        effort,
                        attempt > 1 && !explicitSelectionChanged && request is not null,
                        cancellationToken
                    );
                    cancellationToken.ThrowIfCancellationRequested();
                    if (updated is not null)
                    {
                        history = updated;
                        interaction = diagnostics?.Begin(journalIteration);
                        // An adoption notice refreshes journal input, but the same
                        // response still includes elapsed retries and failover.
                        // The replaced request is over: its start data goes.
                        EndJournalRequest(journal, journalRequestId);
                        journalRequestId = null;
                        journalAttempt = 0;
                    }
                }
                // Local canonical/snapshot/cache/plan preparation is deliberately outside provider retry handling.
                var instructions = await prompt(leaf, cancellationToken);
                cancellationToken.ThrowIfCancellationRequested();
                var providerCache = ProviderPromptCache.Resolve(
                    leaf.ProviderType,
                    sessionId,
                    cacheKey,
                    scope
                );
                var requestDefaults = definitions is null
                    ? defaults
                    : defaults with
                    {
                        Tools = definitions(leaf),
                    };
                if (
                    plannerHistory?.NeedsShorterInput(leaf, instructions, requestDefaults.Tools)
                    == true
                )
                {
                    history = plannerHistory.OmitTail();
                    // This attempt may have selected a smaller failover leaf.
                    EndJournalRequest(journal, journalRequestId);
                    journalRequestId = null;
                    journalAttempt = 0;
                }
                if (secrets is not null)
                {
                    // Stage S runs before the journal manifest, text redaction and serialization.
                    var masked = Foxwarm.Secrets.SecretRequestStage.Apply(
                        secrets,
                        instructions,
                        requestDefaults.Tools,
                        history,
                        sessionId.Length == 0 ? null : sessionId
                    );
                    instructions = masked.Instructions;
                    history = masked.History;
                    if (!ReferenceEquals(masked.Tools, requestDefaults.Tools))
                        requestDefaults = requestDefaults with { Tools = masked.Tools };
                }
                ModelAttemptFailure? accessFailure = null;
                Foxwarm.ChatGpt.ChatGptAccess? planAccess = null;
                var planOutput = false;
                if (leaf.UsesChatGptPlan)
                    try
                    {
                        var account = catalog.ChatGpt ?? throw Foxwarm.ChatGpt.ChatGptAccount.SignInAgain();
                        planAccess = rejectedAccess is null
                            ? await account.AccessAsync(cancellationToken).ConfigureAwait(false)
                            : await account.ReplaceAsync(rejectedAccess, cancellationToken).ConfigureAwait(false);
                        leaf = leaf with { Token = planAccess.Token };
                    }
                    catch (Exception error)
                        when (error is Foxwarm.ChatGpt.ChatGptException or HttpRequestException)
                    {
                        accessFailure = Foxwarm.ChatGpt.ChatGptFailures.Access(error);
                    }
                var options = ConfiguredModelRequests.Plan(
                    leaf,
                    requestDefaults,
                    effort,
                    instructions,
                    providerCache,
                    turnId,
                    journalPurpose
                );
                if (MessageEffort.Applies(options))
                {
                    var records = fullActiveHistory is null
                        ? history.Messages.Select(EffortChangeRecord.Read)
                        : fullActiveHistory.Select(EffortChangeRecord.Read);
                    options = options with
                    {
                        HistoryBaseEffort = MessageEffort.BaseEffort(records, leaf.Key) ?? effort,
                    };
                }
                // Attribution of the finished response, like its model; never request input.
                var responseEffort = fastEffort ?? MessageEffort.Response(
                    options,
                    history.Messages,
                    leaf.ProviderType == "anthropic"
                );
                var redactionStats = options.TextRedaction is null
                    ? null
                    : new TextRedactionStats();
                if (leaf.IsPlatform && catalog.PlatformBudget is { } budget)
                {
                    // Observe terminal wire usage before conversion, local validation and cancellation:
                    // even a failed or empty response can have billed tokens. One debit per attempt.
                    var settled = false;
                    options = options with { ReportPlatformUsage = raw =>
                    {
                        if (settled) return;
                        settled = true;
                        var usage = ResponsesCanonicalConverter.ResponseUsage(raw);
                        var priced = ModelUsageCost.Complete(leaf, new ChatResult(null, usage));
                        if (SessionWait.Number(priced?["cost"]) is { } cost) budget.Settle((decimal)cost);
                    } };
                }
                options = options with
                {
                    FastThreadEffort = fastEffort,
                    MessageThread = thread,
                    Images = images,
                    TextRedactorSource = secrets is null ? null : secrets.TextRedactor,
                    TextRedactionStats = redactionStats,
                    Diagnostics = interaction?.StartAttempt(
                        leaf,
                        options,
                        attempt,
                        request is null ? null : route.Key
                    ),
                };
                if (journal is not null && journalRequestId is null)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    // Accepted manifests must remain available to a later prepared start/abort,
                    // even when Stop arrives before this early write reaches the writer.
                    var admission = await journal.EnqueueRequestAsync(
                        sessionId.Length == 0 ? null : sessionId,
                        journalPurpose,
                        journalIteration,
                        instructions,
                        requestDefaults.Tools ?? new JsonArray(),
                        RequestHistoryRepair.SelectAndRepair(history),
                        captured.RouteKey,
                        cacheKey
                    );
                    journalRequestId = admission.RequestId;
                    manifestCompletion = admission.Completion;
                    journalAttempt = 0;
                }
                var currentJournalRequestId = journalRequestId;
                var currentJournalAttempt = journal is null ? 0 : ++journalAttempt;
                // Rows name the model and API that this attempt actually calls, which is the
                // leaf except for an Images API request.
                var (attributedModel, attributedType) = ImageGenerationRequests.Attribution(
                    leaf,
                    journalPurpose
                );
                // Counts only, for the usage overview; never originals or placeholders.
                LlmRedactionRecord? Redaction(string? failureKind) =>
                    redactionStats is null
                        ? null
                        : LlmRedactionRecord.From(
                            redactionStats,
                            sessionId.Length == 0 ? null : sessionId,
                            journalPurpose,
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
                        || currentJournalRequestId is null
                        || Redaction(failureKind) is not { } record
                    )
                        return;
                    try
                    {
                        await journal
                            .AppendRedactionAsync(
                                currentJournalRequestId,
                                currentJournalAttempt,
                                record
                            )
                            .ConfigureAwait(false);
                    }
                    catch (Exception journalError)
                    {
                        warning?.Invoke(journalError);
                    }
                }
                if (journal is not null && currentJournalRequestId is not null)
                    journalRequestStarted?.Invoke(currentJournalRequestId);
                var attemptPrepared = false;
                Activity? attemptSpan = null;
                Activity? StartAttemptSpan(JsonNode payload, int number) =>
                    traces?.StartModel(
                        sessionId,
                        leaf,
                        attributedType,
                        route.Key,
                        journalPurpose,
                        number,
                        payload,
                        currentJournalRequestId,
                        currentJournalRequestId is null ? null : currentJournalAttempt
                    );
                async Task RecordFailedAttemptAsync(string outcome, JsonObject error)
                {
                    if (!attemptPrepared)
                        return;
                    if (journal is not null && currentJournalRequestId is not null)
                        try
                        {
                            await journal
                                .AppendAttemptResultAsync(
                                    currentJournalRequestId,
                                    currentJournalAttempt,
                                    outcome,
                                    null,
                                    error
                                )
                                .ConfigureAwait(false);
                        }
                        catch (Exception journalError)
                        {
                            warning?.Invoke(journalError);
                        }
                    if (redactionStats is { Completed: true })
                        await RecordRedactionAsync(null).ConfigureAwait(false);
                }
                options = options with
                {
                    CommitAssistantSegment =
                        scope == ModelRequestScope.Canonical && commitAssistantSegment is not null
                            ? async (message, deliver) =>
                            {
                                var meta = message["__meta"]!.AsObject();
                                if (currentJournalRequestId is not null)
                                    meta["llmRequestId"] = currentJournalRequestId;
                                meta["llmAttempt"] = currentJournalAttempt;
                                meta["modelId"] = leaf.Key;
                                if (responseEffort is null)
                                    meta.Remove("effort");
                                else
                                    meta["effort"] = responseEffort;
                                if (request is not null)
                                    meta["virtualModelKey"] = route.Key;
                                return await commitAssistantSegment(message, deliver)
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
                            beginAttempt?.Invoke();
                        if (!overviewOpen && Overview is { } overview)
                        {
                            overviewOpen = true;
                            overviewFlight = overview.ModelAttemptStarted(
                                sessionId,
                                journalPurpose,
                                captured.RouteKey,
                                request is null ? null : route.Key,
                                leaf.Key,
                                leaf.ProviderKey,
                                attempt
                            );
                        }
                        if (journal is not null && currentJournalRequestId is not null)
                            await JournalAttemptStartAsync(
                                    journal,
                                    currentJournalRequestId,
                                    currentJournalAttempt,
                                    attributedModel,
                                    request is null ? null : route.Key,
                                    attributedType,
                                    payload,
                                    instructions,
                                    manifestCompletion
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
                        .GetElapsedTime(requestStarted ?? Stopwatch.GetTimestamp())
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
                        if (currentJournalRequestId is not null)
                        {
                            meta["llmRequestId"] = currentJournalRequestId;
                            meta["llmAttempt"] = currentJournalAttempt;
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
                    if (journal is not null && currentJournalRequestId is not null)
                    {
                        result = result with
                        {
                            JournalRequestId = currentJournalRequestId,
                            JournalAttempt = currentJournalAttempt,
                        };
                        try
                        {
                            await journal
                                .AppendChatResultAsync(
                                    currentJournalRequestId,
                                    currentJournalAttempt,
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
                            warning?.Invoke(journalError);
                        }
                    }
                    traces?.CompleteModel(attemptSpan, result);
                    FoxwarmTraces.End(attemptSpan, "completed");
                    attemptSpan?.Dispose();
                    attemptSpan = null;
                    return result;
                }
                if (
                    steering is { CanSteer: true }
                    && steeringSettingsUnchanged is not null
                    && steeringNeedsSafePoint is not null
                    && scope == ModelRequestScope.Canonical
                    && journalPurpose == "normal-turn"
                    && leaf.ProviderType == "openai-ws"
                    && leaf.WsSettings.Steering
                    && journal is not null
                    && currentJournalRequestId is not null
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
                                    sessionId
                                )
                                .History;
                    options = options with
                    {
                        Steering = new(
                            steering,
                            steeringSettingsUnchanged,
                            steeringNeedsSafePoint,
                            messages =>
                                ConcreteRequestHistory.Prepare(
                                    Mask(RequestHistory.FromMutable(messages)).Messages,
                                    leaf.Key,
                                    options.HistoryCompatibility
                                ),
                            () => currentJournalRequestId!,
                            async (parent, batch, semanticContext, childRedaction) =>
                            {
                                var parentId = currentJournalRequestId!;
                                var parentAttempt = currentJournalAttempt;
                                parent = await SettleAsync(parent);
                                redactionStats = childRedaction;
                                // Never append a second result to the finished parent if the local transition fails.
                                attemptPrepared = false;
                                try
                                {
                                    await steering.CommitAsync(parent, batch, leaf.Key);
                                    var added = parent.CommittedSegments.ToList();
                                    if (parent.AssistantMessage is not null)
                                        added.Add(parent.AssistantMessage);
                                    added.AddRange(batch.Messages);
                                    history = history.WithContext(
                                        Mask(RequestHistory.FromMutable(added)).Messages
                                    );
                                    var child = await journal.EnqueueRequestAsync(
                                        sessionId,
                                        journalPurpose,
                                        ++journalIteration,
                                        instructions,
                                        requestDefaults.Tools ?? new JsonArray(),
                                        RequestHistoryRepair.SelectAndRepair(history),
                                        captured.RouteKey,
                                        cacheKey
                                    );
                                    EndJournalRequest(journal, parentId);
                                    currentJournalRequestId = journalRequestId = child.RequestId;
                                    currentJournalAttempt = journalAttempt = 1;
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
                                    requestStarted = Stopwatch.GetTimestamp();
                                    journalRequestStarted?.Invoke(child.RequestId);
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
                var prepared = ConcreteRequestHistory.PrepareRequest(
                    history.Messages,
                    leaf.Key,
                    options.HistoryCompatibility,
                    websocket: leaf.ProviderType == "openai-ws"
                );
                var sizeAware = scope != ModelRequestScope.LowLevel && leaf.ProviderType != "anthropic";
                if (sizeAware)
                    options = options with { WireSize = new() };
                var historyOverridden = sizeAware && options.ExtraFields?.ContainsKey(
                    leaf.ProviderType == "openai-completions" ? "messages" : "input"
                ) == true;
                var imageBudget = sizeAware && images is not null && !historyOverridden
                    ? new Foxwarm.Images.ImageRequestBudget(
                        leaf.MaxRequestImageBytes,
                        leaf.MaxRequestImages,
                        plannerHistory?.OmitImages == true
                    )
                    : null;
                if (images is not null)
                {
                    try
                    {
                        prepared = await images.HydrateAsync(
                            prepared,
                            leaf.ProviderType == "openai-completions" ? "completions"
                                : leaf.ProviderType is "openai" or "openai-responses" or "openai-ws"
                                    ? "responses"
                                : "anthropic",
                            outputFormat: leaf.ProviderImageOutputFormat,
                            token: cancellationToken,
                            concreteModelId: leaf.Key,
                            compatibility: options.HistoryCompatibility,
                            imageInput: leaf.ImageInput,
                            audioInput: leaf.AudioInput,
                            imageBudget: imageBudget,
                            compactPlan: plannerHistory is not null
                        );
                    }
                    catch (Foxwarm.Images.ImageInputException error)
                    {
                        throw new ModelPreparationException(error.Message, error);
                    }
                }
                var firstOutput = false;
                var service = ConfiguredModelRequests.CreatePreparedService(
                    http,
                    leaf,
                    options,
                    providerCache,
                    egress,
                    // Only a watched attempt reports its first output: the first text, reasoning
                    // or tool call, not an empty output item.
                    Observe(progress is null || Overview is not { Active: true } feed
                        ? progress
                        : (id, value) =>
                        {
                            if (
                                !firstOutput
                                && overviewFlight != 0
                                && (
                                    value.Text.Length > 0
                                    || value.Reasoning.Length > 0
                                    || value.ToolCalls.Count > 0
                                )
                            )
                            {
                                firstOutput = true;
                                feed.ModelFirstToken(overviewFlight);
                            }
                            progress(id, value);
                        }),
                    websockets,
                    scope
                );
                cancellationToken.ThrowIfCancellationRequested();
                Action<string, ResponsesStreamProgress>? Observe(
                    Action<string, ResponsesStreamProgress>? next
                ) =>
                    planAccess is null
                        ? next
                        : (id, value) =>
                        {
                            planOutput |=
                                value.Text.Length > 0
                                || value.Reasoning.Length > 0
                                || value.ToolCalls.Count > 0;
                            next?.Invoke(id, value);
                        };
                ModelAttemptFailure failure;
                string? sizeDiagnostic = null;
                string? requestCause = null;
                var bodyLimit = false;
                ChatResult? result = null;
                var succeeded = false;
                try
                {
                    if (accessFailure is not null)
                        throw accessFailure;
                    if (leaf.IsPlatform)
                        await (catalog.PlatformBudget ?? throw new ModelPreparationException("Platform model budget is unavailable."))
                            .AdmitAsync(cancellationToken).ConfigureAwait(false);
                    requestStarted ??= Stopwatch.GetTimestamp();
                    try
                    {
                        result = await service.ChatAsync(sessionId, prepared, cancellationToken);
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
                    OverviewEnded("ok");
                    succeeded = true;
                    return result;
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
                    failure = error switch
                    {
                        ModelAttemptFailure known => known,
                        OpenAiResponsesTerminalException { TerminalKind: "response.incomplete" } incomplete =>
                            new ModelAttemptFailure(error.Message, "request-error", true, true)
                            {
                                Stop = SessionWait.Text((incomplete.Details?["incomplete_details"] as JsonObject)?["reason"]) switch
                                {
                                    "max_output_tokens" => ModelStop.MaxTokens,
                                    "content_filter" => ModelStop.Refusal,
                                    _ => null,
                                },
                            },
                        ResponsesHttpException response => ModelAttemptFailure.Http(
                            (int)response.StatusCode!,
                            response.ClassificationBody
                        ),
                        OperationCanceledException or TimeoutException => new ModelAttemptFailure(
                            "Configured provider request timed out.",
                            "request-error",
                            true,
                            true
                        ),
                        // A blocked address stays blocked: no retry, and the reason is kept.
                        _ when Foxwarm.Net.EgressDeniedException.Find(error) is { } denied =>
                            ModelAttemptFailure.Refused(denied),
                        _ when Foxwarm.Net.EgressCertificateException.Find(error) is { } chain =>
                            new ModelAttemptFailure(chain.Message, "request-error", true, true),
                        _ => new ModelAttemptFailure(error.Message, "request-error", true, true),
                    };
                    if (leaf.UsesChatGptPlan)
                        failure = Foxwarm.ChatGpt.ChatGptFailures.Classify(error, failure);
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
                        journalPurpose == "compact-plan"
                        || limitCode is not null
                        || RequestSizeDiagnostics.IsSizeFailure(failure)
                    )
                    {
                        sizeDiagnostic = RequestSizeDiagnostics.Breakdown(
                            instructions,
                            requestDefaults.Instructions,
                            requestDefaults.Tools,
                            history,
                            ProviderAudioParts.TokensPerSecondForProvider(leaf.ProviderType)
                        );
                        if (options.WireSize is { } wire)
                            sizeDiagnostic += RequestSizeDiagnostics.Details(
                                wire, imageBudget, plannerHistory, failure.Status, limitCode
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
                        result?.FinalizeHistory(null, warning);
                }
                cancellationToken.ThrowIfCancellationRequested();
                if (
                    plannerHistory is not null
                    && !historyOverridden
                    && failure.Cause is null
                    && failure.Kind != "text-redaction"
                    && (
                        plannerHistory.IncludesTail
                            && (bodyLimit || RequestSizeDiagnostics.IsSizeFailure(failure))
                        || bodyLimit && imageBudget is { LabelsOnly: false, HasImages: true }
                    )
                )
                {
                    // Preserve the route and redaction requirement. The rejected input is already
                    // journaled. Dropping the tail alone could bring older images back into view.
                    history = plannerHistory.OmitTail(omitImages: bodyLimit);
                    EndJournalRequest(journal, journalRequestId);
                    journalRequestId = null;
                    journalAttempt = 0;
                    if (attempt == maxAttempts)
                        maxAttempts++;
                    OverviewEnded("error", failure.Status, failure.Kind, retry: true);
                    continue;
                }
                if (planAccess is not null && failure.Cause == "authentication")
                {
                    var first = rejectedAccess is null;
                    rejectedAccess ??= planAccess;
                    if (first && !planOutput)
                    {
                        if (attempt == maxAttempts)
                            maxAttempts++;
                        OverviewEnded("error", failure.Status, failure.Kind, retry: true);
                        continue;
                    }
                    if (first)
                        // Part of the reply is already out: an interrupted stream, whose ordinary
                        // retry settles it first and then uses the renewed token.
                        failure = new ModelAttemptFailure(
                            failure.Message, failure.Kind, true, true, failure.Status
                        );
                    else
                    {
                        catalog.ChatGpt?.MarkDisconnected(planAccess);
                        failure = new ModelAttemptFailure(
                            failure.Message, failure.Kind, false, false, failure.Status,
                            cause: Foxwarm.ChatGpt.ChatGptFailures.SignIn
                        );
                    }
                }
                // Key, access and model-ID rejections do not improve by repeating the same
                // target. A failover route moves to its next target; otherwise the turn ends.
                var cause =
                    failure.Cause == "authentication" && leaf.Token.Length == 0
                        ? "missing-api-key"
                        : failure.Cause;
                var routed =
                    !options.CompactPrewarm && failure.Countable && request is not null && selection is not null
                        ? routing.Failed(request, selection, cause is not null)
                        : null;
                var terminalTarget = routed?.Terminal == true;
                // With only ineligible alternatives left, the next selection is this same
                // target again; a configuration cause then ends the request as it does for a
                // single model.
                var failsOver =
                    routed is { Terminal: false, EnteredCooldown: true }
                    && (
                        eligible is null
                        || routing.Select(request!, cacheKey, eligible).TargetKey
                            != selection!.TargetKey
                    );
                // A refused target is final for this request; a failover route moves on to
                // another eligible target without waiting.
                if (failure.PolicyRefusal)
                {
                    refused.Add(leaf.Key);
                    if (failure.Platform is not null && request is not null)
                        refused.UnionWith(request.Targets.Where(target => catalog.Resolve(target).IsPlatform));
                    // The redaction requirement as this leaf settled it, not as it stood
                    // before selection: an alternative must satisfy both conditions.
                    var requireRedaction = redactionRequired == true;
                    var refusalCatalog = catalog;
                    bool Admissible(string target) =>
                        !refused.Contains(target) && (!requireRedaction || Redacts(refusalCatalog, target));
                    failsOver =
                        request is not null
                        && routing.Select(request, cacheKey, Admissible) is { } alternative
                        && Admissible(alternative.TargetKey);
                }
                var final =
                    failure.PolicyRefusal ? !failsOver || attempt == maxAttempts
                    : !failure.Retryable
                    || terminalTarget
                    || attempt == maxAttempts
                    || cause is not null && !failsOver;
                OverviewEnded(
                    "error",
                    failure.Status,
                    failure.Kind,
                    retry: !final,
                    cooldown: routed?.EnteredCooldown == true
                );
                var reason = failure.Platform is not null
                    ? failure.Message
                    : ModelAttemptFailure.Summary(
                        ConfiguredModelRequests.SafeReason(failure.Message, leaf)
                    ) + (sizeDiagnostic is null ? "" : "\n" + sizeDiagnostic);
                var explanation = cause is null
                    ? null
                    : ModelAttemptFailure.ConfigurationExplanation(cause, leaf);
                var retryDelay = final || failure.PolicyRefusal
                    ? 0
                    : RetryDelay(
                        attempt,
                        retryIntervals?.Invoke(captured.RouteKey) ?? route.RetryIntervalsMs
                    );
                // Armed before the notice, so Retry now also ends a wait that hasn't started yet.
                using var backoff = final ? null : retryWake?.Arm(cancellationToken);
                var value = new ModelRetryEvent(
                    attempt,
                    maxAttempts,
                    failure.Kind,
                    reason,
                    leaf.Key,
                    request is null ? null : route.Key,
                    failure.Status,
                    final ? null : attempt + 1,
                    final ? null : retryDelay,
                    final,
                    cause ?? requestCause,
                    explanation,
                    backoff?.Id,
                    failure.Platform is { } platform
                        ? platform with { HasOwnModels = catalog.All.Any(m => !m.IsVirtual && !m.IsPlatform) }
                        : null,
                    Host: requestCause == "connection-failed" && !leaf.IsPlatform ? leaf.BaseUri.Authority : null
                );
                if (failure.PolicyRefusal)
                    lastRefusal = value;
                var delivered = false;
                if (retry is not null)
                {
                    try
                    {
                        delivered = await retry(value);
                    }
                    catch (Exception error)
                    {
                        try
                        {
                            warning?.Invoke(error);
                        }
                        catch { }
                    }
                }
                // Notice/channel delivery can yield to Stop or Run queued after the failed attempt.
                cancellationToken.ThrowIfCancellationRequested();
                if (final)
                    throw new ModelRequestException(
                        value.UserMessage()
                            ?? $"API request failed after {attempt} attempts: {reason}",
                        value,
                        scope
                    )
                    {
                        TerminalNoticeDelivered = delivered,
                        Stop = failure.Stop,
                    };
                try
                {
                    // Yield, so Retry now's caller never runs the next attempt inline.
                    await (delay ?? Task.Delay)(retryDelay, backoff?.Token ?? cancellationToken)
                        .ConfigureAwait(ConfigureAwaitOptions.ForceYielding);
                }
                catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                {
                    // Retry now ended the backoff.
                }
                backoff?.Dispose();
                cancellationToken.ThrowIfCancellationRequested();
                // Semantic owner preparation is awaited outside provider failure/health handling.
                if (scope == ModelRequestScope.Canonical && prepareRetry is not null)
                {
                    var updated = await prepareRetry(cancellationToken);
                    cancellationToken.ThrowIfCancellationRequested();
                    if (updated is not null)
                    {
                        history = updated;
                        interaction = diagnostics?.Begin(journalIteration);
                        requestStarted = null;
                        // The replaced request is over: its start data goes.
                        EndJournalRequest(journal, journalRequestId);
                        journalRequestId = null;
                        journalAttempt = 0;
                    }
                }
            }
            throw new InvalidOperationException("Unreachable attempt limit.");
        }
        catch (Exception preparationOrRequestError)
        {
            OverviewEnded(
                preparationOrRequestError is OperationCanceledException ? "abort" : "error"
            );
            if (interaction is not null)
                await interaction.MoveToErrorAsync().ConfigureAwait(false);
            // Local preparation can fail before the accepted manifest settles. Resolve it before returning.
            try
            {
                await manifestCompletion.ConfigureAwait(false);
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
            EndJournalRequest(journal, journalRequestId);
        }
    }

    private static void EndJournalRequest(ILlmJournalStore? journal, string? requestId)
    {
        if (journal is not null && requestId is not null)
            journal.EndRequest(requestId);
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
