using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.ToolScript;

// Arguments of `request_model(messages, system=None, tools=None, model=None, effort=None)`.
// Structural errors fail here, before authorization and before anything is sent.
internal sealed partial class MainToolScript
{
    private static readonly string[] RequestModelParameters =
    [
        "messages",
        "system",
        "tools",
        "model",
        "effort",
    ];

    private static readonly HashSet<string> DeclarationFields = new(
        ["type", "name", "description", "parameters", "strict"],
        StringComparer.Ordinal
    );

    internal static ToolScriptModelCall RequestModelCall(JsonArray positional, JsonObject kwargs)
    {
        foreach (var key in kwargs.Select(pair => pair.Key))
            if (!RequestModelParameters.Contains(key))
                throw new InvalidDataException(
                    "request_model() got an unexpected keyword argument '" + key + "'."
                );
        if (positional.Count > RequestModelParameters.Length)
            throw new InvalidDataException(
                "request_model() takes at most five arguments: messages, system, tools, model and effort."
            );
        for (var index = 0; index < positional.Count; index++)
            if (kwargs.ContainsKey(RequestModelParameters[index]))
                throw new InvalidDataException(
                    "request_model() got multiple values for argument '"
                        + RequestModelParameters[index]
                        + "'."
                );
        JsonNode? Argument(int index) =>
            index < positional.Count ? positional[index] : kwargs[RequestModelParameters[index]];
        if (positional.Count == 0 && !kwargs.ContainsKey("messages"))
            throw new InvalidDataException("request_model() requires messages.");
        var messages = RequestMessages(Argument(0));
        var systemValue = Argument(1);
        var system = Text(systemValue);
        if (systemValue is not null && system is null)
            throw new InvalidDataException("request_model system must be a string or None.");
        var tools = RequestTools(Argument(2));
        var modelValue = Argument(3);
        var model = Text(modelValue);
        if (modelValue is not null && model is null)
            throw new InvalidDataException("request_model model must be a string or None.");
        var effortValue = Argument(4);
        var effort = Text(effortValue);
        if (
            effortValue is not null
            && (effort is null || !Foxwarm.Models.HostModels.Efforts.Contains(effort))
        )
            throw new InvalidDataException(
                "request_model effort must be None or one of "
                    + string.Join(", ", Foxwarm.Models.HostModels.Efforts)
                    + "."
            );
        return new ToolScriptModelCall(
            model,
            Conversation: new ToolScriptConversation(messages, system ?? "", tools, effort)
        );
    }

    // Canonical messages as the request journal stores them. Only the structure the request
    // path relies on is checked; the parts themselves go through the ordinary history repair,
    // visibility and model-compatibility path.
    private static List<JsonObject> RequestMessages(JsonNode? value)
    {
        if (value is not JsonArray list)
            throw new InvalidDataException("request_model messages must be a list of messages.");
        if (list.Count == 0)
            throw new InvalidDataException("request_model requires at least one message.");
        var messages = new List<JsonObject>(list.Count);
        for (var index = 0; index < list.Count; index++)
        {
            var label = "request_model messages[" + index + "]";
            if (list[index] is not JsonObject message)
                throw new InvalidDataException(label + " must be a dict with role and parts.");
            var role = Text(message["role"]);
            if (role is not ("user" or "model" or "tool"))
                throw new InvalidDataException(
                    label
                        + " has "
                        + (role is null ? "no role" : "the role '" + role + "'")
                        + "; the role must be user, model or tool."
                );
            if (message["parts"] is not JsonArray parts)
                throw new InvalidDataException(label + " needs a parts list.");
            for (var part = 0; part < parts.Count; part++)
                RequestMedia(label + ".parts[" + part + "]", parts[part]);
            messages.Add((JsonObject)message.DeepClone());
        }
        return messages;
    }

    // Media reach the request only as stored references, each naming a valid blob, so the
    // admission below sees every blob the request will read: a reference without one (the
    // legacy `path` form) would still resolve on its own. Inline bytes would be written into the
    // request journal as base64; a script sends a stored reference instead, such as the image
    // part a nested `read` returns.
    private static void RequestMedia(string label, JsonNode? value)
    {
        if (value is not JsonObject part)
            throw new InvalidDataException(label + " must be a dict.");
        if (part.ContainsKey("inlineData"))
            throw new InvalidDataException(
                label
                    + " has inline media. Pass a stored reference instead, for example the part returned by reading the file with call_tool(\"read\", ...)."
            );
        if (
            part.ContainsKey("inlineDataRef")
            && !(
                part["inlineDataRef"] is JsonObject image
                && Text(image["blobId"]) is { } imageBlob
                && Foxwarm.Images.ImageBlobStore.SafeMime(imageBlob) is not null
            )
        )
            throw new InvalidDataException(
                label + " has an image reference without a valid blobId."
            );
        if (
            part.ContainsKey("audioRef")
            && !(
                part["audioRef"] is JsonObject audio
                && Text(audio["blobId"]) is { } audioBlob
                && Foxwarm.Images.ImageBlobStore.SafeAudioMime(audioBlob) is not null
            )
        )
            throw new InvalidDataException(
                label + " has an audio reference without a valid blobId."
            );
    }

    // Function declarations in the shape of the journal's tool-schema object:
    // {type: "function", name, description, parameters, strict}.
    private static JsonArray RequestTools(JsonNode? value)
    {
        var tools = new JsonArray();
        if (value is null)
            return tools;
        if (value is not JsonArray list)
            throw new InvalidDataException(
                "request_model tools must be a list of tool declarations or None."
            );
        var names = new HashSet<string>(StringComparer.Ordinal);
        for (var index = 0; index < list.Count; index++)
        {
            var label = "request_model tools[" + index + "]";
            if (list[index] is not JsonObject declaration)
                throw new InvalidDataException(
                    label + " must be a dict with name, description and parameters."
                );
            foreach (var key in declaration.Select(pair => pair.Key))
                if (!DeclarationFields.Contains(key))
                    throw new InvalidDataException(
                        label
                            + " has the unsupported field '"
                            + key
                            + "'; a declaration has name, description and parameters, and may have type and strict."
                    );
            if (declaration.ContainsKey("type") && Text(declaration["type"]) != "function")
                throw new InvalidDataException(label + " type must be 'function'.");
            if (Text(declaration["name"]) is not { Length: > 0 } name)
                throw new InvalidDataException(label + " needs a name string.");
            if (!names.Add(name))
                throw new InvalidDataException(label + " repeats the tool name '" + name + "'.");
            var description = declaration["description"];
            if (description is not null && Text(description) is null)
                throw new InvalidDataException(label + " description must be a string.");
            var parameters = declaration["parameters"];
            if (parameters is not null and not JsonObject)
                throw new InvalidDataException(label + " parameters must be a JSON Schema object.");
            var strict = declaration["strict"];
            if (strict is not null && !(strict is JsonValue flag && flag.TryGetValue<bool>(out _)))
                throw new InvalidDataException(label + " strict must be True or False.");
            var normalized = new JsonObject { ["type"] = "function", ["name"] = name };
            if (description is not null)
                normalized["description"] = Text(description);
            normalized["parameters"] =
                parameters?.DeepClone()
                ?? new JsonObject { ["type"] = "object", ["properties"] = new JsonObject() };
            normalized["strict"] = strict?.DeepClone() ?? false;
            tools.Add(normalized);
        }
        return tools;
    }

    // A stored image or audio reference in the messages makes the request read that blob, so
    // a script may send only references it can already reach, as for the references it returns
    // (MainToolScript.Images): blobs in its own Session's history, and image results of its
    // nested calls and model requests in this run. RequestMedia has already required a valid
    // blobId on every reference; a part may carry both an image and an audio reference, and
    // each is checked.
    private static void AdmitRequestReferences(
        SessionOwner owner,
        JsonObject record,
        ToolScriptConversation conversation
    )
    {
        var produced = (record["producedImages"] as JsonArray ?? [])
            .Select(Text)
            .OfType<string>()
            .ToHashSet(StringComparer.Ordinal);
        var admitted = new HashSet<string>(StringComparer.Ordinal);
        foreach (var message in conversation.Messages)
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
        foreach (var key in new[] { "inlineDataRef", "audioRef" })
        {
            if (
                part[key] is not JsonObject reference
                || Text(reference["blobId"]) is not { Length: > 0 } blob
                || !admitted.Add(blob)
            )
                continue;
            if (!produced.Contains(blob) && !SessionManager.HistoryReferencesImage(owner, blob))
                throw new InvalidDataException(
                    "request_model messages reference `"
                        + (Text(reference["imageId"]) ?? Text(reference["audioId"]) ?? blob)
                        + "`, which this script can't send. A script may send images and audio from this Session's history or produced by calls it made in this run."
                );
        }
    }
}
