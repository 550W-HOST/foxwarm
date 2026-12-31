using System.Globalization;
using System.Net.Sockets;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed class ModelPreparationException(string message, Exception? inner = null)
    : Exception(message, inner);

internal sealed class ModelAttemptFailure(
    string message,
    string kind,
    bool retryable,
    bool countable,
    string? status = null,
    Exception? inner = null,
    string? cause = null
) : Exception(message, inner)
{
    internal string Kind { get; } = kind;
    internal bool Retryable { get; } = retryable;
    internal bool Countable { get; } = countable;
    internal string? Status { get; } = status;
    internal string? LimitCode { get; init; }
    internal bool ContextRejected { get; init; }
    internal ModelStop? Stop { get; init; }

    /// <summary>The message is a provider's body cut at the diagnostic limit.</summary>
    internal bool Truncated { get; init; }

    /// <summary>The attempt ended before its request was prepared, so nothing was sent.</summary>
    internal bool BeforeSend { get; init; }

    /// <summary>
    /// A provider configuration problem that repeating the same request cannot repair:
    /// <c>authentication</c>, <c>permission</c> or <c>model-not-found</c>. The request owner
    /// refines <c>authentication</c> to <c>missing-api-key</c> when the leaf sent no key.
    /// </summary>
    internal string? Cause { get; } = cause;

    /// <summary>
    /// A local policy refusal says nothing about the provider, so it isn't retried or counted.
    /// </summary>
    internal bool PolicyRefusal { get; private init; }

    internal PlatformBudgetFailure? Platform { get; private init; }

    internal static ModelAttemptFailure PlatformRefusal(string message, PlatformBudgetFailure failure) =>
        new(message, "platform-budget", false, false) { PolicyRefusal = true, Platform = failure };

    internal static ModelAttemptFailure Refused(Exception denied, string? prefix = null) =>
        new((prefix is null ? "" : prefix + " ") + denied.Message, "request-error", false, false, null, denied)
        {
            PolicyRefusal = true,
        };

    internal static ModelAttemptFailure Empty(ModelStop? stop = null) =>
        new("Selected model disallows an empty completed response.", "response-error", true, true) { Stop = stop };

    internal static ModelAttemptFailure GeneratedImageFailure(string message) =>
        new(message, "response-error", false, false);

    internal static ModelAttemptFailure Http(int status, string body)
    {
        var (retryable, countable) = ClassifyHttp(status, body);
        var (diagnostic, truncated) = DiagnosticBody(body);
        return new ModelAttemptFailure(
            body.Length == 0
                ? "HTTP " + status
                : Foxwarm.Images.ImageTransport.DiagnosticBody(diagnostic),
            "http-error",
            retryable,
            countable,
            status.ToString(CultureInfo.InvariantCulture),
            cause: ConfigurationCause(status, body)
        ) { ContextRejected = RequestSizeDiagnostics.ContextRejected(body), Truncated = truncated };
    }

    /// <summary>
    /// Identifies provider rejections caused by the configured key, account access or model ID.
    /// Other statuses, including 404 without a model-specific body, keep ordinary retry handling.
    /// </summary>
    internal static string? ConfigurationCause(int status, string body) =>
        ModelNotFound(body) ? "model-not-found"
        : KeyRejected(status, body) ? "authentication"
        : status == 403 ? "permission"
        : null;

    /// <summary>
    /// The provider refused the key itself. Some answer 400 instead of 401 (xAI "Incorrect API key
    /// provided", Google "Please pass a valid API key"), which only the error's own code or a clear
    /// refusal in its message tells apart from other bad requests. An error about a parameter or the
    /// account's quota isn't one, whatever it mentions.
    /// </summary>
    internal static bool KeyRejected(int status, string body)
    {
        if (status != 400)
            return status == 401;
        const RegexOptions flags = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
        var (codes, message, parameter) = ErrorFields(body);
        if (
            parameter
            || codes.Any(code => Regex.IsMatch(code, "quota|billing|credit|payment|balance|param", flags))
            || Regex.IsMatch(message, "\\b(quota|billing|credits?|balance|free tier|parameter|schema)\\b", flags)
        )
            return false;
        return codes.Any(code =>
                Regex.IsMatch(
                    code,
                    "^(invalid_api_key|incorrect_api_key|api_key_invalid|invalid_authentication(_error)?|authentication_error)$",
                    flags
                )
            )
            || Regex.IsMatch(
                message,
                "\\b(incorrect|invalid) api[ _-]?key\\b"
                    + "|\\bapi[ _-]?key( is| was)? (not valid|invalid|incorrect)\\b"
                    + "|\\bplease (pass|provide|use) a valid api[ _-]?key\\b",
                flags
            );
    }

    // The error's own codes and message. A provider can repeat the request elsewhere in the body, so
    // nothing outside these fields counts. Plain text is all message; JSON that was cut off tells nothing.
    private static (List<string> Codes, string Message, bool Parameter) ErrorFields(string body)
    {
        JsonNode? root;
        try
        {
            root = JsonNode.Parse(body);
        }
        catch (System.Text.Json.JsonException)
        {
            return ([], body.TrimStart() is ['{' or '[', ..] ? "" : body, false);
        }
        if (root is JsonArray { Count: > 0 } list)
            root = list[0];
        if (root is not JsonObject outer)
            return ([], SessionWait.Text(root) ?? "", false);
        var error = outer["error"] as JsonObject;
        var details = (error?["details"] as JsonArray ?? []).OfType<JsonObject>();
        var codes = new[] { outer["code"], outer["type"], error?["code"], error?["type"], error?["status"] }
            .Concat(details.Select(detail => detail["reason"]))
            .Select(SessionWait.Text)
            .OfType<string>()
            .ToList();
        var message = new[] { outer["error"], outer["message"], outer["detail"], error?["message"] }
            .Select(SessionWait.Text)
            .OfType<string>();
        var parameter = SessionWait.Text(error?["param"] ?? outer["param"]);
        return (codes, string.Join('\n', message), parameter is { Length: > 0 } && !parameter.Contains("key", StringComparison.OrdinalIgnoreCase));
    }

    // Presentation only. These causes must not exhaust a target, change the retry budget,
    // or suppress a planner's recovery with a smaller input.
    internal string? RequestCause(Exception error, bool bodyLimit)
    {
        if (PolicyRefusal || Cause is not null || error is OperationCanceledException or TimeoutException)
            return null;
        if (Kind == "request-error" && IsConnectionFailure(error))
            return "connection-failed";
        if (bodyLimit || error is OpenAiResponsesTerminalException { Code: "context_length_exceeded" })
            return "context-length-exceeded";
        return Status is null or "400" or "413" or "422" && RequestSizeDiagnostics.IsSizeFailure(this)
            ? "context-length-exceeded"
            : null;
    }

    internal static bool IsConnectionFailure(Exception? error)
    {
        for (; error is not null; error = error.InnerException)
        {
            if (error is HttpRequestException
                { HttpRequestError: HttpRequestError.NameResolutionError or HttpRequestError.SecureConnectionError }
                or System.Security.Authentication.AuthenticationException)
                return true;
            if (error is SocketException socket && socket.SocketErrorCode is
                SocketError.ConnectionRefused or SocketError.HostNotFound or SocketError.TryAgain
                or SocketError.NoData or SocketError.NoRecovery)
                return true;
        }
        return false;
    }

    internal static string ConfigurationExplanation(string cause, ConcreteHostModel leaf) =>
        cause switch
        {
            "missing-api-key" => $"No API key is set for the {leaf.ProviderKey} provider.",
            "authentication" => $"The {leaf.ProviderKey} provider rejected the API key.",
            "permission" =>
                $"The {leaf.ProviderKey} provider denied access to the model {leaf.UpstreamModelId}.",
            "model-not-found" =>
                $"The {leaf.ProviderKey} provider does not recognize the model {leaf.UpstreamModelId}.",
            Foxwarm.ChatGpt.ChatGptFailures.SignIn =>
                "ChatGPT is disconnected. Sign in again in Management Center › Models.",
            Foxwarm.ChatGpt.ChatGptFailures.Verification =>
                "ChatGPT couldn't verify your sign-in. Try again later. If this keeps happening, sign out of ChatGPT in model settings and sign in again.",
            Foxwarm.ChatGpt.ChatGptFailures.UsageLimit =>
                "You've reached a ChatGPT plan usage limit. Check https://chatgpt.com/settings/usage and try again once it resets.",
            Foxwarm.ChatGpt.ChatGptFailures.NotEligible =>
                "This ChatGPT account can't use its plan in Foxwarm.",
            Foxwarm.ChatGpt.ChatGptFailures.Unsupported =>
                "The ChatGPT plan doesn't support something in this request.",
            _ => $"The {leaf.ProviderKey} provider rejected the request.",
        };

    // The diagnostic carrier stays bounded; classification consumes the complete
    // provider error, whose structured code may follow a long message.
    internal static (string Body, bool Truncated) DiagnosticBody(string body)
    {
        const int limit = 64 * 1024;
        if (System.Text.Encoding.UTF8.GetByteCount(body) <= limit)
            return (body, false);
        var bytes = System.Text.Encoding.UTF8.GetBytes(body);
        return (System.Text.Encoding.UTF8.GetString(bytes, 0, limit), true);
    }

    internal static (bool Retryable, bool Countable) ClassifyHttp(int status, string body)
    {
        if (ModelNotFound(body) || KeyRejected(status, body))
            return (true, true);
        if (status is 400 or 413 or 422)
            return (false, false);
        if (status is 401 or 403 or 404 or 408 or 429 or 529 || status is >= 500 and <= 599)
            return (true, true);
        return (true, false);
    }

    private static bool ModelNotFound(string body)
    {
        var strings = new List<string>();
        var codes = new List<string>();
        void Collect(JsonNode? node, int depth)
        {
            if (depth > 8 || node is null)
                return;
            if (node is JsonValue value && value.TryGetValue<string>(out var text))
            {
                strings.Add(text);
                var trimmed = OpenAIRequestText.Trim(text);
                if (depth < 8 && (trimmed.StartsWith('{') || trimmed.StartsWith('[')))
                {
                    try
                    {
                        Collect(JsonNode.Parse(trimmed), depth + 1);
                    }
                    catch (System.Text.Json.JsonException) { }
                }
            }
            else if (node is JsonArray array)
                foreach (var item in array)
                    Collect(item, depth + 1);
            else if (node is JsonObject obj)
                foreach (var (key, item) in obj)
                {
                    if (
                        key is "code" or "type"
                        && item is JsonValue scalar
                        && scalar.TryGetValue<string>(out var code)
                    )
                        codes.Add(code);
                    Collect(item, depth + 1);
                }
        }
        Collect(JsonValue.Create(body), 0);
        if (
            codes.Any(code =>
                Regex.IsMatch(
                    Regex.Replace(code.ToLowerInvariant(), "[^a-z0-9]+", "_"),
                    "^(model_(not_found|does_not_exist)(_error)?|unknown_model(_error)?)$",
                    RegexOptions.CultureInvariant
                )
            )
        )
            return true;
        const RegexOptions flags =
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.ECMAScript;
        var all = string.Join('\n', strings);
        if (
            Regex.IsMatch(
                all,
                "\\bmodel([\\s_-]+)not([\\s_-]+)found\\b|\\bno\\s+such\\s+model\\b",
                flags
            )
        )
            return true;
        // Anthropic reports an unknown model as not_found_error with the message "model: <id>".
        if (
            codes.Contains("not_found_error")
            && strings.Any(text => Regex.IsMatch(text, "^\\s*model:\\s*\\S", flags))
        )
            return true;
        var name = "(?:\"[^\"]{1,200}\"|'[^']{1,200}'|`[^`]{1,200}`|[^\\s,;:]{1,200})";
        if (
            Regex.IsMatch(
                all,
                "\\b(?:the\\s+|requested\\s+)?model\\s+"
                    + name
                    + "\\s+(?:(?:was\\s+)?not\\s+found|does\\s+not\\s+exist)\\b",
                flags
            )
        )
            return true;
        foreach (var text in strings)
        {
            var match = Regex.Match(text, "\\bunknown\\s+model\\b", flags);
            if (!match.Success)
                continue;
            var suffix = OpenAIRequestText.Trim(text[(match.Index + match.Length)..]);
            if (suffix.Length == 0 || ".:;,\"'`".Contains(suffix[0]))
                return true;
            var token = Regex.Split(suffix, "\\s|[,;]", flags)[0].TrimEnd('.', '!', '?');
            if (Regex.IsMatch(token, "[0-9]|[/_-]|\\.[A-Za-z0-9]", RegexOptions.CultureInvariant))
                return true;
        }
        return false;
    }

    internal static string Summary(string message)
    {
        var text = Regex.Replace(message, "[\\r\\n\\t]+", " ", RegexOptions.CultureInvariant);
        var elements = StringInfo.GetTextElementEnumerator(text);
        var count = 0;
        var end = text.Length;
        while (elements.MoveNext())
            if (++count > 240)
            {
                end = elements.ElementIndex;
                break;
            }
        return end == text.Length ? text : text[..end] + "…";
    }
}

internal sealed record ModelRetryEvent(
    int Attempt,
    int MaxRetries,
    string Kind,
    string Reason,
    string ModelId,
    string? VirtualModelKey,
    string? Status = null,
    int? NextAttempt = null,
    int? DelayMs = null,
    bool Final = false,
    string? Cause = null,
    string? Explanation = null,
    // The transient identity of the backoff that follows this failure, for Retry now. Never persisted.
    string? WaitId = null,
    PlatformBudgetFailure? Platform = null,
    string? Host = null
)
{
    /// <summary>The kind of failure in fixed words (<see cref="ModelFault"/>).</summary>
    internal string? Fault { get; init; }

    internal JsonObject ToJson()
    {
        var value = new JsonObject
        {
            ["attempt"] = Attempt,
            ["maxRetries"] = MaxRetries,
            ["kind"] = Kind,
            ["reason"] = Reason,
            ["status"] = Status,
            ["modelId"] = ModelId,
            ["virtualModelKey"] = VirtualModelKey,
            ["nextAttempt"] = NextAttempt,
            ["delayMs"] = DelayMs,
            ["final"] = Final,
        };
        if (Cause is not null)
        {
            value["cause"] = Cause;
            if (Explanation is not null)
                value["explanation"] = Explanation;
            if (Host is not null)
                value["host"] = Host;
        }
        Platform?.WriteTo(value);
        return value;
    }

    /// <summary>Specific guidance for text-only clients, when available.</summary>
    internal string? UserMessage()
    {
        if (Platform is not null)
            return Final ? Reason : "Trying another model.";
        if (!Final || Explanation is null)
            return null;
        var response = Status is null ? Reason : Status + ": " + Reason;
        if (Cause is ChatGpt.ChatGptFailures.UsageLimit or ChatGpt.ChatGptFailures.SignIn or ChatGpt.ChatGptFailures.Verification)
            return $"{Explanation}\nProvider response: {response}";
        return $"{Explanation} Check Management Center › Models.\nProvider response: {response}";
    }
}

internal sealed class ModelRequestException(
    string message,
    ModelRetryEvent final,
    ModelRequestScope scope = ModelRequestScope.LowLevel
) : Exception(message)
{
    internal ModelRetryEvent Final { get; } = final;
    internal ModelRequestScope Scope { get; } = scope;
    internal bool TerminalNoticeDelivered { get; set; }
    internal bool ContextRejected { get; init; }
    internal ModelStop? Stop { get; init; }
}
