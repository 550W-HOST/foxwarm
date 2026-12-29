using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.CliNode;

internal sealed partial class NodeExecManager
{
    internal static (double Seconds, string? Warning) Timeout(JsonNode? value) =>
        ExecOutput.Timeout(value);

    internal static string CompletedDuration(JsonObject entry, JsonObject status) =>
        ExecOutput.CompletedDuration(entry, status);

    internal static Task<string> Foreground(
        JsonObject entry,
        JsonObject status,
        string? warning,
        JsonObject? outcome = null
    ) => ExecOutput.Foreground(entry, status, warning, outcome: outcome);

    internal Task<string> BackgroundOutput(
        JsonObject entry,
        double seconds,
        string? warning,
        bool stopped,
        JsonObject? outcome = null
    ) => ExecOutput.BackgroundOutput(entry, seconds, warning, stopped, Now(), outcome: outcome);

    internal static Task<string> ResolvedCwd(JsonObject entry) => ExecOutput.ResolvedCwd(entry);

    internal static Task<JsonObject> Result(
        JsonObject entry,
        JsonObject? status,
        string output,
        bool programmatic
    ) => ExecOutput.Result(entry, status, output, programmatic);

    internal static Task<string> Completion(JsonObject entry, JsonObject status) =>
        ExecOutput.Completion(entry, status);
}
