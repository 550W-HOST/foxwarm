using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal static class ToolCallControls
{
    private static readonly string[] Names = ["__cancelTool", "__cancelAllToolsThisTurn"];

    // Cancellation controls are accepted on every call but deliberately not declared: the framework prompt
    // describes them once instead of repeating them in each of the tool schemas.
    internal static JsonObject ForModel(JsonObject definition, bool confirm = false)
    {
        var copy = (JsonObject)definition.DeepClone();
        copy.Remove("defaultInject");
        if (confirm && SessionWait.Text(copy["name"]) is { } name
            && OperationDeclarations.NeedsConfirmation(name, null)
            && copy["parameters"] is JsonObject parameters)
        {
            var properties = (parameters["properties"] ??= new JsonObject()).AsObject();
            properties["__confirm"] = new JsonObject
            {
                ["type"] = "boolean",
                ["description"] = "For calls with side effects, check all arguments, then put true here as the last property.",
            };
            if (name is not ("ctl" or "task"))
                (parameters["required"] ??= new JsonArray()).AsArray().Add("__confirm");
        }
        return copy;
    }

    internal static IReadOnlyList<(JsonObject Call, JsonObject? Preset)> Plan(
        IReadOnlyList<JsonObject> calls,
        bool confirm = false
    )
    {
        var all = calls.Any(call =>
            !call.ContainsKey("argsParseError") && True(call["args"]?[Names[1]])
        );
        return calls
            .Select(call =>
            {
                var copy = (JsonObject)call.DeepClone();
                var original = call["args"] as JsonObject;
                if (copy["args"] is JsonObject args)
                {
                    foreach (var key in Names)
                        args.Remove(key);
                    if (confirm && args.Remove("__confirm"))
                        copy.Remove("rawArgsText"); // Repair files must contain only tool arguments.
                }
                JsonObject? preset = null;
                if (all)
                    preset = Cancelled();
                else if (!call.ContainsKey("argsParseError"))
                {
                    var invalid = Names.FirstOrDefault(key =>
                        original?.ContainsKey(key) == true && !True(original[key])
                    );
                    if (invalid is not null)
                        preset = ToolFailure.Result(
                            invalid + " accepts only the boolean value true when provided."
                        );
                    else if (True(original?[Names[0]]))
                        preset = Cancelled();
                }
                if (confirm && preset is null && SessionWait.Text(call["name"]) is { } name
                    && (!call.ContainsKey("argsParseError") || name == "submit_compact_plan")
                    && OperationDeclarations.NeedsConfirmation(name, copy["args"] as JsonObject)
                    && !Confirmed(call, original))
                    preset = ToolFailure.Result(
                        "Tool not executed. Check the arguments and resend with \"__confirm\": true as the last property."
                    );
                return (Call: copy, Preset: preset);
            })
            .ToArray();
    }

    private static bool Confirmed(JsonObject call, JsonObject? original)
    {
        if (!True(original?["__confirm"]))
            return false;
        // Native object-only transports give us only the order received from the adapter.
        if (SessionWait.Text(call["rawArgsText"]) is not { } raw)
            return original!.GetAt(original.Count - 1).Key == "__confirm";
        // The provider parser already rejected duplicate keys and non-object inputs.
        using var doc = JsonDocument.Parse(raw);
        var last = doc.RootElement.EnumerateObject().Last();
        return last.NameEquals("__confirm") && last.Value.ValueKind == JsonValueKind.True;
    }

    private static bool True(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;

    private static JsonObject Cancelled() =>
        new() { ["canceled"] = true, ["message"] = "Tool call canceled before execution." };
}
