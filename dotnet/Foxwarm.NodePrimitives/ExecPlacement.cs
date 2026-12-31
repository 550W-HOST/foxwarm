using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

// Display/audit evidence of where one exec ran and how it ended. It never commits Session cwd or
// grants authority, and it is removed before a model request.
internal static class ExecPlacement
{
    internal const string Field = "__foxwarmExecPlacement";
    internal const string Feature = "execPlacement";
    private const int MaxPath = 4096;

    private const long MaxSafeInteger = 9007199254740991;

    internal static JsonObject Create(
        string cwd,
        string cwdSource,
        string execId,
        string logPath,
        string? finalCwd = null,
        JsonObject? outcome = null
    )
    {
        var value = new JsonObject
        {
            ["cwd"] = cwd,
            ["cwdSource"] = cwdSource,
            ["execId"] = execId,
            ["logPath"] = logPath,
        };
        if (finalCwd is not null)
            value["finalCwd"] = finalCwd;
        AddOutcome(value, outcome);
        return value;
    }

    // `state` is completed, stopped (someone stopped it) or background (it left the foreground
    // and still runs). `outputTruncated` says the log holds more than the result, `omittedLines`
    // how many whole lines when that was counted.
    internal static void AddOutcome(JsonObject placement, JsonObject? outcome)
    {
        if (
            outcome?["state"] is not JsonValue scalar
            || !scalar.TryGetValue<string>(out var state)
            || state is not ("completed" or "stopped" or "background")
        )
            return;
        placement["state"] = state;
        if (state != "background" && Integer(outcome["exitCode"]) is { } exitCode)
            placement["exitCode"] = exitCode;
        if (outcome["outputTruncated"] is not JsonValue flag || !flag.TryGetValue<bool>(out var truncated) || !truncated)
            return;
        placement["outputTruncated"] = true;
        if (Integer(outcome["omittedLines"]) is > 0 and var lines)
            placement["omittedLines"] = lines;
    }

    private static long? Integer(JsonNode? value) =>
        ExecOutput.Number(value) is var number && Math.Abs(number) <= MaxSafeInteger && number == Math.Truncate(number)
            ? (long)number
            : null;

    // Accepts only the bounded peer shape; anything else is treated as absent.
    internal static JsonObject? Parse(JsonNode? raw)
    {
        if (raw is not JsonObject value)
            return null;
        string? Path(string key, bool required)
        {
            var node = value[key];
            if (node is null)
                return required ? throw new InvalidDataException() : null;
            var text =
                node is JsonValue scalar && scalar.TryGetValue<string>(out var s)
                    ? s
                    : throw new InvalidDataException();
            if (text.Length is 0 or > MaxPath || text.Contains('\0'))
                throw new InvalidDataException();
            return text;
        }
        try
        {
            var source = Path("cwdSource", true);
            if (source is not ("explicit" or "session" or "default"))
                return null;
            var execId = Path("execId", true)!;
            if (execId.Length > 128)
                return null;
            return Create(
                Path("cwd", true)!,
                source,
                execId,
                Path("logPath", true)!,
                Path("finalCwd", false),
                value
            );
        }
        catch (InvalidDataException)
        {
            return null;
        }
    }
}
