using Foxwarm.DesktopControl;
using Foxwarm.WindowsShell;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.Web.WebView2.Core;

namespace Foxwarm.Desktop;

/// <summary>
/// The app: its instance windows, the notification icon, local Main and the host settings
/// ([D-desktop-instances]). Each instance window shows its own instance; the main window, the
/// first one, hides to the notification area when closed, and the others close. The open
/// instance windows, each with its instance and frame, are saved and reopen at the next launch.
/// </summary>
internal sealed partial class DesktopShell
{
    private readonly List<DesktopWindow> windows = [];
    private readonly DesktopDownloads downloads = new();
    // WebView2 starts once a window is first shown; a sign-in start runs only Main until then.
    private readonly TaskCompletionSource shown = new();
    private readonly DesktopWindow main;
    private readonly DesktopNative native;
    private readonly string data;
    private readonly DesktopInstances instances;
    // The desktop tools that local Main's master offers ([D-desktop-local-desktop-tools]); the
    // tray's Allow desktop control turns them off.
    private readonly DesktopTools desktop;
    private readonly DispatcherQueueTimer saveTimer;
    // The saved windows after the main one; they open with the main window's first showing.
    private IReadOnlyList<DesktopWindowState> pending;
    private bool restored;
    private Task<CoreWebView2Environment>? environment;
    private bool profileReady;
    private Task startup = Task.CompletedTask;
    // The instance window that is active now, and the one that was active last.
    private DesktopWindow? active;
    private DesktopWindow? lastActive;
    // The open instance windows that have been active, most recently first, counting the
    // activation of their app windows.
    private readonly List<DesktopWindow> recent = [];

    internal DesktopShell()
    {
        data = Path.GetFullPath(
            Environment.GetEnvironmentVariable("FOXWARM_DATA_DIR")
                ?? Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Foxwarm",
                    "Desktop",
                    "data"
                )
        );
        instances = DesktopInstances.Load(data);
        var dispatcher = DispatcherQueue.GetForCurrentThread();
        desktop = instances.CreateDesktopTools(new WindowsDesktop(action => dispatcher.TryEnqueue(() => action())))!;
        var saved = instances.Windows;
        main = new DesktopWindow(this, saved[0].Instance, isMain: true);
        windows.Add(main);
        native = new DesktopNative(main, OpenMain, ExitApplication, Shutdown, TrayInstanceMenu, ShortcutInstanceMenu, () => desktop.Enabled, ToggleDesktopControl);
        main.Place(saved[0]);
        pending = saved.Skip(1).ToArray();
        saveTimer = main.DispatcherQueue.CreateTimer();
        saveTimer.Interval = TimeSpan.FromSeconds(1);
        saveTimer.IsRepeating = false;
        saveTimer.Tick += (_, _) => SaveWindows();
    }

    internal DispatcherQueue Dispatcher => main.DispatcherQueue;

    internal bool Exiting { get; private set; }

    internal DesktopInstances Instances => instances;

    internal DesktopDownloads Downloads => downloads;

    // Allow desktop control in the tray menu: turning it off stops a running desktop action.
    private void ToggleDesktopControl()
    {
        var allowed = !desktop.Enabled;
        desktop.Enabled = allowed;
        instances.SetDesktopControl(allowed);
    }

    /// <summary>Whether an instance window shows this remote; its remove button is then absent.</summary>
    internal bool Shows(Uri remote) => windows.Any(window => window.Instance == remote);

    internal void Start(bool tray)
    {
        if (!tray)
            OpenMain();
        startup = StartAsync();
    }

    private async Task StartAsync()
    {
        // Local Main starts at launch only when a window shows the local instance, also for the
        // sign-in start.
        if (main.Instance is null || pending.Any(window => window.Instance is null))
            await EnsureLocalAsync(null);
        if (Exiting)
            return;
        await shown.Task;
        if (Exiting)
            return;
        main.Startup = StartWindowAsync(main);
        await main.Startup;
    }

    // A window whose web view fails keeps its message; local Main stops only if that window shows
    // it and no other window uses it.
    private async Task StartWindowAsync(DesktopWindow window)
    {
        if (!await window.StartAsync())
            await StopUnusedLocalAsync(window);
    }

    /// <summary>The app's one WebView2 environment and profile, created when a window is first shown.</summary>
    internal Task<CoreWebView2Environment> EnvironmentAsync() => environment ??= CreateEnvironmentAsync();

    private async Task<CoreWebView2Environment> CreateEnvironmentAsync()
    {
        await shown.Task;
        return await CoreWebView2Environment.CreateWithOptionsAsync(null, Path.Combine(data, "webview2"), null);
    }

    /// <summary>Profile settings shared by every window, applied with the first web view.</summary>
    internal void UseProfile(CoreWebView2Environment environment, CoreWebView2 core)
    {
        if (profileReady)
            return;
        profileReady = true;
        DesktopDownloads.UseFolder(core.Profile, Path.Combine(environment.UserDataFolder, "Downloads"));
    }

    /// <summary>
    /// Shows the main window (Open, the second start, reopening). Its first showing also reopens
    /// the other saved windows, behind it.
    /// </summary>
    internal void OpenMain()
    {
        if (Exiting)
            return;
        shown.TrySetResult();
        if (!restored)
        {
            restored = true;
            foreach (var state in pending)
                OpenWindow(state, null);
            pending = [];
        }
        main.Show();
    }

    /// <summary>
    /// Opens another instance window: a saved one at its frame, or a new one cascaded from the
    /// window whose menu asked for it.
    /// </summary>
    internal void OpenWindow(DesktopWindowState state, DesktopWindow? from)
    {
        if (Exiting)
            return;
        var window = new DesktopWindow(this, state.Instance, isMain: false);
        windows.Add(window);
        if (from is null)
            window.Place(state);
        else
        {
            window.PlaceAfter(from);
            // Past instance windows already there, such as a second window opened from the same one.
            for (var step = 0; step < windows.Count; step++)
            {
                var position = window.AppWindow.Position;
                var below = windows.FirstOrDefault(other =>
                    other != window
                    && other.AppWindow.IsVisible
                    && other.AppWindow.Position.X == position.X
                    && other.AppWindow.Position.Y == position.Y
                );
                if (below is null)
                    break;
                window.PlaceAfter(below);
            }
        }
        window.Show();
        window.Startup = StartWindowAsync(window);
        if (from is not null)
            SaveWindows();
    }

    /// <summary>
    /// The instance menu's ordinary choice in <paramref name="from"/>: when another visible or
    /// minimized instance window shows that instance, the most recently active one comes to the
    /// front instead and <paramref name="from"/> keeps its instance; otherwise
    /// <paramref name="from"/> switches, also when it already shows the instance.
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
                        window != from && !window.IsClosed && window.AppWindow.IsVisible && window.Instance == instance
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

    internal void WindowClosed(DesktopWindow window)
    {
        windows.Remove(window);
        recent.Remove(window);
        if (active == window)
            active = null;
        if (lastActive == window)
            lastActive = null;
        native.ActivateShortcut(active is not null);
        if (!Exiting)
            SaveWindows();
    }

    /// <summary>
    /// Tracks the active instance window: the menu's keyboard entries switch it, and
    /// Ctrl+Shift+F1 is registered while an instance window is active.
    /// </summary>
    internal void WindowActivated(DesktopWindow window, bool isActive)
    {
        if (isActive)
        {
            // The tray menu brings the hidden main window to the foreground without showing it.
            if (!window.AppWindow.IsVisible)
                return;
            active = window;
            lastActive = window;
            Activated(window);
        }
        else if (active == window)
            active = null;
        native.ActivateShortcut(active is not null);
    }

    /// <summary>
    /// One of <paramref name="owner"/>'s app windows was activated: Switch instance… acts on
    /// <paramref name="owner"/>. The hot key stays registered only while an instance window is active.
    /// </summary>
    internal void AppWindowActivated(DesktopWindow owner)
    {
        if (owner.IsClosed)
            return;
        lastActive = owner;
        Activated(owner);
    }

    private void Activated(DesktopWindow window)
    {
        recent.Remove(window);
        recent.Insert(0, window);
    }

    // Switch instance… in the tray menu: the window the user was in before the menu opened, or
    // the main window. Chosen before the menu takes the foreground.
    private Action TrayInstanceMenu()
    {
        var target = lastActive ?? main;
        // The menu activates the main window; a choice in the instance menu doesn't count that.
        var order = recent.ToArray();
        return () =>
        {
            if (Exiting)
                return;
            recent.Clear();
            recent.AddRange(order.Where(window => !window.IsClosed));
            if (target.IsClosed)
                target = main;
            if (target == main)
                OpenMain();
            else
                target.Show();
            target.OpenInstanceMenu(target, null);
        };
    }

    private void ShortcutInstanceMenu()
    {
        var target = active ?? lastActive ?? main;
        target.OpenInstanceMenu(target, null);
    }

    internal void RemoveRemote(Uri remote)
    {
        if (!Shows(remote))
            instances.Remove(remote);
    }

    /// <summary>Saves the windows a little later, after a move or resize settles.</summary>
    internal void ScheduleSave()
    {
        if (restored && !Exiting)
            saveTimer.Start();
    }

    /// <summary>
    /// Saves the open instance windows, the main window first. Nothing is saved before the saved
    /// windows have reopened (a sign-in start that was never opened keeps them).
    /// </summary>
    internal void SaveWindows()
    {
        saveTimer.Stop();
        if (!restored)
            return;
        instances.SaveWindows(windows.Select(window => window.State()));
    }

    internal async void ExitApplication()
    {
        if (Exiting)
            return;
        // Before any window closes, so that every open window reopens at the next launch.
        SaveWindows();
        Exiting = true;
        shown.TrySetResult();
        downloads.Close();
        var closing = windows.ToArray();
        foreach (var window in closing)
            window.BeginExit();
        try
        {
            await startup;
            foreach (var window in closing)
                await window.Startup;
            foreach (var window in closing)
                window.CloseView();
            await StopLocalHostAsync();
        }
        finally
        {
            foreach (var window in closing)
                if (window != main)
                    window.Close();
            native.Dispose();
            Application.Current.Exit();
        }
    }

    private void Shutdown()
    {
        SaveWindows();
        Exiting = true;
        // Windows shutdown must not wait on startup's UI continuation or veto sign-out.
        if (host is { } running)
            Task.Run(async () => await running.DisposeAsync()).GetAwaiter().GetResult();
        foreach (var window in windows.ToArray())
            window.CloseForShutdown();
        native.Dispose();
    }
}
