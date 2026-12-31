using System.Text.Json.Nodes;

namespace Foxwarm.DesktopControl;

internal enum DesktopMode { Off, Selected, All }

internal sealed record DesktopApp(string Id, string Name);

// One connection's choices. Window IDs live only as long as their native windows;
// app IDs are package identities or executable paths on Windows and bundle identifiers on macOS.
internal sealed record DesktopAccess(DesktopMode Mode)
{
    internal IReadOnlyList<DesktopApp> Apps { get; init; } = [];
    internal IReadOnlyList<DesktopWindow> Windows { get; init; } = [];

    internal bool Allows(DesktopWindow window) => Mode == DesktopMode.All || Mode == DesktopMode.Selected &&
        (Windows.Any(w => w.Id == window.Id) || Apps.Any(app => Matches(app.Id, window.AppId)));

    // Squirrel installs each release under a sibling app-<version> directory.
    // Keep the installation root and executable name, and no other aliases.
    internal static string WindowsAppId(string path)
    {
        var end = path.LastIndexOf('\\');
        if (end <= 0)
            return path;
        var start = path.LastIndexOf('\\', end - 1) + 1;
        var folder = path.AsSpan(start, end - start);
        return folder.StartsWith("app-", StringComparison.OrdinalIgnoreCase) && Version.TryParse(folder[4..], out _)
            ? path[..start] + "app-*" + path[end..] : path;
    }

    internal static bool Matches(string id, string other) => string.Equals(id, other,
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    internal DesktopAccess Share(DesktopWindow window, bool app)
    {
        if (!app)
            return Windows.Any(w => w.Id == window.Id) ? this : this with { Windows = [.. Windows, window] };
        if (string.IsNullOrEmpty(window.AppId) || Apps.Any(a => Matches(a.Id, window.AppId)))
            return this;
        return this with { Apps = [.. Apps, new(window.AppId, window.Application)] };
    }

    internal DesktopAccess StopWindow(string id) => this with { Windows = Windows.Where(w => w.Id != id).ToArray() };
    internal DesktopAccess StopApp(string id) => this with { Apps = Apps.Where(a => !Matches(a.Id, id)).ToArray() };

    internal static DesktopAccess Read(JsonObject entry, bool legacy)
    {
        if (!entry.ContainsKey("desktopAccess"))
            return new(legacy ? DesktopMode.All : DesktopMode.Off);
        if (entry["desktopAccess"] is not JsonObject access)
            return new(DesktopMode.Off);
        var mode = Text(access, "mode") switch
        {
            "all" => DesktopMode.All,
            "selected" => DesktopMode.Selected,
            _ => DesktopMode.Off,
        };
        var apps = new List<DesktopApp>();
        if (access["apps"] is JsonArray saved)
            foreach (var item in saved.OfType<JsonObject>())
                if (Text(item, "id") is { Length: > 0 } id && Text(item, "name") is { Length: > 0 } name)
                    apps.Add(new(id, name));
        return new(mode) { Apps = apps };
    }

    private static string? Text(JsonObject obj, string key) =>
        obj[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    internal string ModeName => Mode switch { DesktopMode.All => "all", DesktopMode.Selected => "selected", _ => "off" };

    internal JsonObject ToJson() => new()
    {
        ["mode"] = ModeName,
        ["apps"] = new JsonArray(Apps.Select(app => (JsonNode)new JsonObject { ["id"] = app.Id, ["name"] = app.Name }).ToArray()),
    };
}
