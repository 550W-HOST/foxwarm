using AppKit;
using Foundation;
using WebKit;

namespace Foxwarm.Desktop;

/// <summary>
/// The application: its instance windows ([D-desktop-instances]), each showing its own
/// instance, local Main and the host settings. The main window, the first one, stays when
/// closed and Open Foxwarm shows it again; other instance windows close. The open instance
/// windows, each with its instance and frame, are saved and reopen at the next launch.
/// </summary>
[Register("FoxwarmDesktopApplication")]
internal sealed partial class DesktopApplication : NSApplicationDelegate
{
    private readonly List<DesktopWindow> windows = [];
    // Content-rule list numbers of the open instance windows.
    private readonly HashSet<int> ruleNumbers = [];
    private DesktopWindow? main;
    private DesktopDownloads? downloads;
    private WKContentRuleListStore? rulesStore;
    private string data = "";
    private DesktopInstances? instances;
    // The instance window that was key last, directly or through one of its app windows.
    private DesktopWindow? lastActive;
    // The open instance windows that have been key, most recently first, counting their app windows.
    private readonly List<DesktopWindow> recent = [];
    private NSTimer? saveTimer;

    internal bool Exiting { get; private set; }

    internal DesktopInstances Instances => instances!;

    internal DesktopDownloads Downloads => downloads!;

    internal WKContentRuleListStore RulesStore => rulesStore!;

    public override void DidFinishLaunching(NSNotification notification)
    {
        var appMenu = new NSMenu();
        appMenu.AddItem(new NSMenuItem("Open Foxwarm", (_, _) => main?.Show()));
        appMenu.AddItem(NSMenuItem.SeparatorItem);
        appMenu.AddItem(
            new NSMenuItem(
                "Quit Foxwarm",
                "q",
                (_, _) => NSApplication.SharedApplication.Terminate(null)
            )
        );
        var menu = new NSMenu();
        menu.AddItem(new NSMenuItem { Submenu = appMenu });
        // No key equivalent: the focused page sees key equivalents before the menu does, and Code
        // uses Command-N, Option-Command-N, Shift-Command-N and Option-Shift-Command-N.
        var file = new NSMenu("File");
        file.AddItem(new NSMenuItem("New Window", (_, _) => NewWindow()));
        menu.AddItem(new NSMenuItem("File") { Submenu = file });
        var edit = new NSMenu("Edit");
        edit.AddItem(new NSMenuItem("Undo", new ObjCRuntime.Selector("undo:"), "z"));
        edit.AddItem(new NSMenuItem("Cut", new ObjCRuntime.Selector("cut:"), "x"));
        edit.AddItem(new NSMenuItem("Copy", new ObjCRuntime.Selector("copy:"), "c"));
        edit.AddItem(new NSMenuItem("Paste", new ObjCRuntime.Selector("paste:"), "v"));
        edit.AddItem(new NSMenuItem("Select All", new ObjCRuntime.Selector("selectAll:"), "a"));
        menu.AddItem(new NSMenuItem("Edit") { Submenu = edit });
        // The fallback entry, also for a page without the brand row (an older WebUI, an error page).
        var instancesMenu = new NSMenu("Instances") { Delegate = new InstancesMenuUpdater(this) };
        menu.AddItem(new NSMenuItem("Instances") { Submenu = instancesMenu });
        NSApplication.SharedApplication.MainMenu = menu;
        // A second start shows the main window, like Open Foxwarm.
        NSDistributedNotificationCenter.DefaultCenter.AddObserver(
            new NSString(Program.OpenMainNotification),
            null,
            NSOperationQueue.MainQueue,
            _ => main?.Show()
        );
        data = Path.GetFullPath(
            Environment.GetEnvironmentVariable("FOXWARM_DATA_DIR")
                ?? Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    "Library",
                    "Application Support",
                    "Foxwarm",
                    "Desktop",
                    "data"
                )
        );
        instances = DesktopInstances.Load(data);
        var saved = instances.Windows;
        for (var index = 0; index < saved.Count; index++)
        {
            var window = new DesktopWindow(this, saved[index].Instance, isMain: index == 0, TakeRuleNumber());
            window.Place(saved[index]);
            windows.Add(window);
        }
        main = windows[0];
        // The other windows first, so that the main window ends in front.
        foreach (var window in windows.Skip(1).Append(main))
            window.Show();
        Start();
    }

    private void Start()
    {
        try
        {
            var rulesDirectory = Path.Combine(data, "webkit-content-rules");
            Directory.CreateDirectory(rulesDirectory);
            rulesStore = WKContentRuleListStore.FromUrl(NSUrl.FromFilename(rulesDirectory));
            downloads = new DesktopDownloads(() => (lastActive ?? main)?.Window);
            // Local Main starts at launch only when a window shows the local instance: that
            // window's first switch starts it.
            foreach (var window in windows.ToArray())
                window.Startup = window.StartAsync();
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            main!.ShowMessage("Foxwarm could not start.\n\n" + error.Message);
        }
    }

    private int TakeRuleNumber()
    {
        var number = 0;
        while (!ruleNumbers.Add(number))
            number++;
        return number;
    }

    /// <summary>Whether an instance window shows this remote; its remove button is then absent.</summary>
    internal bool Shows(Uri remote) => windows.Any(window => window.Instance == remote);

    /// <summary>Opens a new instance window, cascaded from the window whose menu asked for it.</summary>
    internal void OpenWindow(Uri? instance, DesktopWindow from)
    {
        if (Exiting || rulesStore is null)
            return;
        var window = new DesktopWindow(this, instance, isMain: false, TakeRuleNumber());
        window.PlaceAfter(from);
        // Past instance windows already there, such as a second window opened from the same one.
        for (var step = 0; step < windows.Count; step++)
        {
            var origin = window.Window.Frame.Location;
            var below = windows.FirstOrDefault(other => other.Window.IsVisible && other.Window.Frame.Location == origin);
            if (below is null)
                break;
            window.PlaceAfter(below);
        }
        windows.Add(window);
        window.Show();
        window.Startup = window.StartAsync();
        SaveWindows();
    }

    /// <summary>
    /// File › New Window: a new window on the instance of the window the Instances menu acts on,
    /// cascaded from it.
    /// </summary>
    private void NewWindow()
    {
        if (main is null)
            return;
        var from = MenuTarget;
        OpenWindow(from.Instance, from);
    }

    internal void WindowClosed(DesktopWindow window)
    {
        windows.Remove(window);
        recent.Remove(window);
        ruleNumbers.Remove(window.RuleNumber);
        if (lastActive == window)
            lastActive = null;
        if (!Exiting)
            SaveWindows();
    }

    internal void WindowActivated(DesktopWindow window)
    {
        lastActive = window;
        recent.Remove(window);
        recent.Insert(0, window);
    }

    /// <summary>
    /// The instance menu's ordinary choice for <paramref name="from"/>: when another visible or
    /// minimized instance window shows that instance, the most recently key one comes to the front
    /// instead and <paramref name="from"/> keeps its instance; otherwise <paramref name="from"/>
    /// switches, also when it already shows the instance.
    /// </summary>
    internal void SwitchTo(DesktopWindow from, Uri? instance)
    {
        if (Exiting)
            return;
        var shown =
            from.Instance == instance
                ? null
                : recent
                    .Concat(windows)
                    .FirstOrDefault(window =>
                        window != from
                        && !window.IsClosed
                        && (window.Window.IsVisible || window.Window.IsMiniaturized)
                        && window.Instance == instance
                    );
        if (shown is null)
        {
            _ = from.SwitchAsync(instance);
            return;
        }
        shown.Show();
        // Choosing the local instance starts it, also when that window shows it stopped, failed or
        // stopping; a start during a stop waits for the stop.
        if (instance is null && (shown.WaitingForLocal || stoppingLocal))
            _ = shown.SwitchAsync(null);
    }

    /// <summary>
    /// The window the menu bar acts on (the Instances menu switches it, New Window opens its
    /// instance): the instance window that was key last while it is still visible, otherwise the
    /// main window.
    /// </summary>
    private DesktopWindow MenuTarget =>
        lastActive is { IsClosed: false } window && window.Window.IsVisible ? window : main!;

    internal void RemoveRemote(Uri remote)
    {
        if (!Shows(remote))
            instances?.Remove(remote);
    }

    /// <summary>Saves the windows a little later, after a move or resize settles.</summary>
    internal void ScheduleSave()
    {
        if (Exiting || instances is null)
            return;
        saveTimer?.Invalidate();
        saveTimer = NSTimer.CreateScheduledTimer(1, false, _ => SaveWindows());
    }

    /// <summary>Saves the open instance windows, the main window first.</summary>
    internal void SaveWindows()
    {
        saveTimer?.Invalidate();
        saveTimer = null;
        instances?.SaveWindows(windows.Select(window => window.State()));
    }

    public override bool ApplicationShouldHandleReopen(NSApplication sender, bool hasVisibleWindows)
    {
        // A Dock or Finder reopen with every window closed or minimized shows the main window;
        // otherwise activating the app is enough. A second start shows it in any case
        // (Program.OpenMainNotification).
        if (!hasVisibleWindows)
            main?.Show();
        return true;
    }

    public override bool ApplicationShouldTerminateAfterLastWindowClosed(NSApplication sender) =>
        false;

    public override NSApplicationTerminateReply ApplicationShouldTerminate(NSApplication sender)
    {
        if (!Exiting)
        {
            // Before any window closes, so that every open window reopens at the next launch.
            SaveWindows();
            Exiting = true;
            downloads?.Close();
            foreach (var window in windows.ToArray())
                window.BeginExit();
            _ = StopAsync(sender);
        }
        return NSApplicationTerminateReply.Later;
    }

    private async Task StopAsync(NSApplication sender)
    {
        try
        {
            foreach (var window in windows.ToArray())
            {
                await window.Startup;
                window.StopLoading();
            }
            await StopLocalHostAsync();
        }
        finally
        {
            sender.ReplyToApplicationShouldTerminate(true);
        }
    }
}
