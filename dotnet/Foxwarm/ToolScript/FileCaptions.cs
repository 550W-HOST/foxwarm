using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.ToolScript;

/// <summary>
/// The captions of files a script sent to its own Session, kept with the script's subcalls so the
/// timeline can show them beside the files. They are display data: whatever returns stored
/// subcalls to a model removes them.
/// </summary>
internal static class FileCaptions
{
    /// <summary>The record for one sent file, or null when its card isn't in this Session's timeline.</summary>
    internal static JsonObject? Record(string sessionId, JsonObject args, JsonNode? response)
    {
        if (
            SessionWait.Text(args["caption"])?.Trim() is not { Length: > 0 } caption
            || (response as JsonObject)?["fileDelivery"] is not JsonObject receipt
            || SessionWait.Text(receipt["deliveryId"]) is not { } deliveryId
            || SessionWait.Text(receipt["targetId"]) is not { } target
        )
            return null;
        var shown = SessionWait.Text(receipt["targetKind"]) == "session"
            ? target == sessionId
            : target == "webui:" + sessionId;
        return shown
            ? new JsonObject { ["deliveryId"] = deliveryId, ["text"] = SessionOwner.Bound(caption, 32768) }
            : null;
    }

    internal static void Remove(JsonNode? subCalls)
    {
        foreach (var call in (subCalls as JsonArray ?? []).OfType<JsonObject>())
            call.Remove("fileCaption");
    }

    internal static void RemoveFromMessage(JsonNode? message)
    {
        foreach (var part in (message?["parts"] as JsonArray ?? []).OfType<JsonObject>())
            Remove(part["functionResponse"]?["__meta"]?["toolScriptSubCalls"]);
    }
}
