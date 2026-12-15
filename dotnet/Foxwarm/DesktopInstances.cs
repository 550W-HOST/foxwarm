using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.DesktopControl;

namespace Foxwarm;

/// <summary>
/// An instance window to reopen at the next launch: the instance it shows (null for the local
/// instance) and its frame, if known. The frame is in the platform's own screen units: on
/// Windows the restored window rectangle in physical pixels as the window placement reports it,
/// on macOS the window frame in points with the origin at the bottom left.
/// </summary>
internal sealed record DesktopWindowState(Uri? Instance, FrameRect? Frame = null, bool Maximized = false);

/// <summary>
/// The Desktop hosts' instances: the local instance, whose Main runs inside the app, and the
/// remote instances the user added by URL, for which the app is only a browser shell. The
/// host owns the list, its instance windows and Allow desktop control in its settings file in
/// the Desktop data directory, outside Main's configuration. Pages can neither read nor change it.
/// </summary>
internal sealed class DesktopInstances
{
    internal const string FileName = "desktop-settings.json";
    private const string Local = "local";
    private readonly string? path;
    private readonly List<Uri> remotes = [];
    private readonly List<DesktopWindowState> windows = [];

    private DesktopInstances(string? path) => this.path = path;

    /// <summary>Remote instances in the order they were added, each normalized by <see cref="Normalize"/>.</summary>
    internal IReadOnlyList<Uri> Remotes => remotes;

    /// <summary>
    /// The instance windows to open, the main window first; never empty. Each instance is the
    /// local one (null) or a listed remote.
    /// </summary>
    internal IReadOnlyList<DesktopWindowState> Windows => windows;

    /// <summary>
    /// Allow desktop control: whether local Main's master offers the desktop tools
    /// ([D-desktop-local-desktop-tools]). On unless the file turns it off.
    /// </summary>
    internal bool DesktopControl { get; private set; } = true;

    /// <summary>
    /// Reads the settings file in a Desktop data directory. A missing or unreadable file
    /// opens one window on the local instance, with no remotes; invalid entries are skipped. A
    /// file without a window list (written before 2026-12-14) opens one window on its
    /// <c>selected</c> instance.
    /// </summary>
    internal static DesktopInstances Load(string dataRoot)
    {
        var instances = new DesktopInstances(Path.Combine(dataRoot, FileName));
        try
        {
            instances.Read(File.ReadAllText(instances.path!));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Missing or unreadable: the defaults.
        }
        instances.EnsureWindow();
        return instances;
    }

    /// <summary>Settings parsed from text, without a file (tests).</summary>
    internal static DesktopInstances Parse(string json)
    {
        var instances = new DesktopInstances(null);
        instances.Read(json);
        instances.EnsureWindow();
        return instances;
    }

    // The main window always opens, on the local instance unless the file says otherwise.
    private void EnsureWindow()
    {
        if (windows.Count == 0)
            windows.Add(new DesktopWindowState(null));
    }

    private void Read(string json)
    {
        JsonNode? root;
        try
        {
            root = JsonNode.Parse(json);
        }
        catch (JsonException)
        {
            return;
        }
        if (root is not JsonObject settings)
            return;
        if (settings["remotes"] is JsonArray list)
            foreach (var item in list)
                if (
                    item is JsonObject remote
                    && remote["url"] is JsonValue value
                    && value.TryGetValue<string>(out var text)
                    && Normalize(text) is { } url
                    && !remotes.Contains(url)
                )
                    remotes.Add(url);
        if (settings["windows"] is JsonArray saved)
            foreach (var item in saved)
                if (item is JsonObject window && window["instance"] is JsonValue instance && instance.TryGetValue<string>(out var choice))
                    windows.Add(new DesktopWindowState(
                        Listed(choice),
                        ReadFrame(window["frame"]),
                        window["maximized"] is JsonValue maximized && maximized.TryGetValue<bool>(out var flag) && flag
                    ));
        if (settings["desktopControl"] is JsonValue control && control.TryGetValue<bool>(out var allowed))
            DesktopControl = allowed;
        // A file from before the window list: its selected instance in one window.
        if (
            windows.Count == 0
            && settings["selected"] is JsonValue selected
            && selected.TryGetValue<string>(out var old)
        )
            windows.Add(new DesktopWindowState(Listed(old)));
    }

    // "local", or a URL of the list; anything else shows the local instance.
    private Uri? Listed(string choice) =>
        choice != Local && Normalize(choice) is { } url ? remotes.FirstOrDefault(remote => remote == url) : null;

    private static FrameRect? ReadFrame(JsonNode? node)
    {
        if (node is not JsonArray { Count: 4 } numbers)
            return null;
        Span<double> values = stackalloc double[4];
        for (var index = 0; index < 4; index++)
        {
            if (numbers[index] is not JsonValue number || !number.TryGetValue<double>(out var value) || !double.IsFinite(value))
                return null;
            values[index] = value;
        }
        return values[2] > 0 && values[3] > 0 ? new FrameRect(values[0], values[1], values[2], values[3]) : null;
    }

    internal string ToJson()
    {
        var list = new JsonArray();
        foreach (var remote in remotes)
            list.Add((JsonNode)new JsonObject { ["url"] = remote.AbsoluteUri });
        var saved = new JsonArray();
        foreach (var window in Windows)
        {
            var item = new JsonObject { ["instance"] = window.Instance?.AbsoluteUri ?? Local };
            if (window.Frame is { } frame)
                item["frame"] = new JsonArray(frame.X, frame.Y, frame.Width, frame.Height);
            if (window.Maximized)
                item["maximized"] = true;
            saved.Add((JsonNode)item);
        }
        return new JsonObject
        {
            ["remotes"] = list,
            ["windows"] = saved,
            ["desktopControl"] = DesktopControl,
        }.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
    }

    /// <summary>
    /// Replaces the instance windows to reopen, the main window first. An instance that isn't
    /// listed shows the local instance.
    /// </summary>
    internal void SaveWindows(IEnumerable<DesktopWindowState> current)
    {
        windows.Clear();
        foreach (var window in current)
            windows.Add(window.Instance is { } remote && !remotes.Contains(remote) ? window with { Instance = null } : window);
        EnsureWindow();
        Save();
    }

    /// <summary>
    /// The desktop tools local Main's master offers over the host's desktop driver, on as Allow
    /// desktop control says ([D-desktop-local-desktop-tools]). None without a driver: macOS has
    /// none yet.
    /// </summary>
    internal DesktopTools? CreateDesktopTools(IDesktopDriver? driver) =>
        driver is null ? null : new DesktopTools(driver) { Enabled = DesktopControl };

    /// <summary>Turns Allow desktop control on or off and saves it.</summary>
    internal void SetDesktopControl(bool allowed)
    {
        if (DesktopControl == allowed)
            return;
        DesktopControl = allowed;
        Save();
    }

    /// <summary>Adds a remote (or finds the same one already listed) and returns the listed URL.</summary>
    internal Uri Add(Uri url)
    {
        var normalized = Normalize(url.AbsoluteUri) ?? throw new ArgumentException("Not an instance URL.", nameof(url));
        var existing = remotes.FirstOrDefault(remote => remote == normalized);
        if (existing is not null)
            return existing;
        remotes.Add(normalized);
        Save();
        return normalized;
    }

    /// <summary>Removes a remote; a saved window that showed it shows the local instance.</summary>
    internal void Remove(Uri url)
    {
        if (!remotes.Remove(url))
            return;
        for (var index = 0; index < windows.Count; index++)
            if (windows[index].Instance == url)
                windows[index] = windows[index] with { Instance = null };
        Save();
    }

    private void Save()
    {
        if (path is null)
            return;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            var temporary = path + ".tmp";
            File.WriteAllText(temporary, ToJson());
            File.Move(temporary, path, overwrite: true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // The change still applies to this run.
            Console.Error.WriteLine("Desktop settings could not be saved: " + error.Message);
        }
    }

    /// <summary>
    /// The instance URL for what the user typed: an absolute HTTP(S) URL without user
    /// information, query or fragment, whose path is the instance's base path and ends with
    /// <c>/</c>. Without a scheme, local-looking hosts (localhost, IP addresses, names without
    /// a dot) get <c>http://</c> and others <c>https://</c>. Null for anything else.
    /// </summary>
    internal static Uri? Normalize(string? input)
    {
        var text = input?.Trim();
        if (string.IsNullOrEmpty(text))
            return null;
        if (!text.Contains("://", StringComparison.Ordinal))
            text = (LooksLocal(text) ? "http://" : "https://") + text;
        if (
            !Uri.TryCreate(text, UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https")
            || string.IsNullOrEmpty(uri.Host)
            || uri.UserInfo.Length > 0
        )
            return null;
        var basePath = uri.AbsolutePath.EndsWith('/') ? uri.AbsolutePath : uri.AbsolutePath + "/";
        return new Uri(uri.GetComponents(UriComponents.SchemeAndServer, UriFormat.UriEscaped) + basePath);
    }

    private static bool LooksLocal(string text)
    {
        var end = text.IndexOfAny(['/', '?', '#']);
        var authority = end < 0 ? text : text[..end];
        if (authority.StartsWith('['))
            return true;
        var colon = authority.LastIndexOf(':');
        var host = colon < 0 ? authority : authority[..colon];
        return host.Equals("localhost", StringComparison.OrdinalIgnoreCase)
            || System.Net.IPAddress.TryParse(host, out _)
            || !host.Contains('.');
    }

    /// <summary>
    /// The stop confirmation's detail. Stopping interrupts running turns; Main's startup
    /// recovery resumes them the next time the local instance starts.
    /// </summary>
    internal static string RunningSessionsText(int running) =>
        running switch
        {
            <= 0 => "No Sessions are running.",
            1 => "1 Session is running. It pauses now and continues when the local instance starts again.",
            _ => running.ToString(System.Globalization.CultureInfo.InvariantCulture)
                + " Sessions are running. They pause now and continue when the local instance starts again.",
        };

    /// <summary>
    /// The stop confirmation's detail when it is asked in one window: the other instance windows
    /// that show the local instance (they show it as stopped afterwards), then the running Sessions.
    /// </summary>
    internal static string StopLocalText(int running, int otherWindows, bool shownHere)
    {
        var windows = otherWindows switch
        {
            <= 0 => "",
            1 => shownHere ? "It is also open in another window. " : "It is open in another window. ",
            _ => (shownHere ? "It is also open in " : "It is open in ")
                + otherWindows.ToString(System.Globalization.CultureInfo.InvariantCulture)
                + " other windows. ",
        };
        return windows + RunningSessionsText(running);
    }

    /// <summary>The menu's name for a remote: its host, port and base path, as typed.</summary>
    internal static string Label(Uri url)
    {
        var basePath = Uri.UnescapeDataString(url.AbsolutePath).TrimEnd('/');
        return url.Authority + basePath;
    }
}

/// <summary>
/// The brand row's request to open the host's instance menu:
/// <c>{ "type": "instance-menu", "anchor": [x, y, w, h] }</c>, in the page's viewport CSS
/// pixels, with no other members. The host draws the menu; the page learns nothing back.
/// </summary>
internal readonly record struct DesktopInstanceMenuRequest(FrameRect Anchor)
{
    internal static DesktopInstanceMenuRequest? Parse(string? json)
    {
        if (string.IsNullOrEmpty(json) || json.Length > 1024)
            return null;
        try
        {
            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return null;
            string? type = null;
            FrameRect? anchor = null;
            var members = 0;
            foreach (var member in root.EnumerateObject())
            {
                members++;
                switch (member.Name)
                {
                    case "type" when member.Value.ValueKind == JsonValueKind.String:
                        type = member.Value.GetString();
                        break;
                    case "anchor":
                        anchor = DesktopFrameRegions.ParseRect(member.Value);
                        if (anchor is null)
                            return null;
                        break;
                    default:
                        return null;
                }
            }
            if (members != 2 || type != "instance-menu" || anchor is not { } rect)
                return null;
            return new DesktopInstanceMenuRequest(rect);
        }
        catch (JsonException)
        {
            return null;
        }
    }
}

/// <summary>
/// The page's request to close its window as the title bar's close button does:
/// <c>{ "type": "close-window" }</c>, with no other members. The WebUI sends it on Windows for
/// Ctrl+Shift+W, a key the host never sees itself; the page learns nothing back.
/// </summary>
internal static class DesktopCloseWindowRequest
{
    internal static bool Matches(string? json)
    {
        if (string.IsNullOrEmpty(json) || json.Length > 256)
            return false;
        try
        {
            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;
            return root.ValueKind == JsonValueKind.Object
                && root.EnumerateObject().Count() == 1
                && root.TryGetProperty("type", out var type)
                && type.ValueKind == JsonValueKind.String
                && type.GetString() == "close-window";
        }
        catch (JsonException)
        {
            return false;
        }
    }
}
