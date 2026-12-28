using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// A collapsed subscriber needs part positions for the draft/commit hand-off, but
// not the contents of reasoning or arguments. Carry each uninterrupted run of
// filtered sequence numbers on the next visible update, keeping real gaps visible.
internal sealed class ConversationStream
{
    private readonly object gate = new();
    private readonly HashSet<int> reasoning = [];
    private readonly Dictionary<int, (string? Id, string? Name)> calls = [];
    private string? stream;
    private int through = -1;
    private int? skipped;
    private bool ordered;

    private static JsonObject Fields(JsonObject source, params ReadOnlySpan<string> fields)
    {
        var result = new JsonObject();
        foreach (var field in fields)
            if (source.TryGetPropertyValue(field, out var value)) result[field] = value?.DeepClone();
        return result;
    }

    private void Reset(string? id, int sequence)
    {
        stream = id;
        through = sequence;
        skipped = null;
        ordered = false;
        calls.Clear();
        reasoning.Clear();
    }

    private JsonArray Calls(JsonNode? items)
    {
        var result = new JsonArray();
        if (items is not JsonArray array) return result;
        foreach (var call in array.OfType<JsonObject>())
        {
            var index = call["index"]!.GetValue<int>();
            var identity = (Text(call["id"]), Text(call["name"]));
            // Main also repeats the identity when only the arguments changed.
            if (identity == default || calls.TryGetValue(index, out var previous) && previous == identity) continue;
            calls[index] = identity;
            result.Add(Fields(call, "index", "id", "name"));
        }
        return result;
    }

    private JsonArray Parts(JsonNode? items, bool delta)
    {
        var result = new JsonArray();
        if (items is not JsonArray array) return result;
        ordered = true;
        foreach (var part in array.OfType<JsonObject>())
        {
            var item = Fields(part, "kind", "outputIndex", "contentIndex", "summaryIndex", "added");
            switch (Text(part["kind"]))
            {
                case "reasoning":
                    if (!reasoning.Add(part["outputIndex"]!.GetValue<int>())) continue;
                    if (!delta) item["text"] = "";
                    break;
                case "text":
                    if (part["phase"] is { } phase) item["phase"] = phase.DeepClone();
                    var field = delta ? "textDelta" : "text";
                    if (part[field] is { } text) item[field] = text.DeepClone();
                    break;
                case "image-generation":
                    if (part["status"] is { } status) item["status"] = status.DeepClone();
                    break;
            }
            result.Add(item);
        }
        return result;
    }

    internal JsonObject Draft(SessionOwner owner)
    {
        // Model callbacks run inside the owner's draft lock. Never acquire that
        // lock under this subscriber's gate.
        var raw = owner.DraftSnapshot();
        var frame = new JsonObject { ["type"] = "model-stream-snapshot", ["sessionId"] = owner.Id, ["draft"] = null };
        if (raw.Count == 0) return frame;
        lock (gate)
        {
            var id = Text(raw["streamId"]);
            var sequence = raw["sequence"]!.GetValue<int>();
            // An event already buffered for delivery can be newer than the snapshot.
            var target = stream == id && sequence < through ? new ConversationStream() : this;
            target.Reset(id, sequence);
            var draft = Fields(raw, "streamId", "iteration", "sequence", "startedAt", "llmRequestId", "committedThrough");
            if (raw["parts"] is JsonArray { Count: > 0 } parts) draft["parts"] = target.Parts(parts, false);
            else draft["text"] = Text(raw["text"]) ?? "";
            draft["toolCalls"] = target.Calls(raw["toolCalls"]);
            frame["draft"] = draft;
            return frame;
        }
    }

    internal JsonObject? Delta(JsonObject update)
    {
        var type = Text(update["type"]);
        if (type is not ("model-stream-update" or "model-stream-reset")) return null;
        lock (gate)
        {
            var id = Text(update["streamId"]);
            var end = update["sequence"]!.GetValue<int>();
            var start = update["sequenceStart"]?.GetValue<int>() ?? end;
            if (id != stream || type == "model-stream-reset") Reset(id, -1);
            if (end <= through) return null;
            if (start > through + 1) skipped = null;
            through = end;
            var result = Fields(update, "type", "streamVersion", "streamId", "iteration", "sequence", "startedAt", "llmRequestId");
            var parts = Parts(update["partDeltas"], true);
            var identities = Calls(update["toolCallDeltas"]);
            var aggregate = ordered ? null : update["textDelta"];
            if (update["trimBeforeOutputIndex"] is { } trim) result["trimBeforeOutputIndex"] = trim.DeepClone();
            else if (type != "model-stream-reset" && parts.Count == 0 && identities.Count == 0 && aggregate is null)
            {
                skipped ??= start;
                return null;
            }
            if (parts.Count > 0) result["partDeltas"] = parts;
            if (identities.Count > 0) result["toolCallDeltas"] = identities;
            if (aggregate is not null) result["textDelta"] = aggregate.DeepClone();
            result["sequenceStart"] = skipped ?? start;
            skipped = null;
            return result;
        }
    }
}
