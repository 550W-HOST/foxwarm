using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed class SetupProviderRequestException(
    string code,
    string message,
    int statusCode
) : Exception(message)
{
    internal string Code { get; } = code;
    internal int StatusCode { get; } = statusCode;

    /// <summary>
    /// What went wrong, for the client to say in its own language: <c>key-rejected</c>,
    /// <c>key-missing</c>, <c>access-denied</c>, <c>model-not-found</c>, <c>http</c>,
    /// <c>timeout</c>, <c>unreachable</c>, <c>invalid-response</c> or <c>secret-missing</c>.
    /// </summary>
    internal string? Reason { get; init; }

    /// <summary>The provider's HTTP status.</summary>
    internal int? ProviderStatus { get; init; }

    /// <summary>The provider's own words, bounded and without the credentials the request sent.</summary>
    internal string? Detail { get; init; }

    internal JsonObject ToJson()
    {
        var body = new JsonObject { ["error"] = Message, ["code"] = Code };
        if (Reason is not null)
            body["reason"] = Reason;
        if (ProviderStatus is { } status)
            body["status"] = status;
        if (!string.IsNullOrWhiteSpace(Detail))
            body["detail"] = Detail;
        return body;
    }
}

internal static class SetupProviderRequests
{
    internal const int ListTimeoutMs = 10_000;
    internal const int ListMaxResponseBytes = 1024 * 1024;
    internal const int ListMaxModels = 1000;
    private const int MaxProviderTypeLength = 128;
    private const int MaxBaseUrlLength = 4096;
    private const int MaxApiKeyLength = 16_384;
    private const int MaxHeaderCount = 64;
    private const int MaxHeaderNameLength = 256;
    private const int MaxHeaderValueLength = 8192;
    private const int MaxModelIdLength = 512;

    private static readonly HashSet<string> OpenAiProviderTypes = new(StringComparer.Ordinal)
    {
        "openai",
        "openai-responses",
        "openai-ws",
        "openai-completions",
    };

    internal static bool IsSupportedProviderType(string providerType) =>
        OpenAiProviderTypes.Contains(providerType) || providerType == "anthropic";

    internal static JsonObject ParseListRequest(JsonObject? input)
    {
        if (input is null)
            throw Invalid("Provider connection must be an object.");
        var allowed = new HashSet<string>(StringComparer.Ordinal)
        {
            "providerKey",
            "modelId",
            "service",
            "providerType",
            "baseUrl",
            "apiKey",
            "extraHeaders",
        };
        if (input.Any(pair => !allowed.Contains(pair.Key)))
            throw Invalid("Provider connection contains an unknown field.");
        var result = new JsonObject();
        AddOptionalString(result, input, "providerKey", MaxProviderTypeLength);
        AddOptionalString(result, input, "modelId", MaxModelIdLength);
        AddOptionalString(result, input, "service", MaxProviderTypeLength);
        AddOptionalString(result, input, "baseUrl", MaxBaseUrlLength);
        AddOptionalString(result, input, "apiKey", MaxApiKeyLength);
        KnownServiceRow? serviceRow = null;
        if (HostModels.Text(result, "service") is { } serviceId)
        {
            serviceRow =
                KnownModels.Default.FindService(serviceId)
                ?? throw Invalid("Unknown service: " + serviceId + ".");
            if (HostModels.Text(result, "baseUrl") is not null)
                throw Invalid("service cannot be combined with baseUrl.");
        }
        string providerType;
        if (input["providerType"] is not null)
        {
            providerType = RequiredString(
                input["providerType"],
                "providerType",
                MaxProviderTypeLength
            );
            if (serviceRow is not null && !serviceRow.SupportsProtocol(providerType))
                throw Invalid($"Service {serviceRow.Id} does not support providerType {providerType}.");
        }
        else if (serviceRow is not null)
        {
            providerType = serviceRow.ProviderType;
        }
        else
        {
            providerType = RequiredString(
                input["providerType"],
                "providerType",
                MaxProviderTypeLength
            );
        }
        result["providerType"] = providerType;
        if (input.ContainsKey("extraHeaders"))
            result["extraHeaders"] = ParseHeaders(input["extraHeaders"]);
        return result;
    }

    internal static ConcreteHostModel ResolveTransientModel(
        JsonObject provider,
        JsonObject app,
        string providerKey,
        string? localModelId,
        Foxwarm.Secrets.InstanceSecrets? secrets = null,
        HostModels? savedCatalog = null
    )
    {
        var cleanProvider = (JsonObject)provider.DeepClone();
        cleanProvider.Remove("providerKey");
        // Transient Setup probes (/list, /test) stay isolated from app-level llm.*ApiKey and
        // llm.*BaseUrl for new or changed connections. When the probe targets a saved provider
        // whose name and endpoint match the active saved catalog, resolve it like runtime Main
        // so legacy configurations using app-level llm defaults keep working.
        var allowAppFallback = MatchesSavedProviderEndpoint(
            cleanProvider,
            app,
            providerKey,
            savedCatalog,
            localModelId
        );
        var effectiveApp = allowAppFallback ? app : StripAppLlmConnectionDefaults(app);
        var providerType = HostModels.Text(cleanProvider, "providerType") ?? "openai-completions";
        if (!IsSupportedProviderType(providerType))
            throw new SetupProviderRequestException(
                "unsupported-provider",
                "Model testing is not supported for this provider type.",
                400
            );
        var root = new JsonObject
        {
            ["default"] = providerKey.Length == 0 ? "setup" : providerKey,
            ["providers"] = new JsonObject { [providerKey] = cleanProvider },
        };
        string? Lookup(string name)
        {
            try { return secrets?.Lookup(name); }
            catch (Foxwarm.Secrets.SecretStoreLockedException) { return null; }
        }
        ConcreteHostModel leaf;
        try
        {
            leaf = HostModels.Parse(root, effectiveApp, lookupSecret: Lookup).Resolve(providerKey);
        }
        catch (InvalidDataException error)
        {
            throw Invalid(error.Message);
        }
        if (leaf.MissingSecrets.Count > 0)
            throw new SetupProviderRequestException(
                "secret-unavailable",
                Foxwarm.Secrets.SecretUnavailableException.For("This provider", leaf.MissingSecrets).Message,
                400
            )
            {
                Reason = "secret-missing",
            };
        return leaf;
    }

    private static string? ProtocolFamily(string? providerType) =>
        providerType == "anthropic" ? "anthropic"
        : providerType is "openai" or "openai-responses" or "openai-ws" or "openai-completions"
            ? "openai"
        : null;

    private static bool MatchesSavedProviderEndpoint(
        JsonObject provider,
        JsonObject app,
        string providerKey,
        HostModels? savedCatalog,
        string? localModelId
    )
    {
        if (string.IsNullOrWhiteSpace(providerKey) || savedCatalog is null
            || !savedCatalog.ProviderConnections.TryGetValue(providerKey, out var saved))
            return false;
        var savedUrl = saved.BaseUrl;
        if (localModelId is not null)
        {
            var key = providerKey + "/" + localModelId;
            if (!savedCatalog.Contains(key))
                return false;
            var leaf = savedCatalog.Resolve(key);
            if (leaf.IsPlatform || leaf.ProviderKey != providerKey || leaf.ModelId != localModelId)
                return false;
            savedUrl = leaf.BaseUrl;
        }
        var serviceId = HostModels.Text(provider, "service");
        var serviceRow = serviceId is not null ? KnownModels.Default.FindService(serviceId) : null;
        var reqType =
            HostModels.Text(provider, "providerType")
            ?? serviceRow?.ProviderType
            ?? "openai-completions";
        var reqFamily = ProtocolFamily(reqType);
        var savedFamily = ProtocolFamily(saved.Type);
        if (reqFamily is null || reqFamily != savedFamily)
            return false;
        var llm = app["llm"] as JsonObject;
        var candidateUrl =
            serviceRow?.ResolveBaseUrl(reqType)
            ?? HostModels.Text(provider, "baseUrl")
            ?? (llm is not null ? HostModels.Text(llm, reqFamily + "BaseUrl") : null)
            ?? (
                reqFamily == "anthropic"
                    ? "https://api.anthropic.com"
                    : "https://api.openai.com/v1"
            );
        return EndpointsMatch(candidateUrl, savedUrl);
    }

    private static bool EndpointsMatch(string? left, string? right)
    {
        if (
            !Uri.TryCreate(left, UriKind.Absolute, out var a)
            || !Uri.TryCreate(right, UriKind.Absolute, out var b)
        )
            return false;
        if (a.Scheme is not ("http" or "https") || b.Scheme is not ("http" or "https"))
            return false;
        var pathA = a.AbsolutePath.TrimEnd('/');
        var pathB = b.AbsolutePath.TrimEnd('/');
        return string.Equals(a.Scheme, b.Scheme, StringComparison.OrdinalIgnoreCase)
            && string.Equals(a.Host, b.Host, StringComparison.OrdinalIgnoreCase)
            && a.Port == b.Port
            && string.Equals(pathA, pathB, StringComparison.Ordinal)
            && string.Equals(a.UserInfo, b.UserInfo, StringComparison.Ordinal)
            && string.Equals(a.Query, b.Query, StringComparison.Ordinal)
            && string.Equals(a.Fragment, b.Fragment, StringComparison.Ordinal);
    }

    private static JsonObject StripAppLlmConnectionDefaults(JsonObject app)
    {
        if (app["llm"] is not JsonObject llm)
            return app;
        var clone = (JsonObject)app.DeepClone();
        if (clone["llm"] is JsonObject clonedLlm)
        {
            clonedLlm.Remove("openaiApiKey");
            clonedLlm.Remove("anthropicApiKey");
            clonedLlm.Remove("openaiBaseUrl");
            clonedLlm.Remove("anthropicBaseUrl");
        }
        return clone;
    }

    internal static Uri ResolveListEndpoint(ConcreteHostModel model)
    {
        if (!IsSupportedProviderType(model.ProviderType))
            throw new SetupProviderRequestException(
                "unsupported-provider",
                "Model listing is not supported for this provider type.",
                400
            );
        Uri baseUri;
        try
        {
            baseUri = new Uri(model.BaseUrl ?? throw new UriFormatException(), UriKind.Absolute);
        }
        catch
        {
            throw Invalid("baseUrl must be an absolute HTTP(S) URL.");
        }
        if (
            baseUri.Scheme is not ("http" or "https")
            || !string.IsNullOrEmpty(baseUri.UserInfo)
            || !string.IsNullOrEmpty(baseUri.Query)
            || !string.IsNullOrEmpty(baseUri.Fragment)
        )
            throw Invalid(
                "baseUrl must be an absolute HTTP(S) URL without credentials, query, or fragment."
            );
        var root = baseUri.ToString().TrimEnd('/');
        return new Uri(
            OpenAiProviderTypes.Contains(model.ProviderType)
                ? root + "/models"
                : root + "/v1/models?limit=" + ListMaxModels,
            UriKind.Absolute
        );
    }

    internal static async Task<SetupListedModel[]> ListAsync(
        HttpClient http,
        ConcreteHostModel model,
        CancellationToken cancellationToken
    )
    {
        var endpoint = ResolveListEndpoint(model);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(ListTimeoutMs);
        await CheckKeyAsync(http, model, timeout.Token, cancellationToken).ConfigureAwait(false);
        using var request = ProviderRequest(endpoint, model);
        HttpResponseMessage response;
        try
        {
            response = await http.SendAsync(
                    request,
                    HttpCompletionOption.ResponseHeadersRead,
                    timeout.Token
                )
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw TimedOut();
        }
        catch (Exception error)
        {
            var refusal = Foxwarm.Net.EgressFailure.Reason(error);
            throw new SetupProviderRequestException(
                "upstream",
                refusal is not null
                    ? "Provider model list request failed. " + refusal
                    : "Provider model list request failed.",
                502
            )
            {
                Reason = "unreachable",
                Detail = refusal is null
                    ? ModelAttemptFailure.Summary(ConfiguredModelRequests.SafeReason(error.Message, model))
                    : null,
            };
        }
        using (response)
        {
            if (!response.IsSuccessStatusCode)
                throw await RejectionAsync(response, model, timeout.Token).ConfigureAwait(false);
            JsonNode? payload;
            try
            {
                payload = await ReadBoundedJsonAsync(response, timeout.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                throw TimedOut();
            }
            catch (SetupProviderRequestException)
            {
                throw;
            }
            catch
            {
                throw InvalidList();
            }
            if (payload is not JsonObject root || root["data"] is not JsonArray data)
                throw InvalidList();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var result = new List<SetupListedModel>();
            foreach (var item in data)
            {
                if (item is not JsonObject obj)
                    continue;
                var id =
                    obj["id"] is JsonValue value && value.TryGetValue<string>(out var raw)
                        ? raw.Trim()
                        : "";
                if (id.Length == 0 || id.Length > MaxModelIdLength || !seen.Add(id))
                    continue;
                result.Add(SetupListedModel.FromProvider(id, obj));
                if (result.Count >= ListMaxModels)
                    break;
            }
            return result.ToArray();
        }
    }

    // A public model list says nothing about the key, so a service that has one names an endpoint
    // that does. Only its refusal counts: any other outcome is left to the listing.
    private static async Task CheckKeyAsync(
        HttpClient http,
        ConcreteHostModel model,
        CancellationToken timeout,
        CancellationToken cancellationToken
    )
    {
        if (model.Token.Length == 0 || model.Resolution?.EndpointService?.KeyCheckPath is not { } path)
            return;
        using var request = ProviderRequest(new Uri(model.BaseUrl!.TrimEnd('/') + path), model);
        try
        {
            using var response = await http.SendAsync(
                    request,
                    HttpCompletionOption.ResponseHeadersRead,
                    timeout
                )
                .ConfigureAwait(false);
            if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized)
                throw await RejectionAsync(response, model, timeout).ConfigureAwait(false);
        }
        catch (Exception error)
            when (error is HttpRequestException or IOException
                || error is OperationCanceledException && !cancellationToken.IsCancellationRequested
            ) { }
    }

    private static HttpRequestMessage ProviderRequest(Uri endpoint, ConcreteHostModel model)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, endpoint);
        request.Headers.Accept.ParseAdd("application/json");
        request.Headers.UserAgent.ParseAdd("foxwarm/" + ProductVersion.Value);
        if (OpenAiProviderTypes.Contains(model.ProviderType))
        {
            if (model.Token.Length > 0)
                SetHeader(request, "Authorization", "Bearer " + model.Token);
        }
        else
        {
            if (model.Token.Length > 0)
                SetHeader(request, "x-api-key", model.Token);
            SetHeader(request, "anthropic-version", "2023-06-01");
        }
        AddHeaders(request, model.Configuration["extraHeaders"] as JsonObject);
        return request;
    }

    private static async Task<SetupProviderRequestException> RejectionAsync(
        HttpResponseMessage response,
        ConcreteHostModel model,
        CancellationToken cancellationToken
    )
    {
        var status = (int)response.StatusCode;
        var body = "";
        var truncated = false;
        try
        {
            await using var stream = await response
                .Content.ReadAsStreamAsync(cancellationToken)
                .ConfigureAwait(false);
            var buffer = new byte[4096];
            var read = await stream
                .ReadAtLeastAsync(buffer, buffer.Length, false, cancellationToken)
                .ConfigureAwait(false);
            body = Encoding.UTF8.GetString(buffer, 0, read);
            truncated = read == buffer.Length;
        }
        catch (Exception error) when (error is IOException or HttpRequestException or OperationCanceledException)
        {
            // The status alone still says what happened.
        }
        var reason =
            ModelAttemptFailure.KeyRejected(status, body)
                ? model.Token.Length == 0 ? "key-missing" : "key-rejected"
            : status == 403 ? "access-denied"
            : "http";
        return new SetupProviderRequestException(
            "upstream",
            reason switch
            {
                "key-missing" => $"The provider requires an API key ({status}).",
                "key-rejected" => $"The provider rejected the API key ({status}).",
                "access-denied" => $"The provider denied access with this API key ({status}).",
                _ => $"Provider model list request failed ({status}).",
            },
            502
        )
        {
            Reason = reason,
            ProviderStatus = status,
            Detail = ModelAttemptFailure.Summary(ConfiguredModelRequests.SafeReason(body, model, truncated)),
        };
    }

    private static SetupProviderRequestException TimedOut() =>
        new("timeout", "Provider model list request timed out.", 504) { Reason = "timeout" };

    private static SetupProviderRequestException InvalidList(
        string message = "Provider returned an invalid model list response."
    ) => new("invalid-response", message, 502) { Reason = "invalid-response" };

    private static async Task<JsonNode?> ReadBoundedJsonAsync(
        HttpResponseMessage response,
        CancellationToken cancellationToken
    )
    {
        if (response.Content.Headers.ContentLength is long length && length > ListMaxResponseBytes)
            throw InvalidList("Provider model list response is too large.");
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
        var buffer = new byte[8192];
        using var output = new MemoryStream();
        while (true)
        {
            var read = await stream.ReadAsync(buffer, cancellationToken);
            if (read == 0)
                break;
            if (output.Length + read > ListMaxResponseBytes)
                throw InvalidList("Provider model list response is too large.");
            output.Write(buffer, 0, read);
        }
        string text;
        try
        {
            text = new UTF8Encoding(false, true).GetString(output.ToArray());
        }
        catch (DecoderFallbackException)
        {
            throw InvalidList();
        }
        try
        {
            return JsonNode.Parse(text);
        }
        catch (JsonException)
        {
            throw InvalidList();
        }
    }

    private static void AddHeaders(HttpRequestMessage request, JsonObject? headers)
    {
        if (headers is null)
            return;
        foreach (var (name, value) in headers)
            SetHeader(request, name, SessionWait.Text(value) ?? "");
    }

    private static void SetHeader(HttpRequestMessage request, string name, string value)
    {
        if (request.Headers.TryAddWithoutValidation(name, value))
        {
            request.Headers.Remove(name);
            request.Headers.TryAddWithoutValidation(name, value);
            return;
        }
        request.Content ??= new ByteArrayContent([]);
        request.Content.Headers.Remove(name);
        request.Content.Headers.TryAddWithoutValidation(name, value);
    }

    private static void AddOptionalString(
        JsonObject result,
        JsonObject input,
        string key,
        int maxLength
    )
    {
        if (input[key] is null)
            return;
        if (input[key] is not JsonValue value || !value.TryGetValue<string>(out var raw))
            throw Invalid(key + " must be a string.");
        if (raw.Length > maxLength)
            throw Invalid(key + " is too long.");
        var trimmed = raw.Trim();
        if (trimmed.Length > 0)
            result[key] = trimmed;
    }

    private static JsonObject ParseHeaders(JsonNode? value)
    {
        if (value is not JsonObject headers)
            throw Invalid("extraHeaders must be an object.");
        if (headers.Count > MaxHeaderCount)
            throw Invalid("extraHeaders contains too many entries.");
        var result = new JsonObject();
        foreach (var (name, raw) in headers)
        {
            if (name.Trim().Length == 0 || name.Length > MaxHeaderNameLength)
                throw Invalid("extraHeaders contains an invalid header name.");
            if (
                raw is not JsonValue scalar
                || !scalar.TryGetValue<string>(out var text)
                    && !scalar.TryGetValue<bool>(out _)
                    && !scalar.TryGetValue<double>(out _)
            )
                throw Invalid("extraHeaders values must be scalar.");
            var valueText = SessionWait.Text(raw) ?? raw!.ToJsonText().Trim('"');
            if (valueText.Length > MaxHeaderValueLength)
                throw Invalid("extraHeaders contains a value that is too long.");
            result[name] = valueText;
        }
        return result;
    }

    private static string RequiredString(JsonNode? node, string label, int maxLength)
    {
        if (node is not JsonValue value || !value.TryGetValue<string>(out var raw))
            throw Invalid(label + " must be a string.");
        if (raw.Length > maxLength || raw.Trim().Length == 0)
            throw Invalid(label + " is required.");
        return raw.Trim();
    }

    private static SetupProviderRequestException Invalid(string message) =>
        new("invalid-request", message, 400);
}

/// <summary>
/// One model from a provider's model list, with limits and image support only when the provider
/// declares them. Anthropic reports <c>max_input_tokens</c>, <c>max_tokens</c> and
/// <c>capabilities.image_input.supported</c>; OpenRouter-style gateways report
/// <c>context_length</c>, <c>top_provider.max_completion_tokens</c> and
/// <c>architecture.input_modalities</c>. OpenAI lists identifiers only.
/// </summary>
internal sealed record SetupListedModel(
    string Id,
    long? ContextLimit = null,
    long? MaxOutput = null,
    bool? ImageInput = null
)
{
    internal static SetupListedModel FromProvider(string id, JsonObject item) =>
        new(
            id,
            PositiveInteger(item["max_input_tokens"]) ?? PositiveInteger(item["context_length"]),
            PositiveInteger(item["max_tokens"])
                ?? PositiveInteger((item["top_provider"] as JsonObject)?["max_completion_tokens"]),
            Supported(
                ((item["capabilities"] as JsonObject)?["image_input"] as JsonObject)?["supported"]
            ) ?? InputModalities((item["architecture"] as JsonObject)?["input_modalities"])
        );

    internal JsonObject ToJson(KnownModels? knownModels = null)
    {
        var result = new JsonObject { ["id"] = Id };
        if (ContextLimit is long context)
            result["contextLimit"] = context;
        if (MaxOutput is long output)
            result["maxOutput"] = output;
        if (ImageInput is bool image)
            result["imageInput"] = image;
        var match = (knownModels ?? KnownModels.Default).Match(Id);
        if (match.Model is { } knownModel)
        {
            var known = knownModel.ToJson();
            known["step"] = match.Step;
            result["known"] = known;
        }
        else if (match.Family is { } knownFamily)
        {
            result["known"] = new JsonObject
            {
                ["step"] = match.Step,
                ["family"] = knownFamily.Id,
                ["name"] = knownFamily.Name,
                ["settings"] = knownFamily.Settings.ToJson(),
            };
        }
        return result;
    }

    private static long? PositiveInteger(JsonNode? node)
    {
        if (node is not JsonValue value)
            return null;
        if (value.TryGetValue<long>(out var integer))
            return integer > 0 ? integer : null;
        return
            value.TryGetValue<double>(out var number)
            && number > 0
            && number <= long.MaxValue
            && Math.Floor(number) == number
            ? (long)number
            : null;
    }

    private static bool? Supported(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var supported) ? supported : null;

    private static bool? InputModalities(JsonNode? node)
    {
        if (node is not JsonArray modalities)
            return null;
        var names = modalities
            .Select(item =>
                item is JsonValue value && value.TryGetValue<string>(out var text) ? text : null
            )
            .ToArray();
        if (names.Length == 0 || names.Any(name => name is null))
            return null;
        return names.Contains("image", StringComparer.OrdinalIgnoreCase);
    }
}
