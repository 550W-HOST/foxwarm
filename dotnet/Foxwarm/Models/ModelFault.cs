using System.Net;
using System.Net.WebSockets;
using System.Text.Json;
using Foxwarm.ChatGpt;

namespace Foxwarm.Models;

/// <summary>
/// The kind of a failed attempt in fixed words. A Session's status shows it to readers who may not
/// see the conversation, so nothing the provider wrote is in it except a checked HTTP status.
/// </summary>
internal static class ModelFault
{
    internal const string TimedOut = "timed out";
    internal const string ConnectionFailed = "connection failed";
    internal const string ConnectionLost = "connection lost";
    internal const string RateLimited = "rate limited";
    internal const string InvalidResponse = "invalid response";
    internal const string IncompleteResponse = "incomplete response";
    internal const string ProviderError = "provider error";
    internal const string RequestTooLarge = "request too large";
    internal const string RedactionFailed = "text redaction failed";
    internal const string AddressBlocked = "address blocked";
    internal const string PlatformUnavailable = "platform model unavailable";
    internal const string RequestFailed = "request failed";

    /// <summary>A configuration or account cause, which names the failure better than its status.</summary>
    internal static string? OfCause(string? cause) =>
        cause switch
        {
            "missing-api-key" => "no API key",
            "authentication" => "API key rejected",
            "permission" => "access denied",
            "model-not-found" => "model not found",
            "connection-failed" => ConnectionFailed,
            "context-length-exceeded" => "context too long",
            ChatGptFailures.SignIn or ChatGptFailures.Verification => "ChatGPT sign-in failed",
            ChatGptFailures.UsageLimit => "ChatGPT usage limit reached",
            ChatGptFailures.NotEligible => "ChatGPT plan not eligible",
            ChatGptFailures.Unsupported => "not supported by the ChatGPT plan",
            _ => null,
        };

    internal static string Of(ModelAttemptFailure failure, Exception? error)
    {
        if (failure.Platform is not null)
            return PlatformUnavailable;
        if (failure.PolicyRefusal)
            return AddressBlocked;
        if (failure.Kind == "text-redaction")
            return RedactionFailed;
        var terminal = error as OpenAiResponsesTerminalException;
        if (Status(failure.Status ?? terminal?.Status) is { } status)
            return status == "429" ? "HTTP 429 (rate limited)" : "HTTP " + status;
        if (terminal?.TerminalKind == "response.incomplete")
            return IncompleteResponse;
        if (terminal?.Code is "rate_limit_exceeded")
            return RateLimited;
        if (failure.LimitCode is not null)
            return RequestTooLarge;
        return Of(error) ?? (failure.Kind == "response-error" ? InvalidResponse : RequestFailed);
    }

    private static string? Of(Exception? error)
    {
        var lost = false;
        for (; error is not null; error = error.InnerException)
            switch (error)
            {
                case OperationCanceledException or TimeoutException:
                    return TimedOut;
                case Foxwarm.Net.EgressCertificateException:
                case var refused when ModelAttemptFailure.IsConnectionFailure(refused):
                case HttpRequestException { HttpRequestError: HttpRequestError.ConnectionError }:
                    return ConnectionFailed;
                // The cause can say more: a timeout, for instance.
                case ResponsesStreamReadException or HttpRequestException:
                    lost = true;
                    break;
                case ResponsesStreamException { Category: ResponsesStreamErrorCategory.ProviderTerminal }:
                    return ProviderError;
                case ResponsesStreamException { Category: ResponsesStreamErrorCategory.MalformedSseEventJson } or JsonException:
                    return InvalidResponse;
                case ResponsesStreamException or IOException or WebSocketException:
                    return ConnectionLost;
                // Chat Completions and Anthropic streams report the provider's error this way.
                case InvalidDataException:
                    return ProviderError;
            }
        return lost ? ConnectionLost : null;
    }

    private static string? Status(string? value) =>
        value is ['3' or '4' or '5', >= '0' and <= '9', >= '0' and <= '9'] ? value : null;
}
