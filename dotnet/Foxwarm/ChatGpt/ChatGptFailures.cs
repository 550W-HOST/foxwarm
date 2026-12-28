using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.ChatGpt;

/// <summary>Meaning of the plan API's errors, for the model request owner.</summary>
internal static class ChatGptFailures
{
    internal const string SignIn = "chatgpt-sign-in";
    internal const string Verification = "chatgpt-verification";
    internal const string UsageLimit = "chatgpt-usage-limit";
    internal const string NotEligible = "chatgpt-not-eligible";
    internal const string Unsupported = "chatgpt-unsupported";
    private const string Prefix = "subscription_sharing_";

    /// <summary>A failure to get a token, before anything was sent.</summary>
    internal static ModelAttemptFailure Access(Exception error) =>
        error is ChatGptException
            ? new ModelAttemptFailure(
                error.Message,
                "request-error",
                false,
                false,
                cause: (error as ChatGptException)?.Code == ChatGptException.SignInRequired
                    ? SignIn
                    : null
            )
            {
                BeforeSend = true,
            }
            : new ModelAttemptFailure(
                "ChatGPT's sign-in couldn't be renewed. " + error.Message,
                "request-error",
                true,
                true,
                inner: error
            )
            {
                BeforeSend = true,
            };

    /// <summary>The failure of a request made outside the request owner's attempts.</summary>
    internal static ModelAttemptFailure Of(Exception error) =>
        Classify(
            error,
            error switch
            {
                ModelAttemptFailure known => known,
                ResponsesHttpException { StatusCode: { } status } http => ModelAttemptFailure.Http(
                    (int)status,
                    http.ClassificationBody
                ),
                _ => new ModelAttemptFailure(error.Message, "request-error", true, true),
            }
        );

    /// <summary>
    /// Names the plan's reason for a failed attempt. Failures with a cause aren't repeated; the
    /// others, such as a temporary usage outage, keep the ordinary retries.
    /// <c>authentication</c> means the token was rejected and may be renewed once.
    /// </summary>
    internal static ModelAttemptFailure Classify(Exception error, ModelAttemptFailure failure)
    {
        var (code, param) = Read(error);
        var status = failure.Status ?? (error as OpenAiResponsesTerminalException)?.Status;
        var cause = code switch
        {
            Prefix + "usage_limit_exceeded" => UsageLimit,
            Prefix + "user_not_eligible" => NotEligible,
            Prefix + "invalid_user" => "authentication",
            Prefix + "unsupported_capability" => Unsupported,
            _ => failure.Cause ?? status switch
            {
                "401" => "authentication",
                "403" => "permission",
                _ => null,
            },
        };
        if (cause is null || cause == failure.Cause)
            return failure;
        var message =
            param is not null && !failure.Message.Contains(param, StringComparison.Ordinal)
                ? failure.Message + " (" + param + ")"
                : failure.Message;
        return new(message, failure.Kind, false, failure.Countable, status, error, cause)
        {
            LimitCode = failure.LimitCode,
            Stop = failure.Stop,
        };
    }

    private static (string? Code, string? Param) Read(Exception error)
    {
        if (error is OpenAiResponsesTerminalException terminal)
            return (terminal.Code, SessionWait.Text(terminal.Details?["param"]));
        if (error is not ResponsesHttpException http)
            return default;
        JsonNode? body;
        try
        {
            body = JsonNode.Parse(http.ClassificationBody);
        }
        catch (JsonException)
        {
            return default;
        }
        // Errors before the stream starts can also be {"detail": ...}, such as
        // {"detail":{"error_code":"invalid_token"}} for a revoked token.
        var detail = (body as JsonObject)?["error"] ?? (body as JsonObject)?["detail"] ?? body;
        return detail is JsonObject value
            ? (
                SessionWait.Text(value["code"]) ?? SessionWait.Text(value["error_code"]),
                SessionWait.Text(value["param"])
            )
            : (SessionWait.Text(detail), null);
    }
}
