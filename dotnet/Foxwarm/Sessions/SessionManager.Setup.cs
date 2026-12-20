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

    internal async Task<ChatResult> TestSetupProviderAsync(
        JsonObject input,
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
                );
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
                            new JsonObject { ["kind"] = "request-error", ["message"] = error.Message }
                        );
                    }
                    catch (Exception journalError)
                    {
                        System.Diagnostics.Trace.TraceWarning(
                            "LLM journal setup failure persistence failed: {0}",
                            journalError.Message
                        );
                    }
                throw new SetupProviderRequestException("request", SetupTestFailure(error, model), 400);
            }
        }
        finally
        {
            // The check's request is over, whatever its outcome.
            Journal.EndRequest(requestId);
        }

        // Provider rejections name their cause; other failures keep the redacted generic text.
        static string SetupTestFailure(Exception error, ConcreteHostModel model)
        {
            if (Foxwarm.Net.EgressFailure.Reason(error) is { } reason)
                return reason;
            var failure = error switch
            {
                ModelAttemptFailure known => known,
                ResponsesHttpException http when http.StatusCode is not null =>
                    ModelAttemptFailure.Http((int)http.StatusCode, http.ClassificationBody),
                _ => null,
            };
            if (failure is null)
                return ConfiguredModelRequests.SafeError(error, model);
            var detail = ModelAttemptFailure.Summary(
                ConfiguredModelRequests.SafeReason(failure.Message, model)
            );
            var response = failure.Status is null ? detail : failure.Status + ": " + detail;
            var cause =
                failure.Cause == "authentication" && model.Token.Length == 0
                    ? "missing-api-key"
                    : failure.Cause;
            return cause is null
                ? "The provider returned an error. Provider response: " + response
                : ModelAttemptFailure.ConfigurationExplanation(cause, model)
                    + " Provider response: "
                    + response;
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
