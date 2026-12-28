using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Tools;
using Foxwarm.DesktopControl;

namespace Foxwarm.NodeApp;

// One paired connection's non-secret facts. Its token is in its credential store.
internal sealed record NodeAppConnectionSettings(string BaseUrl, string NodeId)
{
    // The connection whose credential, state and Agent folder are the app's own locations,
    // as before the app had several connections. Further connections have their own.
    internal const string RootId = "c0";

    internal string Id { get; init; } = RootId;

    // Pause persists: a restart or a login start while paused stays paused.
    internal bool Paused { get; init; }

    // A further connection's folder beside the Agent folder (~/Foxwarm/<folder>/agents),
    // named after its server when it was added. Null for the root connection.
    internal string? Folder { get; init; }

    internal DesktopAccess Access { get; init; } = new(DesktopMode.All);

    internal bool Root => Id == RootId;

    // Whether the credential belongs to this connection.
    internal bool Matches(string? baseUrl, string? nodeId) =>
        NodeId == nodeId && Foxwarm.CliNode.NodeServerAddress.Same(BaseUrl, baseUrl);
}

// settings.json in the state directory:
// {"connections":[{"id","baseUrl","nodeId","paused","folder","desktopAccess"}],"loginStartDefaulted","updateCheckedAt","desktopControl"}.
// Read-old/write-new: a file of the one-connection app has {"connection":{"baseUrl","nodeId","paused"}},
// read as the root connection; every write uses "connections". Unreadable settings read as
// defaults (not paused); each connection's credential decides whether it is paired.
internal sealed partial record NodeAppSettings
{
    internal IReadOnlyList<NodeAppConnectionSettings> Connections { get; init; } = [];

    // Set once Start at login was turned on after the first successful pairing.
    internal bool LoginStartDefaulted { get; init; }

    // Last automatic update check, Unix milliseconds.
    internal long? UpdateCheckedAt { get; init; }

    // Old versions have one global switch. They must never widen a restricted connection.
    internal bool LegacyDesktopControl { get; init; } = true;
    internal bool DesktopControl => Connections.Count == 0 ? LegacyDesktopControl : Connections.All(c => c.Access.Mode == DesktopMode.All);
    internal DesktopAccess NewAccess => new(DesktopControl ? DesktopMode.All : DesktopMode.Selected);

    internal NodeAppConnectionSettings? Connection(string id) => Connections.FirstOrDefault(connection => connection.Id == id);

    // Replaces the connection with the same ID, or adds it at the end.
    internal NodeAppSettings With(NodeAppConnectionSettings connection)
    {
        var connections = Connections.ToList();
        var index = connections.FindIndex(existing => existing.Id == connection.Id);
        if (index < 0)
            connections.Add(connection);
        else
            connections[index] = connection;
        return this with { Connections = connections };
    }

    internal NodeAppSettings Without(string id) => this with
    {
        Connections = Connections.Where(connection => connection.Id != id).ToList(),
        LegacyDesktopControl = DesktopControl,
    };

    internal static NodeAppSettings Load(string path)
    {
        try
        {
            if (!File.Exists(path) || JsonNode.Parse(File.ReadAllText(path, Encoding.UTF8)) is not JsonObject stored)
                return new();
            var enabled = !(stored["desktopControl"] is JsonValue desktop && desktop.TryGetValue<bool>(out var on) && !on);
            var connections = new List<NodeAppConnectionSettings>();
            if (stored["connections"] is JsonArray saved)
            {
                foreach (var item in saved)
                    if (item is JsonObject entry && Read(entry, Text(entry, "id")) is { } connection && connections.All(other => other.Id != connection.Id))
                        connections.Add(connection with { Access = DesktopAccess.Read(entry, enabled) });
            }
            else if (stored["connection"] is JsonObject legacyEntry && Read(legacyEntry, NodeAppConnectionSettings.RootId) is { } legacy)
                connections.Add(legacy with { Access = DesktopAccess.Read(legacyEntry, enabled) });
            return new()
            {
                Connections = connections,
                LoginStartDefaulted = Flag(stored, "loginStartDefaulted"),
                UpdateCheckedAt =
                    stored["updateCheckedAt"] is JsonValue checkedAt && checkedAt.TryGetValue<long>(out var at)
                        ? at
                        : null,
                LegacyDesktopControl = enabled,
            };
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.Text.Json.JsonException or InvalidOperationException)
        {
            return new();
        }
    }

    internal void Save(string path)
    {
        var content = new JsonObject();
        if (Connections.Count > 0)
            content["connections"] = new JsonArray(
                Connections
                    .Select(connection =>
                    {
                        var entry = new JsonObject
                        {
                            ["id"] = connection.Id,
                            ["baseUrl"] = connection.BaseUrl,
                            ["nodeId"] = connection.NodeId,
                            ["paused"] = connection.Paused,
                            ["desktopAccess"] = connection.Access.ToJson(),
                        };
                        if (connection.Folder is { } folder)
                            entry["folder"] = folder;
                        return (JsonNode)entry;
                    })
                    .ToArray()
            );
        content["loginStartDefaulted"] = LoginStartDefaulted;
        if (UpdateCheckedAt is { } at)
            content["updateCheckedAt"] = at;
        content["desktopControl"] = DesktopControl;
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, content.ToJsonString(new() { WriteIndented = true }) + "\n", new UTF8Encoding(false));
            AtomicFileReplace.Replace(temporary, path);
        }
        finally
        {
            File.Delete(temporary);
        }
    }

    // A connection entry; null when it lacks a field or names a directory it can't own. IDs
    // and folders become path segments, so only the forms the app writes are accepted.
    private static NodeAppConnectionSettings? Read(JsonObject entry, string? id)
    {
        if (
            id is null
            || !ConnectionId().IsMatch(id)
            || Text(entry, "baseUrl") is not { Length: > 0 } baseUrl
            || Text(entry, "nodeId") is not { Length: > 0 } nodeId
        )
            return null;
        var folder = id == NodeAppConnectionSettings.RootId ? null : Text(entry, "folder");
        if (id != NodeAppConnectionSettings.RootId && (folder is null || NodeAppConnections.FolderName(folder) != folder))
            return null;
        return new(baseUrl, nodeId)
        {
            Id = id,
            Paused = Flag(entry, "paused"),
            Folder = folder,
        };
    }

    [GeneratedRegex("^(c0|[a-z0-9]{6})$")]
    private static partial Regex ConnectionId();

    private static string? Text(JsonObject source, string key) =>
        source[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static bool Flag(JsonObject source, string key) =>
        source[key] is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;
}
