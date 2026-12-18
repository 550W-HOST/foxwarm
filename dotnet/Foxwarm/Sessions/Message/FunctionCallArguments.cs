using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

public static class FunctionCallArguments
{
    // Duplicate names are malformed provider output. JsonNode.Parse accepts them and
    // JsonObject throws ArgumentException on first access, outside per-call containment.
    private static readonly JsonDocumentOptions StrictDocument = new()
    {
        AllowDuplicateProperties = false,
    };

    public static string Stringify(
        JsonObject? args = null,
        string? rawArgsText = null,
        string? argsParseError = null
    )
    {
        if (!string.IsNullOrEmpty(argsParseError))
        {
            var error = new JsonObject { ["error"] = argsParseError };
            if (!string.IsNullOrEmpty(rawArgsText))
                error["rawArgsText"] = rawArgsText;
            return error.ToJsonText();
        }
        if (rawArgsText is not null)
            return rawArgsText;
        return (args ?? new JsonObject()).ToJsonText();
    }

    public static ParsedArguments Parse(JsonNode? raw)
    {
        if (raw is null)
            return new ParsedArguments(new JsonObject());
        if (raw is JsonObject obj)
        {
            try
            {
                var clone = (JsonObject)obj.DeepClone();
                ValidatePropertyNames(clone);
                return new ParsedArguments(clone);
            }
            catch (ArgumentException error)
            {
                return new ParsedArguments(
                    new JsonObject(),
                    RawInputText(raw),
                    $"Invalid tool arguments JSON: {error.Message}"
                );
            }
        }
        if (raw is not JsonValue value || !value.TryGetValue<string>(out var text))
            return new ParsedArguments(
                new JsonObject(),
                RawInputText(raw),
                $"Invalid tool arguments JSON: expected an object string, received {InputType(raw)}"
            );
        if (text.Length == 0)
            return new ParsedArguments(new JsonObject());
        try
        {
            var parsed = JsonNode.Parse(text, documentOptions: StrictDocument);
            if (parsed is not JsonObject parsedObject)
                return new ParsedArguments(
                    new JsonObject(),
                    text,
                    $"Invalid tool arguments JSON: expected top-level object but received {ParsedJsonType(parsed)}"
                );
            return new ParsedArguments((JsonObject)parsedObject.DeepClone(), text);
        }
        catch (JsonException error)
        {
            return new ParsedArguments(
                new JsonObject(),
                text,
                $"Invalid tool arguments JSON: {error.Message}"
            );
        }
    }

    // Direct input (including assembled Anthropic tool_use blocks) can still contain
    // lazy objects. Enumerate each dictionary while failures are local to this call.
    private static void ValidatePropertyNames(JsonNode? node)
    {
        if (node is JsonObject obj)
        {
            foreach (var (_, child) in obj)
                ValidatePropertyNames(child);
        }
        else if (node is JsonArray array)
        {
            foreach (var child in array)
                ValidatePropertyNames(child);
        }
    }

    // Source uses String(raw) for diagnostics, not JSON serialization. Array
    // joining is only a raw-error projection; it never produces executable args.
    private static string RawInputText(JsonNode? raw) =>
        raw switch
        {
            null => "",
            JsonObject => "[object Object]",
            JsonArray array => string.Join(",", array.Select(RawInputText)),
            JsonValue value when value.TryGetValue<string>(out var text) => text,
            _ when SessionWait.Number(raw) is double number => double.IsFinite(number)
                ? EcmaNumber.Format(number)
                : number.ToString(System.Globalization.CultureInfo.InvariantCulture),
            _ => raw.ToJsonText(),
        };

    private static string InputType(JsonNode raw) =>
        raw is JsonArray ? "object" : ParsedJsonType(raw);

    private static string ParsedJsonType(JsonNode? value) =>
        value switch
        {
            JsonArray => "array",
            JsonObject => "object",
            JsonValue v when v.TryGetValue<string>(out _) => "string",
            JsonValue v when v.TryGetValue<bool>(out _) => "boolean",
            JsonValue => "number",
            null => "object",
            _ => "object",
        };
}

public sealed record ParsedArguments(
    JsonObject Args,
    string? RawArgsText = null,
    string? ArgsParseError = null
);
