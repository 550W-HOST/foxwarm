using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

/// <summary>
/// Who sent WebUI input, kept on the committed user message as <c>__meta.sender</c>:
/// <c>{kind:"administrator", accountId?}</c>, <c>{kind:"account", accountId}</c> for a
/// non-administrator account, or <c>{kind:"identity", id}</c>. It and the turn initiator on tool rows (<c>__meta.initiator</c>, which can repeat the
/// sender), granted skill attribution and the stated purpose of a queued completion
/// (<c>__meta.queuedPurpose</c>, which can come from inside a script) are administrator-only evidence: scoped WebUI
/// projections and every model-facing copy remove them, wherever the message is nested.
/// </summary>
internal static class InputSender
{
    internal const string Field = "sender";

    internal const string QueuedPurpose = "queuedPurpose";

    private static readonly string[] AuditFields = [Field, TurnInitiator.Field, "skillRunGrant", QueuedPurpose];

    internal static JsonObject Administrator() => new() { ["kind"] = "administrator" };

    internal static JsonObject Account(string id, bool administrator) =>
        new() { ["kind"] = administrator ? "administrator" : "account", ["accountId"] = id };

    internal static JsonObject Identity(string id) => new() { ["kind"] = "identity", ["id"] = id };

    internal static JsonObject With(JsonObject fields, JsonObject? sender, JsonObject? author)
    {
        if (author is not null)
            fields["author"] = author.DeepClone();
        if (sender is not null)
            fields[Field] = sender.DeepClone();
        return fields;
    }

    /// <summary>
    /// Returns the payload without audit fields under <c>__meta</c>. The input is never
    /// modified: event payloads and history nodes can be shared with other subscribers, so a
    /// payload that carries a sender is cloned first.
    /// </summary>
    internal static T? Without<T>(T? payload, Func<JsonObject, bool>? owns = null)
        where T : JsonNode
    {
        if (payload is null || !Contains(payload))
            return payload;
        var copy = (T)payload.DeepClone();
        Remove(copy, owns);
        return copy;
    }

    /// <summary>Removes the audit fields from a payload this caller owns.</summary>
    internal static void Strip(JsonNode? payload)
    {
        if (payload is not null && Contains(payload))
            Remove(payload);
    }

    private static bool Contains(JsonNode node) =>
        node switch
        {
            JsonObject value => value.Any(pair =>
                pair.Key == "__meta"
                    && pair.Value is JsonObject meta
                    && AuditFields.Any(meta.ContainsKey)
                || pair.Value is not null && Contains(pair.Value)
            ),
            JsonArray items => items.Any(item => item is not null && Contains(item)),
            _ => false,
        };

    private static void Remove(JsonNode node, Func<JsonObject, bool>? owns = null)
    {
        switch (node)
        {
            case JsonObject value:
                if (value["__meta"] is JsonObject meta)
                {
                    if (owns is not null && meta[Field] is JsonObject sender)
                    {
                        // Earlier WebUI messages kept the configured identity name only in the audit field.
                        if (meta["author"] is null && SessionWait.Text(sender["kind"]) == "identity"
                            && SessionWait.Text(sender["id"]) is { } name)
                            meta["author"] = new JsonObject { ["displayName"] = name };
                        if (meta["author"] is JsonObject author)
                            author["mine"] = owns(sender);
                    }
                    foreach (var field in AuditFields)
                        meta.Remove(field);
                }
                foreach (var pair in value.ToArray())
                    if (pair.Value is not null)
                        Remove(pair.Value, owns);
                break;
            case JsonArray items:
                foreach (var item in items)
                    if (item is not null)
                        Remove(item, owns);
                break;
        }
    }
}
