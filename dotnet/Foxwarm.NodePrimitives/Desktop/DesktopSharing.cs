using Foxwarm.Nodes;

namespace Foxwarm.DesktopControl;

internal sealed record SharingPrompt(string Title, string Body, string Accept, string Cancel);

internal sealed record SharingItem(string Label)
{
    internal bool Checked { get; init; }
    internal IReadOnlyList<SharingItem> Children { get; init; } = [];
    internal Func<DesktopAccess, DesktopAccess>? Change { get; init; }
    internal SharingPrompt? Prompt { get; init; }
    internal bool Picker { get; init; }
    internal bool IsSeparator { get; init; }
    internal bool Disabled => !Picker && Change is null && Children.Count == 0;

    internal static SharingItem Separator { get; } = new("") { IsSeparator = true };
}

// Both hosts use the same choices. List windows only when Share is opened, after
// the tray menu closes, so an ordinary menu open never asks for capture permission.
internal sealed class DesktopSharing(DesktopTools tools, string server, bool chinese = false)
{
    private readonly DesktopSharingText text = new(chinese);

    internal SharingItem Menu()
    {
        var access = tools.CurrentSharing();
        SharingItem Mode(string label, DesktopMode mode, SharingPrompt? prompt = null) => new(label)
        {
            Checked = access.Mode == mode,
            Prompt = prompt,
            Change = current => current with { Mode = mode },
        };
        var items = new List<SharingItem>
        {
            Mode(text.Off, DesktopMode.Off),
            Mode(text.Selected, DesktopMode.Selected, new(text.SelectedTitle(server), text.SelectedBody, text.Continue, text.Cancel)),
            Mode(text.All, DesktopMode.All, new(text.AllTitle(server), text.AllBody, text.Share, text.Cancel)),
        };
        if (access.Mode == DesktopMode.Selected)
        {
            items.Add(SharingItem.Separator);
            items.Add(new(text.Choose) { Picker = true });
            var stop = new List<SharingItem>();
            foreach (var app in access.Apps)
                stop.Add(new(text.StopApp(app.Name)) { Change = current => current.StopApp(app.Id) });
            var titles = WindowTitles(access.Windows);
            foreach (var window in access.Windows)
                stop.Add(new(text.StopWindow(titles[window.Id])) { Change = current => current.StopWindow(window.Id) });
            if (stop.Count == 0)
                stop.Add(new(text.Empty));
            else if (stop.Count > 1)
                stop.Add(new(text.StopAll) { Change = current => new(current.Mode) });
            items.Add(new(text.Sharing) { Children = stop });
        }
        return new(text.Control) { Children = items };
    }

    private static string Short(string title)
    {
        var line = title.ReplaceLineEndings(" ").Replace('\t', ' ');
        return line.Length <= 65 ? line : line[..(char.IsHighSurrogate(line[63]) ? 63 : 64)] + "…";
    }

    // Windows of the same application with the same title get (2), (3), … appended.
    private static IReadOnlyDictionary<string, string> WindowTitles(IReadOnlyList<DesktopWindow> windows)
    {
        var counts = new Dictionary<(string App, string Title), int>();
        var titles = new Dictionary<string, string>();
        foreach (var window in windows)
        {
            var app = window.AppId.Length > 0 ? window.AppId : window.Application;
            var key = (app, window.Title);
            counts.TryGetValue(key, out var count);
            count++;
            counts[key] = count;
            titles[window.Id] = Short(window.Title) + (count > 1 ? " (" + count + ")" : "");
        }
        return titles;
    }

    private async Task<IReadOnlyList<SharingItem>> Picker()
    {
        IReadOnlyList<DesktopWindow> windows;
        try { windows = await tools.Choices(default); }
        catch (HostToolException error) when (error.Code is "screen_recording_required" or "screen_recording_and_accessibility_required")
        {
            return [new(text.ScreenRecordingRequired)];
        }
        catch (HostToolException) { return [new(text.ListWindowsFailed)]; }
        if (windows.Count == 0)
            return [new(text.NoWindows)];
        var access = tools.Access;
        var titles = WindowTitles(windows);
        SharingItem Row(DesktopWindow window, bool grouped)
        {
            var choices = new List<SharingItem>
            {
                new(text.ThisWindow) { Checked = access.Allows(window), Change = current => current.Share(window, false) },
            };
            if (window.AppId.Length > 0)
                choices.Add(new(text.AllWindows(window.Application))
                {
                    Checked = access.Apps.Any(app => app.Id == window.AppId),
                    Prompt = new(text.AppTitle(window.Application, server), text.AppBody, text.Share, text.Cancel),
                    Change = current => current.Share(window, true),
                });
            var prefix = grouped || window.Application.Length == 0 ? "" : window.Application + " — ";
            return new(prefix + titles[window.Id]) { Children = choices };
        }
        if (windows.Count <= 12)
            return windows.Select(w => Row(w, false)).ToArray();
        return windows.GroupBy(w => w.Application).Select(group => group.Count() == 1 ? Row(group.First(), false)
            : new SharingItem(group.Key) { Children = group.Select(w => Row(w, true)).ToArray() }).ToArray();
    }

    internal async Task Run(SharingItem item, Func<IReadOnlyList<SharingItem>, SharingItem?> choose, Func<SharingPrompt, Task<bool>> confirm)
    {
        if (item.Picker)
        {
            if (choose(await Picker()) is not { } selected)
                return;
            item = selected;
        }
        if (item.Checked || item.Change is null || (item.Prompt is { } prompt && !await confirm(prompt)))
            return;
        tools.ChangeAccess(item.Change);
    }
}
