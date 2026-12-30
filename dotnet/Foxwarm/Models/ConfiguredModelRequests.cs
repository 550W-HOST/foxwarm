using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal static class ConfiguredModelRequests
{
    internal static ResponsesClientOptions Plan(
        ConcreteHostModel model,
        ResponsesClientOptions defaults,
        string effort,
        string instructions,
        string cacheKey,
        string turnId,
        string purpose = "normal-turn",
        bool disableToolCalls = false
    )
    {
        if (model.IsVirtual)
            throw new InvalidDataException(
                "Selected model executor is not implemented: " + model.ProviderType + "."
            );
        if (!SetupProviderRequests.IsSupportedProviderType(model.ProviderType))
            throw new InvalidDataException("Unsupported providerType: " + model.ProviderType + ".");
        var responses = model.ProviderType is "openai" or "openai-responses" or "openai-ws";
        var imageEnabled =
            model.Configuration["imageGeneration"]?["enabled"] is JsonValue image
            && image.TryGetValue<bool>(out var generate)
            && generate;
        if (imageEnabled && !responses)
            throw new InvalidDataException(
                "Image generation requires the OpenAI Responses protocol."
            );
        // These requests declare no provider-native tools (web search, image generation). A
        // ToolScript `request_model` gets exactly the tools its caller declares.
        var review = purpose is "review" or "review-facts";
        var featurePurpose =
            review
            || purpose
                is "background"
                    or "setup-test"
                    or Foxwarm.Sessions.SessionManager.ToolScriptRequestPurpose;
        var imageRequest = purpose == ImageGenerationRequests.Purpose;
        var separateImages = ImageGenerationRequests.UsesSeparateRequest(model);
        if (imageRequest && !separateImages)
            throw new InvalidDataException(
                "Separate image generation is not enabled for the selected model."
            );
        var imageDeclared = imageEnabled && !featurePurpose && (imageRequest || !separateImages);
        if (responses && !review)
        {
            var extra = model.Configuration["extraFields"] as JsonObject;
            if (imageDeclared && extra?["tools"] is JsonArray)
                throw new InvalidDataException(
                    "imageGeneration cannot replace extraFields.tools; configure hosted tools with imageGeneration."
                );
            if (
                extra?["tools"] is JsonArray tools
                && tools
                    .OfType<JsonObject>()
                    .Any(tool => SessionWait.Text(tool["type"]) == "image_generation")
            )
                throw new InvalidDataException(
                    "extraFields.tools must not declare image_generation; use the imageGeneration config field."
                );
            if (
                extra?["tool_choice"] is JsonObject choice
                && !imageDeclared
                && SessionWait.Text(choice["type"]) == "image_generation"
            )
                throw new InvalidDataException(
                    "extraFields.tool_choice requires an enabled imageGeneration tool."
                );
        }
        var compression = SessionWait.Text(model.Configuration["requestCompression"]);
        if (compression is not null && compression is not ("gzip" or "br"))
            throw new InvalidDataException("Unsupported provider requestCompression.");
        JsonNode? Expand(JsonNode? node)
        {
            if (node is JsonValue value && value.TryGetValue<string>(out var text))
                return JsonValue.Create(
                    text.Replace("${SESSION_CACHE_KEY}", cacheKey, StringComparison.Ordinal)
                        .Replace("${TURN_ID}", turnId, StringComparison.Ordinal)
                );
            if (node is JsonArray array)
                return new JsonArray(array.Select(Expand).ToArray());
            if (node is JsonObject obj)
            {
                var result = new JsonObject();
                foreach (var (key, child) in obj)
                    result[key] = Expand(child);
                return result;
            }
            return node?.DeepClone();
        }
        var extraFields = Expand(model.Configuration["extraFields"]) as JsonObject;
        if (review)
        {
            // Review owns its declarations. Provider overrides must not restore hosted tools
            // or force another call during finalization.
            foreach (
                var key in new[]
                {
                    "tools",
                    "tool_choice",
                    "parallel_tool_calls",
                    "functions",
                    "function_call",
                }
            )
                extraFields?.Remove(key);
            // Changing Anthropic's tool_choice invalidates its message cache. The review
            // loop enforces answer-only rounds locally on every protocol.
            if (disableToolCalls && model.ProviderType != "anthropic")
                (extraFields ??= new JsonObject())["tool_choice"] = "none";
        }
        var options = defaults with
        {
            TextRedaction = TextRedactionOptions.FromResolved(
                model.Configuration["textRedaction"] as JsonObject
            ),
            TextRedactionOmitsOversized = purpose == "compact-plan",
            CompactPrewarm = purpose == "compact-prewarm",
            KeepReasoningOnError =
                model.Configuration["keepReasoningOnError"]?.GetValue<bool>() == true,
            PerMessageEffort = MessageEffort.Configured(model),
            DropMismatchedThinking = model.DropsMismatchedThinking,
            WsSettings = model.WsSettings,
            BaseUri = model.BaseUri,
            RequestModel = model.UpstreamModelId,
            MaxOutputTokens = model.MaxOutput,
            ConcreteModelId = model.Key,
            HistoryCompatibility = model.HistoryCompatibility,
            Token = model.Token,
            Effort = effort,
            Instructions = instructions,
            ProviderPromptCacheKey = responses ? cacheKey : null,
            ChatGptPlan = model.UsesChatGptPlan,
            ExtraHeaders = model.UsesChatGptPlan
                ? new JsonObject
                {
                    ["user-agent"] = Foxwarm.ChatGpt.ChatGptAccount.UserAgent,
                }
                : Expand(model.Configuration["extraHeaders"]) as JsonObject,
            ExtraFields = extraFields,
            RequestCompression = compression,
            StreamInactivityTimeoutMs = HostModels.Positive(
                model.Configuration["streamContentInactivityTimeoutMs"],
                60000,
                "streamContentInactivityTimeoutMs"
            ),
            DisallowEmptyResponse =
                model.Configuration["disallowEmptyResponse"] is JsonValue flag
                && flag.TryGetValue<bool>(out var forbid)
                && forbid,
            WebSearch = featurePurpose ? null : model.Configuration["webSearch"] as JsonObject,
            ImageGeneration =
                featurePurpose || (separateImages && !imageRequest)
                    ? null
                    : model.Configuration["imageGeneration"] as JsonObject,
        };
        return imageRequest ? ImageGenerationRequests.Prepare(options) : options;
    }

    internal static IChatService CreateService(
        HttpClient http,
        ConcreteHostModel model,
        ResponsesClientOptions options,
        string cacheKey,
        Foxwarm.Net.EgressPolicy egress,
        Action<string, ResponsesStreamProgress>? progress = null
    )
    {
        return new ConcreteRequestHistory.ChatService(
            CreatePreparedService(http, model, options, cacheKey, egress, progress),
            model.Key,
            options.HistoryCompatibility,
            model.ProviderType == "openai-ws"
        );
    }

    // Callers supply request-owned history, including hydrated image-part identity.
    // The service may transform ordinary text in that copy before serialization.
    internal static IChatService CreatePreparedService(
        HttpClient http,
        ConcreteHostModel model,
        ResponsesClientOptions options,
        string cacheKey,
        // The policy of a request-owned WebSocket transport when the caller passes none.
        Foxwarm.Net.EgressPolicy egress,
        Action<string, ResponsesStreamProgress>? progress = null,
        ResponsesWsTransport? websockets = null,
        ModelRequestScope scope = ModelRequestScope.LowLevel
    )
    {
        if (options.TextRedaction is { } redaction)
        {
            var redactionOptions = options;
            if (
                options.Tools is null
                && model.ProviderType is "openai" or "openai-responses" or "openai-ws"
            )
                redactionOptions = options with
                {
                    Tools = ResponsesRequestSerializer.BuildToolDefinitions(),
                };
            return new TextRedactionChatService(
                http,
                redactionOptions,
                redaction,
                progress,
                (prepared, restoredProgress) =>
                    CreatePreparedService(
                        http,
                        model,
                        prepared,
                        cacheKey,
                        egress,
                        restoredProgress,
                        websockets,
                        scope
                    )
            );
        }
        if (options.Diagnostics is { } diagnostics)
        {
            var prepared = options.AttemptPrepared;
            options = options with
            {
                AttemptPrepared = async payload =>
                {
                    if (prepared is not null)
                        await prepared(payload).ConfigureAwait(false);
                    await diagnostics.PreparedAsync(payload).ConfigureAwait(false);
                },
            };
        }
        IChatService service =
            options.ImageGenerationOnly
            && ImageGenerationRequests.UsesImagesApi(options.ImageGeneration)
                ? new ImagesApiChatService(http, options)
            : model.ProviderType == "openai-ws"
                ? new ResponsesWsChatService(
                    options,
                    websockets ?? new ResponsesWsTransport(egress: egress),
                    scope,
                    websockets is null,
                    cacheKey,
                    progress
                )
            : model.ProviderType == "openai-completions"
                ? new CompletionsChatService(
                    http,
                    options,
                    SessionWait.Text(model.Configuration["historyReasoningField"])
                        ?? "reasoning_content",
                    cacheKey,
                    progress
                )
            : model.ProviderType is "openai" or "openai-responses"
                ? new ResponsesChatService(http, options, progress)
            : model.ProviderType == "anthropic"
                ? new AnthropicMessagesService(
                    http,
                    options,
                    progress: progress,
                    allowContinuation: scope
                        is ModelRequestScope.Canonical
                            or ModelRequestScope.CompactPlan
                            or ModelRequestScope.BackgroundCompactPlan
                            or ModelRequestScope.Review
                )
            : throw new InvalidDataException(
                "Unsupported providerType: " + model.ProviderType + "."
            );
        if (options.HardTimeoutMs is > 0)
            service = new AttemptTimeoutService(
                service,
                options.HardTimeoutMs.Value,
                options.Clock
            );
        return options.Diagnostics is { } capture
            ? new DiagnosticChatService(service, capture)
            : service;
    }

    private sealed class AttemptTimeoutService(
        IChatService service,
        double timeoutMs,
        TimeProvider? clock
    ) : IChatService
    {
        public async Task<ChatResult> ChatAsync(
            string sessionId,
            IReadOnlyList<JsonObject> history,
            CancellationToken token
        )
        {
            using var deadline = new CancellationTokenSource(
                TimeSpan.FromMilliseconds(timeoutMs),
                clock ?? TimeProvider.System
            );
            using var attempt = CancellationTokenSource.CreateLinkedTokenSource(
                token,
                deadline.Token
            );
            return await service.ChatAsync(sessionId, history, attempt.Token);
        }
    }

    internal static string SafeError(Exception error, ConcreteHostModel model)
    {
        var message = error
            is InvalidDataException
                or UnsupportedResponsesFeatureException
                or ModelPreparationException
                or ModelRequestException
            ? error.Message
            : "Configured model request failed.";
        return SafeReason(message, model);
    }

    internal static string SafeReason(string message, ConcreteHostModel model)
    {
        var secrets = new[] { model.Token }.Concat(
            (model.Configuration["extraHeaders"] as JsonObject ?? new JsonObject()).Select(pair =>
                SessionWait.Text(pair.Value) ?? ""
            )
        );
        return secrets.Any(secret =>
            secret.Length > 0 && message.Contains(secret, StringComparison.Ordinal)
        )
            ? "Configured model request failed."
            : message;
    }
}
