using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// ACP identifiers are opaque and belong to the current agent process. Keep only the two
// supported selectors' visible choices in the Session envelope, never the agent's other settings.
internal sealed class AcpSessionOptions
{
    internal const string Model = "model";
    internal const string ThoughtLevel = "thoughtLevel";
    internal static readonly string[] Fields = [Model, ThoughtLevel];
    private readonly Dictionary<string, string> ids = new(StringComparer.Ordinal);
    internal JsonObject Options { get; private set; } = new();

    internal void Observe(JsonArray entries, JsonObject checkpoint, bool namesModel)
    {
        // An update, like a set response, replaces the complete list. Neither a previous
        // process nor the old model's effort list is evidence of what can be set now.
        ids.Clear();
        Options = new JsonObject();
        checkpoint.Remove(ThoughtLevel);
        var unique = entries.OfType<JsonObject>().ToLookup(o => SessionWait.Text(o["id"]));
        foreach (var group in unique)
        {
            if (group.Key is not { Length: > 0 } id || id == "mode" || group.Count() != 1)
                continue;
            var option = group.First();
            var category = SessionWait.Text(option["category"]);
            var field = (category ?? id) switch
            {
                "model" => Model,
                "thought_level" => ThoughtLevel,
                _ => null,
            };
            if (
                field is null
                || SessionWait.Text(option["currentValue"]) is not { Length: > 0 } current
            )
                continue;
            if (field != Model || namesModel)
                checkpoint[field] = current;
            if (
                category is null
                || SessionWait.Text(option["type"]) != "select"
                || option["options"] is not JsonArray values
                || ids.ContainsKey(field)
            )
                continue;
            var choices = new JsonArray();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            void Add(JsonObject item, string? heading = null)
            {
                if (
                    SessionWait.Text(item["value"]) is not { Length: > 0 } value
                    || SessionWait.Text(item["name"]) is not { Length: > 0 } name
                    || !seen.Add(value)
                )
                    return;
                var choice = new JsonObject { ["value"] = value, ["name"] = name };
                if (heading is { Length: > 0 })
                    choice["group"] = heading;
                choices.Add(choice);
            }
            foreach (var item in values.OfType<JsonObject>())
                if (item["options"] is JsonArray nested)
                    foreach (var child in nested.OfType<JsonObject>())
                        Add(child, SessionWait.Text(item["name"]));
                else
                    Add(item);
            if (choices.Count == 0)
                continue;
            ids[field] = id;
            Options[field] = new JsonObject { ["currentValue"] = current, ["options"] = choices };
        }
    }

    internal string? ConfigId(string field, string value) =>
        Offered(Options, field, value) ? ids[field] : null;

    private static bool Offered(JsonNode? options, string field, string value) =>
        options?[field]?["options"] is JsonArray choices
        && choices.Any(choice => SessionWait.Text(choice?["value"]) == value);

    internal static void ValidateSelection(JsonNode? node)
    {
        if (
            node is not JsonObject selection
            || selection.Any(pair =>
                !Fields.Contains(pair.Key) || SessionWait.Text(pair.Value) is not { Length: > 0 }
            )
        )
            throw SessionAuthorityErrors.Invalid("Invalid ACP model selection.");
    }

    // Validated in the settings lane against the published options. Null drops the override,
    // even when it is no longer offered or Clear has already discarded the old context.
    internal static JsonObject? Change(JsonObject envelope, JsonObject patch)
    {
        if (
            !ExternalRuntimeState.IsExternal(envelope)
            || patch.Count != 1
            || !Fields.Contains(patch.First().Key)
        )
            throw new InvalidDataException("Expected one ACP model or thoughtLevel setting.");
        var (field, node) = patch.First();
        var controls = envelope["acpControls"] as JsonObject;
        var selection = envelope["acpSelection"]?.DeepClone().AsObject() ?? new JsonObject();
        if (
            node is not null
            && (
                SessionWait.Text(node) is not { Length: > 0 } value
                || !Offered(controls?["configOptions"], field, value)
                || field == ThoughtLevel && ModelPending(controls, selection)
            )
        )
            throw new InvalidDataException("This option is unavailable for the current model.");
        if (field == Model && !JsonNode.DeepEquals(selection[field], node))
        {
            // Pinning the runtime's current model keeps the effort chosen from this menu.
            // Switching from a different explicit model or releasing a pin resets it.
            if (selection[Model] is not null || !CurrentModel(controls, node))
                selection.Remove(ThoughtLevel);
        }
        if (node is null)
            selection.Remove(field);
        else
            selection[field] = node.DeepClone();
        return selection.Count > 0 ? selection : null;
    }

    private static bool CurrentModel(JsonObject? controls, JsonNode? model) =>
        SessionWait.Text(model) is { } value
        && value == SessionWait.Text(controls?["configOptions"]?[Model]?["currentValue"])
        && Offered(controls?["configOptions"], Model, value);

    // A confirmed model's effort menu is usable even if setup failed before prompt submission.
    private static bool ModelPending(JsonObject? controls, JsonObject? selection) =>
        selection?[Model] is { } model
            ? !CurrentModel(controls, model)
            : controls?["appliedSelection"]?[Model] is not null;

    // Full controls belong to the exact Session only. The shared catalog/list projection keeps
    // the observed model and usage without carrying every Session's menu around.
    internal static void Present(JsonObject result, JsonObject envelope)
    {
        if (result["externalRuntime"] is not JsonObject external)
            return;
        var controls = envelope["acpControls"] as JsonObject;
        var selection = envelope["acpSelection"] as JsonObject;
        if (selection is not null)
            external["selection"] = selection.DeepClone();
        if (controls?["configOptions"] is JsonObject options)
            external["configOptions"] = options.DeepClone();
        if (ModelPending(controls, selection))
            external["pendingModel"] = true;
        var effort = SessionWait.Text(selection?[ThoughtLevel]);
        if (
            effort != SessionWait.Text(controls?["appliedSelection"]?[ThoughtLevel])
            || effort is not null
                && effort
                    != SessionWait.Text(controls?["configOptions"]?[ThoughtLevel]?["currentValue"])
        )
            external["pendingThoughtLevel"] = true;
    }
}
