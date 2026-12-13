using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.NodeApp;

// The paired connection's non-secret facts. Its token is in the credential store.
internal sealed record NodeAppConnectionSettings(string BaseUrl, string NodeId)
{
    // Pause persists: a restart or a login start while paused stays paused.
    internal bool Paused { get; init; }
}

// settings.json in the state directory:
// {"connection":{"baseUrl","nodeId","paused"},"loginStartDefaulted","updateCheckedAt","desktopControl"}.
// One connection object, so a later connections[] can be read-old/write-new. Unreadable
// settings read as defaults (not paused); the credential decides whether the app is paired.
internal sealed record NodeAppSettings
{
    internal NodeAppConnectionSettings? Connection { get; init; }

    // Set once Start at login was turned on after the first successful pairing.
    internal bool LoginStartDefaulted { get; init; }

    // Last automatic update check, Unix milliseconds.
    internal long? UpdateCheckedAt { get; init; }

    // The desktop_* tools; on unless the person turned them off in the menu.
    internal bool DesktopControl { get; init; } = true;

    internal static NodeAppSettings Load(string path)
    {
        try
        {
            if (!File.Exists(path) || JsonNode.Parse(File.ReadAllText(path, Encoding.UTF8)) is not JsonObject stored)
                return new();
            NodeAppConnectionSettings? connection = null;
            if (
                stored["connection"] is JsonObject saved
                && Text(saved, "baseUrl") is { Length: > 0 } baseUrl
                && Text(saved, "nodeId") is { Length: > 0 } nodeId
            )
                connection = new(baseUrl, nodeId) { Paused = Flag(saved, "paused") };
            return new()
            {
                Connection = connection,
                LoginStartDefaulted = Flag(stored, "loginStartDefaulted"),
                UpdateCheckedAt =
                    stored["updateCheckedAt"] is JsonValue checkedAt && checkedAt.TryGetValue<long>(out var at)
                        ? at
                        : null,
                DesktopControl = !(stored["desktopControl"] is JsonValue desktop && desktop.TryGetValue<bool>(out var on) && !on),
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
        if (Connection is { } connection)
            content["connection"] = new JsonObject
            {
                ["baseUrl"] = connection.BaseUrl,
                ["nodeId"] = connection.NodeId,
                ["paused"] = connection.Paused,
            };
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

    // Whether the stored connection is the one in the credential.
    internal bool Matches(string? baseUrl, string? nodeId) =>
        Connection is { } connection
        && baseUrl is not null
        && connection.NodeId == nodeId
        && string.Equals(connection.BaseUrl.TrimEnd('/'), baseUrl.TrimEnd('/'), StringComparison.OrdinalIgnoreCase);

    private static string? Text(JsonObject source, string key) =>
        source[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static bool Flag(JsonObject source, string key) =>
        source[key] is JsonValue value && value.TryGetValue<bool>(out var flag) && flag;
}
