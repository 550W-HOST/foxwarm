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
        string modelId,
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
            savedCatalog
        );
        var effectiveApp = allowAppFallback ? (JsonObject)app.DeepClone() : StripAppLlmConnectionDefaults(app);
        if (secrets is not null)
        {
            cleanProvider = ResolveTransientSecrets(cleanProvider, secrets);
            if (allowAppFallback)
                effectiveApp = ResolveTransientAppLlmSecrets(cleanProvider, effectiveApp, secrets);
        }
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
        var catalog = HostModels.Parse(root, effectiveApp);
        var key =
            cleanProvider["models"] is JsonArray models && models.Count > 1
                ? providerKey + "/" + modelId
                : providerKey;
        return catalog.Resolve(key);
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
        HostModels? savedCatalog
    )
    {
        if (string.IsNullOrWhiteSpace(providerKey) || savedCatalog is null)
            return false;
        var savedLeaf = savedCatalog.All.FirstOrDefault(leaf =>
            !leaf.IsPlatform && string.Equals(leaf.ProviderKey, providerKey, StringComparison.Ordinal)
        );
        if (savedLeaf is null)
            return false;
        var serviceId = HostModels.Text(provider, "service");
        var serviceRow = serviceId is not null ? KnownModels.Default.FindService(serviceId) : null;
        var reqType =
            HostModels.Text(provider, "providerType")
            ?? serviceRow?.ProviderType
            ?? "openai-completions";
        var reqFamily = ProtocolFamily(reqType);
        var savedFamily = ProtocolFamily(savedLeaf.ProviderType);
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
        return EndpointsMatch(candidateUrl, savedLeaf.BaseUrl);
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

    private static JsonObject ResolveTransientAppLlmSecrets(
        JsonObject provider,
        JsonObject app,
        Foxwarm.Secrets.InstanceSecrets secrets
    )
    {
        if (HostModels.Text(provider, "apiKey") is not null || app["llm"] is not JsonObject llm)
            return app;
        var reqType = HostModels.Text(provider, "providerType") ?? "openai-completions";
        var family = ProtocolFamily(reqType);
        if (family is null)
            return app;
        var keyField = family + "ApiKey";
        if (HostModels.Text(llm, keyField) is not { } rawValue)
            return app;
        var missing = new List<string>();
        try
        {
            var resolved = secrets.Resolve(
                new JsonObject
                {
                    ["llm"] = new JsonObject { [keyField] = rawValue },
                },
                Foxwarm.Secrets.SecretSinks.App,
                "Configuration",
                missing
            );
            if (missing.Count == 0)
            {
                var clone = (JsonObject)app.DeepClone();
                ((JsonObject)clone["llm"]!)[keyField] = resolved["llm"]![keyField]?.DeepClone();
                return clone;
            }
        }
        catch (Foxwarm.Secrets.SecretStoreLockedException)
        {
            missing.AddRange(
                Foxwarm.Secrets.SecretReferences.ReferencedNames(
                    new JsonObject { [keyField] = rawValue }
                )
            );
        }
        catch (InvalidDataException error)
        {
            throw Invalid(error.Message);
        }
        throw new SetupProviderRequestException(
            "secret-unavailable",
            Foxwarm
                .Secrets.SecretUnavailableException.For("This provider", missing.Distinct())
                .Message,
            400
        );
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

    // Setup drafts may use ${secret:NAME} in the same fields as the saved configuration.
    private static JsonObject ResolveTransientSecrets(
        JsonObject provider,
        Foxwarm.Secrets.InstanceSecrets secrets
    )
    {
        var missing = new List<string>();
        try
        {
            var wrapped = secrets.Resolve(
                new JsonObject
                {
                    ["providers"] = new JsonObject { ["setup"] = provider.DeepClone() },
                },
                Foxwarm.Secrets.SecretSinks.Models,
                "Model settings",
                missing
            );
            if (missing.Count == 0)
                return (JsonObject)wrapped["providers"]!["setup"]!.DeepClone();
        }
        catch (Foxwarm.Secrets.SecretStoreLockedException)
        {
            missing.AddRange(Foxwarm.Secrets.SecretReferences.ReferencedNames(provider));
        }
        catch (InvalidDataException error)
        {
            throw Invalid(error.Message);
        }
        throw new SetupProviderRequestException(
            "secret-unavailable",
            Foxwarm
                .Secrets.SecretUnavailableException.For("This provider", missing.Distinct())
                .Message,
            400
        );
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
        using var request = new HttpRequestMessage(HttpMethod.Get, endpoint);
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
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(ListTimeoutMs);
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
            throw new SetupProviderRequestException(
                "timeout",
                "Provider model list request timed out.",
                504
            );
        }
        catch (Exception error)
        {
            throw new SetupProviderRequestException(
                "upstream",
                Foxwarm.Net.EgressFailure.Reason(error) is { } reason
                    ? "Provider model list request failed. " + reason
                    : "Provider model list request failed.",
                502
            );
        }
        using (response)
        {
            if (!response.IsSuccessStatusCode)
            {
                var status = (int)response.StatusCode;
                throw new SetupProviderRequestException(
                    "upstream",
                    status switch
                    {
                        401 => model.Token.Length == 0
                            ? $"The provider requires an API key ({status})."
                            : $"The provider rejected the API key ({status}).",
                        403 => $"The provider denied access with this API key ({status}).",
                        _ => $"Provider model list request failed ({status}).",
                    },
                    502
                );
            }
            JsonNode? payload;
            try
            {
                payload = await ReadBoundedJsonAsync(response, timeout.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                throw new SetupProviderRequestException(
                    "timeout",
                    "Provider model list request timed out.",
                    504
                );
            }
            catch (SetupProviderRequestException)
            {
                throw;
            }
            catch
            {
                throw new SetupProviderRequestException(
                    "invalid-response",
                    "Provider returned an invalid model list response.",
                    502
                );
            }
            if (payload is not JsonObject root || root["data"] is not JsonArray data)
                throw new SetupProviderRequestException(
                    "invalid-response",
                    "Provider returned an invalid model list response.",
                    502
                );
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

    private static async Task<JsonNode?> ReadBoundedJsonAsync(
        HttpResponseMessage response,
        CancellationToken cancellationToken
    )
    {
        if (response.Content.Headers.ContentLength is long length && length > ListMaxResponseBytes)
            throw new SetupProviderRequestException(
                "invalid-response",
                "Provider model list response is too large.",
                502
            );
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
        var buffer = new byte[8192];
        using var output = new MemoryStream();
        while (true)
        {
            var read = await stream.ReadAsync(buffer, cancellationToken);
            if (read == 0)
                break;
            if (output.Length + read > ListMaxResponseBytes)
                throw new SetupProviderRequestException(
                    "invalid-response",
                    "Provider model list response is too large.",
                    502
                );
            output.Write(buffer, 0, read);
        }
        string text;
        try
        {
            text = new UTF8Encoding(false, true).GetString(output.ToArray());
        }
        catch (DecoderFallbackException)
        {
            throw new SetupProviderRequestException(
                "invalid-response",
                "Provider returned an invalid model list response.",
                502
            );
        }
        try
        {
            return JsonNode.Parse(text);
        }
        catch (JsonException)
        {
            throw new SetupProviderRequestException(
                "invalid-response",
                "Provider returned an invalid model list response.",
                502
            );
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
