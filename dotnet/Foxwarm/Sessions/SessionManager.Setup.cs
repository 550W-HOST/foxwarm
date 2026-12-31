using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private readonly SemaphoreSlim firstRunSession = new(1, 1);

    /// <summary>
    /// Creates the main Agent's default Session with the prepared welcome when first-run
    /// Setup installs a model configuration, or the first-run mode choice is made, on an
    /// installation without Sessions. A simple-mode choice gets the simple welcome, and a
    /// runtime without a master Node the hosted full-mode welcome.
    /// Returns the created Session ID, or null when the installation already has a
    /// Session or the default ID is reserved; existing Sessions are never changed.
    /// </summary>
    internal async Task<string?> EnsureFirstRunSessionAsync(string language, bool simple = false)
    {
        await firstRunSession.WaitAsync();
        try
        {
            var id = SessionIdentity.Build("main", "main");
            if (Catalog.Count() > 0 || await IdReservedAsync(id))
                return null;
            var text = await FirstRunWelcome.TextAsync(
                hostPaths?.ResourceRoot ?? AppContext.BaseDirectory,
                language,
                simple,
                Capabilities.MasterNode
            );
            // A simple-mode topic list shows names, so the welcome topic gets one until its first
            // message; the boundary row records it as provisional.
            var title = simple ? FirstRunWelcome.Title(language) : null;
            var owner = await CreateNamedAsync("main", "main", title, null);
            var opening = SystemRow(
                SessionBoundary.FirstRunOpening(owner.Id, owner.Entry.WithState(SessionBoundary.Placement), Clock.Zone)
            );
            if (title is not null)
                opening["__meta"] = new JsonObject { [SessionAutoTitle.ProvisionalNameKey] = title };
            await AppendOwnedRowsAsync(
                owner,
                [
                    opening,
                    new JsonObject
                    {
                        ["role"] = "model",
                        ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
                    },
                ]
            );
            return owner.Id;
        }
        finally
        {
            firstRunSession.Release();
        }
    }

    /// <summary>
    /// What saving a models YAML draft does to the default model: the old and new model with their
    /// prices, and how many Sessions and timers follow it to the new one. A Session or timer
    /// follows when it chose no model, or when the draft no longer has the one it chose.
    /// <c>changed</c> is false when the default resolves to the same model, or either side has none.
    /// </summary>
    internal async Task<JsonObject> DefaultModelImpactAsync(string raw)
    {
        var next = models.ConfigurationOwner!.ResolveDraft(raw).Catalog;
        HostModels current;
        try
        {
            current = await models.CaptureAsync();
        }
        catch (InvalidDataException)
        {
            // The saved file is broken, so no Session has a working default to move from.
            return new JsonObject { ["changed"] = false };
        }
        // Saving refuses a draft whose default is unknown, so it changes nothing.
        if (current.All.Count == 0 || next.All.Count == 0 || next.IgnoredDefaultModel is not null)
            return new JsonObject { ["changed"] = false };
        var from = current.Resolve(null);
        var to = next.Resolve(null);
        if (from.Key == to.Key)
            return new JsonObject { ["changed"] = false };
        bool Follows(string? model) =>
            (model is null || !next.Contains(model)) && current.Resolve(model).Key != to.Key;
        var timers = Timers.ModelSources();
        var (sessions, timerCount) = await Catalog.QueryAsync(() =>
        {
            var sessions = Catalog.ModelSelectionCounts().Where(row => Follows(row.Model)).Sum(row => row.Count);
            var timerCount = timers.Count(timer => timer.NewSession && Follows(timer.Model));
            // A timer that runs in an existing Session uses that Session's model.
            foreach (var batch in timers.Where(timer => !timer.NewSession).GroupBy(timer => timer.SessionId).Chunk(200))
            {
                var ids = Catalog.ResolveMany(batch.Select(group => group.Key).ToArray());
                var rows = Catalog
                    .GetMany(ids.Values.Select(entry => SessionWait.Text(entry["sessionId"])).OfType<string>())
                    .ToDictionary(row => SessionWait.Text(row["id"])!, StringComparer.Ordinal);
                foreach (var group in batch)
                    if (
                        SessionWait.Text(ids[group.Key]["sessionId"]) is { } id
                        && rows.TryGetValue(id, out var row)
                        && row["runtime"] is null
                        && Follows(SessionWait.Text(row["model"]))
                    )
                        timerCount += group.Count();
            }
            return (sessions, timerCount);
        });
        return new JsonObject
        {
            ["changed"] = true,
            ["from"] = Describe(from),
            ["to"] = Describe(to),
            ["sessions"] = sessions,
            ["timers"] = timerCount,
        };

        // A model without price data has no `pricing`, so the client can't show it as free.
        static JsonObject Describe(ConcreteHostModel model)
        {
            var result = new JsonObject
            {
                ["key"] = model.Key,
                ["label"] = model.DisplayName ?? (model.ModelId.Length > 0 ? model.ModelId : model.Key),
            };
            if (model.Configuration["pricing"] is JsonObject pricing)
                result["pricing"] = new JsonObject
                {
                    ["input"] = pricing["input"]?.DeepClone(),
                    ["cached"] = pricing["cached"]?.DeepClone(),
                    ["output"] = pricing["output"]?.DeepClone(),
                };
            return result;
        }
    }

    internal async Task<SetupListedModel[]> ListSetupProviderModelsAsync(
        JsonObject input,
        CancellationToken cancellationToken
    )
    {
        var connection = SetupProviderRequests.ParseListRequest(input);
        var explicitProviderKey = HostModels.Text(connection, "providerKey") ?? "";
        var providerType = HostModels.Text(connection, "providerType")!;
        if (!SetupProviderRequests.IsSupportedProviderType(providerType))
            throw new SetupProviderRequestException(
                "unsupported-provider",
                "Model listing is not supported for this provider type.",
                400
            );
        if (HostModels.Text(connection, "service") == Foxwarm.ChatGpt.ChatGptAccount.ServiceId)
            return await WithChatGptAsync(async account =>
                (await account.ListModelsAsync(cancellationToken))
                    .Select(row => new SetupListedModel(row.Id, row.ContextWindow, null, row.ImageInput))
                    .ToArray()
            );
        var provider = (JsonObject)connection.DeepClone();
        provider.Remove("providerKey");
        provider.Remove("modelId");
        var localId = HostModels.Text(connection, "modelId");
        provider["models"] = new JsonArray(localId ?? "__provider_model_list__");
        var model = SetupProviderRequests.ResolveTransientModel(
            provider,
            models.ConfigurationOwner?.AppConfiguration ?? new JsonObject(),
            explicitProviderKey.Length > 0 ? explicitProviderKey : "provider-model-list",
            localId,
            secrets,
            explicitProviderKey.Length > 0 ? models.Capture() : null
        );
        return await SetupProviderRequests.ListAsync(http, model, cancellationToken);
    }

    private async Task<T> WithChatGptAsync<T>(Func<Foxwarm.ChatGpt.ChatGptAccount, Task<T>> action)
    {
        try
        {
            return await action(
                models.ConfigurationOwner?.ChatGpt ?? throw Foxwarm.ChatGpt.ChatGptAccount.SignInAgain()
            );
        }
        catch (Exception error) when (error is Foxwarm.ChatGpt.ChatGptException or HttpRequestException)
        {
            throw new SetupProviderRequestException(
                error is Foxwarm.ChatGpt.ChatGptException known ? known.Code : "request",
                error is HttpRequestException ? "ChatGPT can't be reached. Try again." : error.Message,
                400
            );
        }
    }

    internal async Task<ChatResult> TestSetupProviderAsync(
        JsonObject input,
        CancellationToken cancellationToken
    )
    {
        try
        {
            return await TestSetupProviderAsync(input, null, cancellationToken);
        }
        catch (ChatGptTokenRejectedException error)
        {
            return await TestSetupProviderAsync(input, error.Access, cancellationToken);
        }
    }

    // OpenAI rejected a ChatGPT token for the first time; the check runs once more with a new one.
    private sealed class ChatGptTokenRejectedException(Foxwarm.ChatGpt.ChatGptAccess access) : Exception
    {
        internal Foxwarm.ChatGpt.ChatGptAccess Access => access;
    }

    private async Task<ChatResult> TestSetupProviderAsync(
        JsonObject input,
        Foxwarm.ChatGpt.ChatGptAccess? rejectedAccess,
        CancellationToken cancellationToken
    )
    {
        var explicitProviderKey = TextOrDefault(input["providerKey"] ?? input["provider"], "");
        var providerKey = explicitProviderKey.Length > 0 ? explicitProviderKey : "openai";
        var serviceId = TextOrDefault(input["service"], "");
        var serviceRow = serviceId.Length > 0 ? KnownModels.Default.FindService(serviceId) : null;
        var providerType = TextOrDefault(
            input["providerType"],
            serviceRow?.ProviderType ?? "openai-completions"
        );
        var baseUrl = TextOrDefault(input["baseUrl"], "");
        var apiKey = TextOrDefault(input["apiKey"], "");
        var rawModels = TextOrDefault(input["models"] ?? input["model"], "");
        var modelIds = rawModels
            .Split(
                [',', '\n'],
                StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries
            )
            .Where(value => value.Length > 0)
            .ToArray();
        if (modelIds.Length == 0)
            throw new InvalidDataException("At least one model id is required.");
        var testModel = TextOrDefault(input["testModel"], modelIds[0]);
        var localId = HostModels.Text(input, "modelId")?.Trim();
        var provider = new JsonObject
        {
            ["providerType"] = providerType,
            ["apiKey"] = apiKey,
            ["models"] = new JsonArray(localId is null
                ? (JsonNode?)JsonValue.Create(testModel)
                : new JsonObject { ["id"] = localId, ["upstreamModelId"] = testModel }),
        };
        if (serviceId.Length > 0)
        {
            provider["service"] = serviceId;
            if (baseUrl.Length > 0)
                provider["baseUrl"] = baseUrl;
        }
        else
        {
            provider["baseUrl"] = baseUrl;
        }
        if (serviceId == Foxwarm.ChatGpt.ChatGptAccount.ServiceId)
            provider.Remove("apiKey");
        if (input["extraHeaders"] is not null)
            provider["extraHeaders"] = input["extraHeaders"]!.DeepClone();
        var model = SetupProviderRequests.ResolveTransientModel(
            provider,
            models.ConfigurationOwner?.AppConfiguration ?? new JsonObject(),
            providerKey,
            localId,
            secrets,
            explicitProviderKey.Length > 0 ? models.Capture() : null
        );
        Foxwarm.ChatGpt.ChatGptAccess? planAccess = null;
        if (model.UsesChatGptPlan)
            model = await WithChatGptAsync(async account =>
            {
                planAccess = rejectedAccess is null
                    ? await account.AccessAsync(cancellationToken)
                    : await account.ReplaceAsync(rejectedAccess, cancellationToken);
                return model with { BaseUrl = account.Endpoints.Api, Token = planAccess.Token };
            });
        // A key and model check: the request declares no tools.
        var options = ConfiguredModelRequests.Plan(
            model,
            clientOptions with { Tools = new JsonArray() },
            model.DefaultEffort ?? "high",
            "",
            "setup-model-test",
            "setup-model-test",
            "setup-test"
        );
        var setupHistory = new[]
        {
            new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = "Please reply ok" }),
            },
        };
        var requestId = await Journal.BeginRequestAsync(
            null,
            "setup-test",
            0,
            "",
            new JsonArray(),
            setupHistory,
            testModel,
            "setup-model-test",
            cancellationToken
        );
        try
        {
            var interaction = diagnostics.Begin();
            var attemptStarted = false;
            options = options with
            {
                Diagnostics = interaction.StartAttempt(model, options, 1),
                AttemptPrepared = async payload =>
                {
                    await Journal.AppendAttemptStartAsync(
                        requestId,
                        1,
                        model.Key,
                        null,
                        model.ProviderType,
                        payload,
                        "",
                        cancellationToken
                    );
                    attemptStarted = true;
                },
            };
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(TimeSpan.FromSeconds(30));
            var service = ConfiguredModelRequests.CreatePreparedService(
                http,
                model,
                options,
                "setup-model-test",
                Capabilities.Egress,
                scope: ModelRequestScope.LowLevel
            );
            try
            {
                var result = await service.ChatAsync("setup-model-test", setupHistory, timeout.Token);
                try
                {
                    // Setup checks are real provider requests: record them priced like any other.
                    await Journal.AppendChatResultAsync(
                        requestId,
                        1,
                        result with { Usage = ModelUsageCost.Complete(model, result) },
                        timeout.Token,
                        new LlmUsageAttribution(model.ProviderKey)
                    );
                }
                catch (Exception journalError)
                {
                    System.Diagnostics.Trace.TraceWarning(
                        "LLM journal setup result persistence failed: {0}",
                        journalError.Message
                    );
                }
                return result;
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                await interaction.MoveToErrorAsync().ConfigureAwait(false);
                if (attemptStarted)
                    try
                    {
                        await Journal.AppendAttemptResultAsync(
                            requestId,
                            1,
                            "abort",
                            null,
                            new JsonObject { ["kind"] = "abort", ["message"] = "Request cancelled." }
                        );
                    }
                    catch (Exception journalError)
                    {
                        System.Diagnostics.Trace.TraceWarning(
                            "LLM journal setup cancellation persistence failed: {0}",
                            journalError.Message
                        );
                    }
                throw;
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                await interaction.MoveToErrorAsync().ConfigureAwait(false);
                if (attemptStarted)
                    try
                    {
                        await Journal.AppendAttemptResultAsync(
                            requestId,
                            1,
                            "abort",
                            null,
                            new JsonObject
                            {
                                ["kind"] = "timeout",
                                ["message"] = "Configured model request timed out.",
                            }
                        );
                    }
                    catch (Exception journalError)
                    {
                        System.Diagnostics.Trace.TraceWarning(
                            "LLM journal setup timeout persistence failed: {0}",
                            journalError.Message
                        );
                    }
                throw new SetupProviderRequestException(
                    "timeout",
                    "Configured model request timed out.",
                    400
                )
                {
                    Reason = "timeout",
                };
            }
            catch (Exception error)
            {
                await interaction.MoveToErrorAsync().ConfigureAwait(false);
                if (attemptStarted)
                    try
                    {
                        await Journal.AppendAttemptResultAsync(
                            requestId,
                            1,
                            "failure",
                            null,
                            new JsonObject
                            {
                                ["kind"] = "request-error",
                                ["message"] = ConfiguredModelRequests.SafeReason(
                                    error.Message, model, error is ModelAttemptFailure { Truncated: true }),
                            }
                        );
                    }
                    catch (Exception journalError)
                    {
                        System.Diagnostics.Trace.TraceWarning(
                            "LLM journal setup failure persistence failed: {0}",
                            journalError.Message
                        );
                    }
                if (
                    planAccess is not null
                    && Foxwarm.ChatGpt.ChatGptFailures.Of(error).Cause == "authentication"
                )
                {
                    if (rejectedAccess is null)
                        throw new ChatGptTokenRejectedException(planAccess);
                    const string cause = Foxwarm.ChatGpt.ChatGptFailures.Verification;
                    throw new SetupProviderRequestException(
                        cause,
                        ModelAttemptFailure.ConfigurationExplanation(cause, model),
                        400
                    );
                }
                throw SetupTestFailure(error, model);
            }
        }
        finally
        {
            // The check's request is over, whatever its outcome.
            Journal.EndRequest(requestId);
        }

        // Provider rejections name their cause; other failures keep the redacted generic text.
        static SetupProviderRequestException SetupTestFailure(Exception error, ConcreteHostModel model)
        {
            if (Foxwarm.Net.EgressFailure.Reason(error) is { } refusal)
                return new("request", refusal, 400) { Reason = "unreachable" };
            var failure = model.UsesChatGptPlan ? Foxwarm.ChatGpt.ChatGptFailures.Of(error) : error switch
            {
                ModelAttemptFailure known => known,
                ResponsesHttpException http when http.StatusCode is not null =>
                    ModelAttemptFailure.Http((int)http.StatusCode, http.ClassificationBody),
                _ => null,
            };
            if (failure is null)
                return new("request", ConfiguredModelRequests.SafeError(error, model), 400)
                {
                    Reason = error is HttpRequestException ? "unreachable" : null,
                };
            var detail = ModelAttemptFailure.Summary(
                ConfiguredModelRequests.SafeReason(failure.Message, model, failure.Truncated)
            );
            var response = failure.Status is null ? detail : failure.Status + ": " + detail;
            var cause =
                failure.Cause == "authentication" && model.Token.Length == 0
                    ? "missing-api-key"
                    : failure.Cause;
            return new(
                "request",
                cause is null
                    ? "The provider returned an error. Provider response: " + response
                    : ModelAttemptFailure.ConfigurationExplanation(cause, model)
                        + " Provider response: "
                        + response,
                400
            )
            {
                Reason = cause switch
                {
                    "authentication" => "key-rejected",
                    "missing-api-key" => "key-missing",
                    "permission" => "access-denied",
                    "model-not-found" => "model-not-found",
                    null when failure.RequestCause(error, false) == "connection-failed" => "unreachable",
                    null when failure.Status is not null => "http",
                    _ => null,
                },
                ProviderStatus = int.TryParse(failure.Status, out var status) ? status : null,
            };
        }

        static string TextOrDefault(JsonNode? node, string fallback)
        {
            if (node is not JsonValue value || !value.TryGetValue<string>(out var text))
                return fallback;
            var trimmed = text.Trim();
            return trimmed.Length == 0 ? fallback : trimmed;
        }
    }
}
