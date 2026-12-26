using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;

namespace Foxwarm.Tools;

// Canonical history may already contain restored private values. Keep a bounded window of
// provider proposals on the live owner instead of granting scripts access to that history.
internal sealed class PreviousToolCalls
{
    private const int MaxBytes = 2 * 1024 * 1024;
    private readonly Queue<(string Id, string Reference, byte[] Data)> recent = new();
    private int bytes;

    internal void Remember(string id, string name, JsonObject args, JsonObject? response)
    {
        var descriptor = new JsonObject { ["name"] = name, ["args"] = args };
        var data = System.Text.Encoding.UTF8.GetBytes(descriptor.ToJsonText());
        if (data.Length > MaxBytes)
            return;
        var reference = "retry_" + Guid.NewGuid().ToString("N")[..12];
        lock (recent)
        {
            while (recent.Count >= 64 || bytes + data.Length > MaxBytes)
                bytes -= recent.Dequeue().Data.Length;
            recent.Enqueue((id, reference, data));
            bytes += data.Length;
        }
        if (response?["error"] is not null && data.Length >= 1024)
            response["retry"] = $"In run_script: c = previous_call('{reference}'); # edit c['args'], then call_tool(c)";
    }

    internal JsonNode? Get(string reference, ToolScriptDataBudget budget)
    {
        byte[]? data;
        lock (recent)
            data = recent.LastOrDefault(item => item.Reference == reference || item.Id == reference).Data;
        if (data is null)
            throw new InvalidDataException("No recent tool call with that reference in this Session.");
        return budget.ParseJson(data);
    }
}