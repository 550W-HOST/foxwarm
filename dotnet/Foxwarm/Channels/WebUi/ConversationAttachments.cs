using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// Folded rows can own images, delivered files, artifacts and a connection prompt. Only
// their structured receipts enter the display list. Tool output stays on the detail route.
internal static partial class ConversationAttachments
{
    [GeneratedRegex(@"^\[([a-z]+-[a-z]+|exec_[A-Za-z0-9_-]{8,160})\] ")]
    private static partial Regex Receipt();

    [GeneratedRegex("<foxwarm-system kind=\"event\" type=\"background-process-finished\"[^>]*>\\n\\[([a-z]+-[a-z]+|exec_[A-Za-z0-9_-]{8,160})\\] ")]
    private static partial Regex Completion();

    private static JsonObject Fields(JsonObject source, params ReadOnlySpan<string> keys)
    {
        var result = new JsonObject();
        foreach (var key in keys)
            if (source[key] is JsonValue value) result[key] = value.DeepClone();
        return result;
    }

    private static void AddReceipts(JsonObject result, JsonObject body)
    {
        var receipts = new JsonArray();
        var remaining = 512;
        Visit(body, 0);
        if (receipts.Count > 0) result["receipts"] = receipts;

        void Visit(JsonNode? node, int depth)
        {
            if (depth > 8 || remaining-- <= 0) return;
            if (node is JsonObject record)
            {
                if (record["fileDelivery"] is JsonObject delivery)
                {
                    var file = Fields(delivery, "version", "deliveryId", "targetKind", "targetId", "fileName", "mimeType",
                        "sizeBytes", "sourceNodeId", "downloadPath", "downloadNodeId");
                    if (delivery["location"] is JsonObject location) file["location"] = Fields(location, "kind", "agent", "path");
                    receipts.Add(new JsonObject { ["fileDelivery"] = file });
                }
                if (record["artifact"] is JsonObject artifact)
                    receipts.Add(new JsonObject { ["artifact"] = Fields(artifact, "protocolVersion", "artifactId", "revision", "sessionId", "type", "title") });
            }
            var children = node is JsonObject obj ? obj.Select(field => field.Value) : node as JsonArray ?? [];
            foreach (var item in children.Take(128))
                if (item is JsonArray or JsonObject) Visit(item, depth + 1);
        }
    }

    internal static JsonObject? LinkBase(JsonObject source)
    {
        foreach (var part in Parts(source).Reverse())
        {
            if (part["functionResponse"]?["__meta"] is not JsonObject meta) continue;
            var fields = new JsonObject();
            if (meta["target"] is JsonObject target && Text(target["source"]) == "node") fields["target"] = Fields(target, "source", "node");
            if (meta["placementAfter"] is JsonObject placement) fields["placementAfter"] = Fields(placement, "node", "cwd");
            else
            {
                if (meta["exec"] is JsonObject exec) fields["exec"] = Fields(exec, "nodeId", "finalCwd", "sessionCwd");
                if (meta["resolvedPaths"] is JsonArray paths) fields["resolvedPaths"] = paths.DeepClone();
            }
            if (fields.Count > 0) return fields;
        }
        return null;
    }

    internal static JsonObject? Read(JsonObject source)
    {
        JsonArray? parts = null;
        foreach (var part in Parts(source))
        {
            JsonObject? item = null;
            if (part["toolUseId"] is not null && (part["inlineDataRef"] ?? part["inlineData"]) is not null)
            {
                item = Fields(part, "toolUseId");
                // What the thumbnails and the viewer need. A running activity sends its list again with every change.
                if (part["inlineDataRef"] is JsonObject reference)
                    item["inlineDataRef"] = Fields(reference, "blobId", "path", "mimeType", "width", "height", "turned");
                else item["inlineData"] = part["inlineData"]?.DeepClone();
            }
            if (part["functionCall"] is JsonObject call && Text(call["name"]) is "send_file" or "functions.send_file" or "call_tool" or "ctl"
                && ConversationActivity.Target(call) is ("builtin", "send_file" or "functions.send_file", { } args))
            {
                var send = Fields(call, "id");
                send["name"] = "send_file";
                send["args"] = Fields(args, "filePath", "sessionId", "channelTargetId", "node", "caption");
                (item ??= new())["functionCall"] = send;
            }
            if (part["functionResponse"] is JsonObject response)
            {
                var name = Text(response["name"])?.Split('.').Last();
                var body = response["response"] as JsonObject;
                var output = Text(body?["output"]) ?? Text(response["response"]);
                JsonObject? selected = null;
                if (output is not null && Receipt().Match(output) is { Success: true } receipt)
                    (selected ??= new())["output"] = receipt.Value;
                if (body is not null && Text(body["provider"]) == "cloudflare" && name is "exec" or "ctl")
                {
                    selected ??= new();
                    foreach (var field in Fields(body, "provider", "code", "reason")) selected[field.Key] = field.Value?.DeepClone();
                    if (body["connections"] is JsonArray connections) selected["connections"] = connections.Count > 0 ? new JsonArray(true) : new JsonArray();
                }
                if (body is not null && body["error"] is null && !JsonNode.DeepEquals(body["isError"], JsonValue.Create(true))
                    && name is "send_file" or "run_script" or "continue_script" or "artifact" or "ctl" or "call_tool")
                {
                    selected ??= new();
                    AddReceipts(selected, body);
                    if (name is "send_file" or "call_tool" or "ctl" && !body.ContainsKey("fileDelivery") && Text(body["fullPath"]) is string path) selected["fullPath"] = path;
                }
                // A paused run can return a file in a later result than the one that sent it.
                var captions = new JsonArray();
                foreach (var subcall in (response["__meta"]?["toolScriptSubCalls"] as JsonArray ?? []).OfType<JsonObject>())
                    if (subcall["fileCaption"] is JsonObject caption)
                        captions.Add(new JsonObject { ["fileCaption"] = Fields(caption, "deliveryId", "text") });
                if (selected?.Count > 0 || captions.Count > 0)
                {
                    var result = Fields(response, "name", "tool_use_id");
                    result["response"] = selected ?? new();
                    if (captions.Count > 0) result["__meta"] = new JsonObject { ["toolScriptSubCalls"] = captions };
                    (item ??= new())["functionResponse"] = result;
                }
            }
            if (Text(part["system"]) is string system && Completion().Match(system) is { Success: true } completion)
                (item ??= new())["system"] = completion.Value;
            if (item is not null) (parts ??= []).Add(item);
        }
        if (parts is null) return null;
        return new JsonObject { ["role"] = Text(source["role"]), ["__meta"] = new JsonObject { ["seq"] = Seq(source) }, ["parts"] = parts };
    }
}
