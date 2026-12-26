using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;

namespace Foxwarm.Tools;

// Canonical history may already contain restored private values. Keep a bounded window of
// provider proposals on the live owner instead of granting scripts access to that history.
internal sealed partial class PreviousToolCalls
{
    private const int MaxBytes = 2 * 1024 * 1024;
    private sealed record Entry(
        string Id, string Reference, string Name, byte[] Data,
        Dictionary<string, string> Originals, int Size
    );

    private readonly Queue<Entry> recent = new();
    private int bytes;

    [GeneratedRegex(@"\[\[PRIVATE_[0-9a-f]+\]\]", RegexOptions.CultureInvariant)]
    private static partial Regex Placeholder();

    internal void Remember(
        string id, string name, JsonObject args, JsonObject? response,
        IReadOnlyDictionary<string, string>? registered = null
    )
    {
        var descriptor = new JsonObject { ["name"] = name, ["args"] = args };
        var data = Encoding.UTF8.GetBytes(descriptor.ToJsonText());
        if (data.Length > MaxBytes)
            return;
        // Keep only pairs used in this proposal. The instance-wide known set cannot grant
        // restoration authority, nor can another call made in the same provider attempt.
        var originals = new Dictionary<string, string>(StringComparer.Ordinal);
        if (registered is { Count: > 0 })
            SecretSinks.Walk(args, [], (_, text) =>
            {
                foreach (Match match in Placeholder().Matches(text))
                    if (registered.TryGetValue(match.Value, out var original))
                        originals[match.Value] = original;
            });
        var size = data.Length + originals.Values.Sum(value => (long)Encoding.UTF8.GetByteCount(value));
        if (size > MaxBytes)
            return;
        var reference = "retry_" + Guid.NewGuid().ToString("N")[..12];
        lock (recent)
        {
            while (recent.Count >= 64 || bytes + size > MaxBytes)
                bytes -= recent.Dequeue().Size;
            recent.Enqueue(new(id, reference, name, data, originals, (int)size));
            bytes += (int)size;
        }
        if (response is not null && data.Length >= 1024
            && (response["error"] is not null || SessionCatalog.Flag(response["isError"]) == true))
            response["retry"] = $"In run_script: c = previous_call('{reference}'); # edit c['args'], then call_tool(c)";
    }

    private const string Missing = "No tool call with that reference is available. Recent calls are kept only until this Session is unloaded or the server restarts.";

    internal JsonNode? Get(string reference, ToolScriptDataBudget budget, JsonObject record)
    {
        Entry entry;
        lock (recent)
            entry = recent.LastOrDefault(item => item.Reference == reference)
                ?? recent.LastOrDefault(item => item.Id == reference)
                ?? throw new InvalidDataException(Missing);
        var descriptor = budget.ParseJson(entry.Data);
        // A waiting run may resume later. Only opaque references, never originals, travel
        // with it. A missing cache entry must fail rather than write literal placeholders.
        if (entry.Originals.Count > 0)
        {
            var masks = (record["previousCallMasks"] ??= new JsonObject()).AsObject();
            foreach (var mask in entry.Originals.Keys)
                (masks[mask] ??= new JsonObject())[entry.Name] = entry.Reference;
        }
        if (SecretMarkerGuard.Contains(descriptor, _ => true))
            record["previousCallSecretMask"] = true;
        return descriptor;
    }

    internal Dictionary<string, string> Restore(
        JsonObject record, string name, JsonObject args, ToolScriptDataBudget budget
    )
    {
        if (record["previousCallSecretMask"] is not null)
            SecretMarkerGuard.Require(args, _ => true);
        var used = new Dictionary<string, string>(StringComparer.Ordinal);
        if (record["previousCallMasks"] is not JsonObject masks)
            return used;
        string Original(Match match)
        {
            if (masks[match.Value] is not JsonObject tools)
                return match.Value;
            if (SessionWait.Text(tools[name]) is not { } reference)
                throw new InvalidDataException("Retry private arguments with the original tool.");
            if (!used.TryGetValue(match.Value, out var original))
            {
                Entry? entry;
                lock (recent)
                    entry = recent.FirstOrDefault(item => item.Reference == reference);
                if (entry is null || !entry.Originals.TryGetValue(match.Value, out original))
                    throw new InvalidDataException(Missing);
                used[match.Value] = original;
            }
            budget.Charge(2L * original.Length);
            return original;
        }
        Transform(args, text => Placeholder().Replace(text, Original));
        return used;
    }

    internal static JsonNode? Transform(JsonNode? value, Func<string, string> replace)
    {
        if (SessionWait.Text(value) is string text)
            return JsonValue.Create(replace(text));
        if (value is JsonObject obj)
            for (var i = 0; i < obj.Count; i++)
            {
                var child = obj.GetAt(i).Value;
                var changed = Transform(child, replace);
                if (changed != child)
                    obj.SetAt(i, changed);
            }
        if (value is JsonArray array)
            for (var i = 0; i < array.Count; i++)
            {
                var changed = Transform(array[i], replace);
                if (changed != array[i])
                    array[i] = changed;
            }
        return value;
    }
}
