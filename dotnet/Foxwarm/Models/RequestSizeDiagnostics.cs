using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal static class RequestSizeDiagnostics
{
    internal sealed class WireSize
    {
        internal int? JsonBytes { get; set; }
        internal int? CompressedBytes { get; set; }
        internal bool Suffix { get; set; }

        internal string Summary() => JsonBytes is null ? ""
            : $" {(Suffix ? "Suffix" : "Full")} request: {JsonBytes} UTF-8 bytes"
                + (CompressedBytes is { } compressed ? $", {compressed} compressed" : "") + ".";
    }

    // Only a protocol signal permits replacing images in a compact plan. The older
    // text heuristic below also covers context-window errors and only drops the tail.
    internal static string? LimitCode(Exception error) => error switch
    {
        ResponsesHttpException http => HttpLimitCode(http),
        OpenAiResponsesTerminalException terminal =>
            terminal.Status == "413" ? "413" : LimitCode(terminal.Details) ?? Recognized(terminal.Code),
        ModelAttemptFailure failure => failure.LimitCode,
        _ => null,
    };

    private static string? HttpLimitCode(ResponsesHttpException error)
    {
        try
        {
            var code = LimitCode(JsonNode.Parse(error.ClassificationBody) as JsonObject);
            if (code is not null)
                return code;
        }
        catch (JsonException) { }
        return error.StatusCode == System.Net.HttpStatusCode.RequestEntityTooLarge ? "413" : null;
    }

    private static string? Recognized(string? value)
    {
        if (value is null or { Length: > 48 })
            return null;
        return value.Replace("_", "").Replace("-", "").ToLowerInvariant() switch
        {
            "413" or "requesttoolarge" or "requestbodytoolarge" or "requestentitytoolarge"
                or "payloadtoolarge" or "requestpayloadtoolarge" or "requestsizelimitexceeded"
                or "requestsizeexceeded" => value,
            "toomanyimages" => "too_many_images",
            _ => null,
        };
    }

    internal static string? LimitCode(JsonObject? envelope)
    {
        static string? Code(JsonObject? error)
        {
            if (error is null)
                return null;
            foreach (var name in new[] { "code", "type", "status", "status_code" })
            {
                if (error[name] is JsonValue value && Recognized(value.ToString()) is { } code)
                    return code;
            }
            return null;
        }

        return Code(envelope) ?? Code(envelope?["error"] as JsonObject);
    }

    internal static string Details(
        WireSize wire,
        Foxwarm.Images.ImageRequestBudget? budget,
        CompactPlannerHistory? planner,
        string? status,
        string? code
    ) => "\n"
        + (status is null ? "" : $"HTTP {status}. ")
        + (code is null || code == status ? "" : $"Request size rejection: {code}. ")
        + budget?.Summary()
        + wire.Summary()
        + (planner is null ? "" : $" Planner tail: {planner.IncludesTail}, labels only: {planner.OmitImages}.");

    // A body-size rejection or a rate limit cannot be repaired by rewriting history.
    // Match provider context signals separately from the broader diagnostic heuristic.
    internal static bool ContextRejected(string? message) => message is not null && Regex.IsMatch(
        message,
        @"context[_ -](?:length|window|limit)[_ -]exceeded|exceed_context_size|maximum context length is"
            + @"|(?:prompt|input) (?:is )?too long|too many tokens in (?:the )?(?:input|prompt)"
            + @"|(?:request|input|prompt|tokens?).{0,100}(?:exceeds?|larger than|longer than).{0,40}context (?:size|length|window|limit)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    );

    internal static int? ReportedLimit(string message)
    {
        var match = Regex.Match(message,
            @"(?:maximum context length is |(?:available|max) context size \(|tokens >\s*)([0-9]+) (?:tokens|maximum)\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        return int.TryParse(match.Groups[1].Value, out var limit) && limit > 0 ? limit : null;
    }

    internal static bool IsSizeFailure(ModelAttemptFailure failure) =>
        failure.Status == "413"
        || Regex.IsMatch(
            failure.Message,
            @"context[_ -](length|window|limit)|maximum context|too many tokens|token limit|(?:prompt|request|input|payload|message).{0,40}(?:too (?:large|long)|exceed)|(?:too (?:large|long)).{0,40}(?:prompt|request|input)",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
        );

    internal static string Breakdown(
        string instructions,
        string baseInstructions,
        JsonArray? tools,
        RequestHistory history,
        int audioTokensPerSecond
    )
    {
        // Session callers compose the unchanged base followed by the saved memory snapshot.
        // Low-level callers without that composition have only base instructions.
        var memory = "";
        if (instructions.StartsWith(baseInstructions, StringComparison.Ordinal))
        {
            var suffix = instructions[baseInstructions.Length..];
            if (baseInstructions.Length > 0 && suffix.StartsWith("\n\n", StringComparison.Ordinal))
                suffix = suffix[2..];
            if (ConditionalMemory.ReadCurrentModelSnapshotId(suffix) is not null)
                memory = suffix;
        }
        var baseTokens = CompactCandidateBuilder.Tokens(
            memory.Length == 0 ? instructions : baseInstructions
        );
        var memoryTokens = CompactCandidateBuilder.Tokens(memory);
        var toolTokens = tools is { Count: > 0 }
            ? CompactCandidateBuilder.Tokens(tools.ToJsonText())
            : 0;
        var remainder = RequestHistoryRepair
            .SelectAndRepair(history)
            .Messages.Sum(message =>
                Foxwarm.Images.ImageTokenEstimate.Message(message, audioTokensPerSecond).Tokens
            );
        return $"Estimated request tokens: base instructions {baseTokens}; memory snapshot {memoryTokens}; tool declarations {toolTokens}; history/request remainder {remainder}; total {baseTokens + memoryTokens + toolTokens + remainder}.";
    }
}
