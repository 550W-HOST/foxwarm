using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

// Cwd is the Session's working directory, "" for the Node's default; null in a baseline written
// before cwd was tracked, which adopts the current cwd without a notice.
internal sealed record EffectiveRequestSelection(
    string ModelId,
    string NodeId,
    string Effort,
    string? MissingModelKey = null,
    string? Cwd = null,
    string? EditorDirectories = null
)
{
    internal static EffectiveRequestSelection? Read(JsonNode? value)
    {
        if (value is not JsonObject obj)
            return null;
        var model = SessionWait.Text(value["modelId"]);
        var node = SessionWait.Text(obj["nodeId"]);
        var effort = SessionWait.Text(obj["effort"]);
        if (
            string.IsNullOrEmpty(model)
            || string.IsNullOrEmpty(node)
            || effort is null
            || !HostModels.Efforts.Contains(effort)
            || obj.ContainsKey("missingModelKey")
                && SessionWait.Text(obj["missingModelKey"]) is null
        )
            return null;
        return new(
            model,
            node,
            effort,
            SessionWait.Text(obj["missingModelKey"]),
            SessionWait.Text(obj["cwd"]),
            SessionWait.Text(obj["editorDirectories"])
        );
    }

    internal JsonObject ToJson()
    {
        var value = new JsonObject
        {
            ["modelId"] = ModelId,
            ["nodeId"] = NodeId,
            ["effort"] = Effort,
        };
        if (MissingModelKey is not null)
            value["missingModelKey"] = MissingModelKey;
        if (Cwd is not null)
            value["cwd"] = Cwd;
        if (EditorDirectories is not null)
            value["editorDirectories"] = EditorDirectories;
        return value;
    }

    internal JsonObject? Notice(EffectiveRequestSelection? previous, bool failover, bool masterNode, TimeZoneInfo? zone = null)
    {
        var modelChanged = previous is not null && previous.ModelId != ModelId;
        var nodeChanged = previous is not null && previous.NodeId != NodeId;
        var cwdChanged = CwdChanged(previous?.Cwd, Cwd);
        var missingChanged =
            !string.IsNullOrEmpty(MissingModelKey)
            && (modelChanged || previous?.MissingModelKey != MissingModelKey);
        var rootsChanged = previous?.EditorDirectories != EditorDirectories;
        if (!modelChanged && !nodeChanged && !cwdChanged && !missingChanged && !rootsChanged)
            return null;
        var attrs = new Dictionary<string, string>
        {
            ["kind"] = "session-settings-changed",
            ["reason"] =
                missingChanged ? "missing-model"
                : modelChanged && failover ? "failover"
                : "effective-selection",
            ["modelId"] = ModelId,
            ["effectiveEffort"] = Effort,
        };
        if (modelChanged)
        {
            attrs["oldModel"] = previous!.ModelId;
            attrs["newModel"] = ModelId;
            attrs["oldEffort"] = previous.Effort;
            attrs["newEffort"] = Effort;
        }
        if (nodeChanged)
        {
            attrs["oldNode"] = SessionBoundary.NodeLabel(previous!.NodeId, masterNode);
            attrs["newNode"] = SessionBoundary.NodeLabel(NodeId, masterNode);
        }
        if (cwdChanged)
        {
            attrs["oldCwd"] = previous!.Cwd!;
            attrs["newCwd"] = Cwd!;
        }
        if (rootsChanged)
            attrs["editor"] = EditorDirectories is null
                ? "The editor no longer has additional project directories."
                : $"Additional project directories in the editor: {EditorDirectories}.";
        if (missingChanged)
        {
            attrs["requestedModel"] = MissingModelKey!;
            attrs["fallback"] = "global-default";
        }
        return NoticeRow(attrs, zone);
    }

    private static bool CwdChanged(string? previous, string? current) =>
        previous is not null && current is not null && previous != current;

    // An external runtime chooses its own model, so its adopted selection is its placement alone.
    // An unknown previous value (null) is adopted without a notice.
    internal static JsonObject? PlacementNotice(
        string? previousNode,
        string node,
        string? previousCwd,
        string cwd,
        TimeZoneInfo? zone = null
    )
    {
        var nodeChanged = previousNode is not null && previousNode != node;
        var cwdChanged = CwdChanged(previousCwd, cwd);
        if (!nodeChanged && !cwdChanged)
            return null;
        var attrs = new Dictionary<string, string>
        {
            ["kind"] = "session-settings-changed",
            ["reason"] = "effective-selection",
        };
        if (nodeChanged)
        {
            attrs["oldNode"] = previousNode!;
            attrs["newNode"] = node;
        }
        if (cwdChanged)
        {
            attrs["oldCwd"] = previousCwd!;
            attrs["newCwd"] = cwd;
        }
        return NoticeRow(attrs, zone);
    }

    // Node IDs and paths keep their exact value, as in the session tag.
    private static readonly HashSet<string> Locators = ["oldNode", "newNode", "oldCwd", "newCwd"];

    private static JsonObject NoticeRow(Dictionary<string, string> attrs, TimeZoneInfo? zone)
    {
        attrs["time"] = RuntimeTimeZone.Timestamp(zone);
        return new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["system"] =
                        "<foxwarm-system "
                        + string.Join(
                            " ",
                            attrs.Select(pair =>
                                pair.Key
                                + "=\""
                                + (
                                    Locators.Contains(pair.Key)
                                        ? SessionBoundary.PlacementValue(pair.Value)
                                        : LocalSessionTurnHost.EscapeFoxwarmAttribute(pair.Value)
                                )
                                + "\""
                            )
                        )
                        + " />",
                }
            ),
        };
    }
}
