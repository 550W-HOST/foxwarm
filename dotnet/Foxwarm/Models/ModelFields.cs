using System.Text.Json.Nodes;

namespace Foxwarm.Models;

// Ordinary leaf settings share one declaration with the YAML editor. Scope is the
// outermost layer a setting reads. Inputs have specific sources (account, endpoint,
// built-in); behavior settings use the same override chain without special handling.
internal static class ModelFields
{
    internal sealed record Field(
        string Name, string Scope, JsonNode Standard, bool Builtin, bool Fingerprint, bool Boolean
    );

    internal static readonly string[] Inputs;
    internal static readonly string[] Behavior;
    internal static readonly Dictionary<string, Field> All;
    internal static readonly HashSet<string> Defaults;
    internal static readonly Field[] Booleans;

    static ModelFields()
    {
        using var stream = typeof(ModelFields).Assembly.GetManifestResourceStream("Foxwarm.Models.modelFields.json")!;
        var data = JsonNode.Parse(stream)!;
        var inputs = data["inputs"]!.AsObject();
        var behavior = data["behavior"]!.AsObject();
        Inputs = [.. inputs.Select(pair => pair.Key)];
        Behavior = [.. behavior.Select(pair => pair.Key)];
        All = inputs.Concat(behavior).ToDictionary(pair => pair.Key, pair => new Field(
            pair.Key,
            pair.Value!["scope"]!.GetValue<string>(),
            pair.Value["standard"]!,
            pair.Value["builtin"]!.GetValue<bool>(),
            pair.Value["fingerprint"]!.GetValue<bool>(),
            pair.Value["schema"]!["type"]?.GetValue<string>() == "boolean"
        ), StringComparer.Ordinal);
        Defaults = All.Values.Where(f => f.Scope != "provider").Select(f => f.Name).ToHashSet(StringComparer.Ordinal);
        // Two historical switches accept arbitrary YAML and interpret only explicit false/true.
        Booleans = All.Values.Where(f => f.Boolean && f.Name is not ("asyncCompact" or "disallowEmptyResponse")).ToArray();
    }
}
