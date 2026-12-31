using System.Text.Json.Nodes;
using static Foxwarm.Channels.WebUi.ConversationMessage;
using static Foxwarm.Sessions.SessionWait;

namespace Foxwarm.Channels.WebUi;

// References live only during projection. A response contains either visible content or the
// facts of an activity. Technical fragments are projected separately, on disclosure.
internal sealed class ConversationRow(JsonObject message, string kind, int? partIndex = null, int ordinal = 0)
{
    internal JsonObject Message { get; } = message;
    internal string Kind { get; } = kind;
    internal int? PartIndex { get; } = partIndex;
    internal string Key { get; } = $"{Seq(message)}:{partIndex ?? 0}:{kind}:{ordinal}";
    internal JsonObject? Activity { get; set; }
    internal JsonObject? QuestionResult { get; init; }
    internal JsonObject? Communication { get; init; }
    internal bool Literal { get; init; }
    internal bool RuntimeOnly { get; init; }
    internal List<JsonObject> Messages { get; } = [];
    internal List<JsonObject> Sources { get; } = [];
    internal List<ConversationUsage.Request> Requests { get; } = [];
    internal double? Marker { get; set; }
    internal double? PreviousTime { get; set; }
    internal double? SplitAt { get; set; }
    internal JsonArray? ReasoningBadges { get; set; }
    internal double? ClockStart { get; set; }
    internal double? InlineTime { get; set; }
    internal (JsonObject Message, int Index)? Preview { get; set; }
    internal bool Reply => Kind == "text";
    internal long First => Seq(Message);
    internal long Last => Sources.Count > 0 ? Seq(Sources[^1]) : First;

    internal void Include(JsonObject source)
    {
        if (Sources.Count == 0 || Sources[^1] != source) Sources.Add(source);
    }

    private Dictionary<long, List<(int Index, bool Text, bool Image)>>? fragments;

    internal void KeepPart(JsonObject source, int index, bool text, bool image)
    {
        fragments ??= [];
        if (!fragments.TryGetValue(Seq(source), out var selected)) fragments[Seq(source)] = selected = [];
        selected.Add((index, text, image));
    }

    internal JsonObject Detail(JsonObject original)
    {
        if (fragments is not null && fragments.TryGetValue(Seq(original), out var selected))
        {
            var parts = new JsonArray();
            foreach (var (index, text, image) in selected)
            {
                var part = original["parts"]![index]!.DeepClone().AsObject();
                if (text) part.Remove("text");
                if (image)
                {
                    part.Remove("inlineData");
                    part.Remove("inlineDataRef");
                    part.Remove("inlineDataUnavailable");
                }
                parts.Add(part);
            }
            original["parts"] = parts;
        }
        WebUiMessageTransport.ProjectMessage(original);
        return original;
    }

    internal long? ContentSeq => Preview is { } preview ? Seq(preview.Message)
        : PartIndex is not null && Activity is null ? First : null;

    internal JsonObject Wire(JsonObject? original = null)
    {
        var row = new JsonObject { ["key"] = Key, ["kind"] = Kind, ["seq"] = First, ["lastSeq"] = Last };
        if (PartIndex is int index) row["partIndex"] = index;
        if (Literal) row["literalUserText"] = true;
        if (QuestionResult is not null) row["questionResult"] = QuestionResult;
        if (ReasoningBadges is not null) row["reasoningBadges"] = ReasoningBadges;
        if (Marker is double marker) row["marker"] = marker;
        else if (ClockStart is double candidate) row["clockStart"] = candidate;
        if (PreviousTime is double previous) row["previousTime"] = previous;
        if (InlineTime is double inline) row["inlineTime"] = inline;
        if (Communication is not null) row["communication"] = Communication.DeepClone();
        if (Activity is not null)
        {
            row["activity"] = Activity;
            Activity["detailCount"] = Messages.Count;
            if (Preview is { } preview)
            {
                Activity["preview"] = new JsonObject
                {
                    ["message"] = Visible(original ?? preview.Message, preview.Index), ["partIndex"] = preview.Index,
                };
            }
        }
        else if (Communication is null) row["message"] = Visible(original ?? Message, PartIndex);
        if (Communication is not null || Activity is not null)
        {
            row["role"] = Text(Message["role"]);
            row["timestamp"] = Time(Message);
        }
        return row;
    }

    // Preserve the original part position separately; a mixed part may own both a text
    // bubble and an activity. Neither its thinking nor its tool arguments belong in the bubble.
    private static JsonObject Visible(JsonObject source, int? index)
    {
        if (index is null)
        {
            var full = source.DeepClone().AsObject();
            WebUiMessageTransport.ProjectMessage(full);
            return full;
        }
        var part = source["parts"]![index.Value]!.AsObject();
        var visible = new JsonObject();
        if (part["functionCall"] is JsonObject call && Question(call))
            visible["functionCall"] = call.DeepClone();
        else
        {
            foreach (var field in new[] { "text", "phase", "inlineData", "inlineDataRef", "inlineDataUnavailable", "annotations" })
                if (part[field] is { } value) visible[field] = value.DeepClone();
            if (part["providerMeta"]?["openaiResponses"]?["annotations"] is { } annotations)
                visible["providerMeta"] = new JsonObject { ["openaiResponses"] = new JsonObject { ["annotations"] = annotations.DeepClone() } };
        }
        var meta = new JsonObject();
        foreach (var field in new[] { "seq", "timestamp", "llmRequestId", "runtimeStreamId", "runtimeSwitch", "llmSegment", "modelId", "effort", "node", "clientMessageId", "placementBefore", "placementAfter" })
            if (source["__meta"]?[field] is { } value) meta[field] = value.DeepClone();
        var message = new JsonObject { ["role"] = Text(source["role"]), ["__meta"] = meta, ["parts"] = new JsonArray(visible) };
        WebUiMessageTransport.ProjectMessage(message);
        return message;
    }
}
