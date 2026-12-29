using Microsoft.Web.WebView2.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Windowing;
using Windows.Graphics;

namespace Foxwarm.Desktop;

/// <summary>
/// An instance window. It shows its own instance ([D-desktop-instances]): the local instance,
/// whose Main runs in this process and starts on demand, or a remote instance the app only
/// browses. Its brand-row menu switches only this window, and the app windows its pages open
/// belong to it. A native message with actions replaces the page while an instance starts, is
/// stopped or can't be reached. The main window hides to the notification area when closed;
/// other instance windows close.
/// </summary>
internal sealed partial class DesktopWindow : Window
{
    private readonly Grid content = new();
    private readonly StackPanel placeholder = new()
    {
        HorizontalAlignment = HorizontalAlignment.Center,
        VerticalAlignment = VerticalAlignment.Center,
        Spacing = 16,
        MaxWidth = 560,
        Margin = new Thickness(32),
    };
    private readonly TextBlock status = new()
    {
        Text = "Starting Foxwarm…",
        HorizontalAlignment = HorizontalAlignment.Center,
        TextAlignment = TextAlignment.Center,
        TextWrapping = TextWrapping.Wrap,
    };
    private readonly StackPanel actions = new()
    {
        Orientation = Orientation.Horizontal,
        HorizontalAlignment = HorizontalAlignment.Center,
        Spacing = 8,
    };
    private readonly WebView2 view = new() { Visibility = Visibility.Collapsed };
    private readonly DesktopShell shell;
    private readonly DesktopFrame frame;
    private readonly SemaphoreSlim switching = new(1, 1);
    private CoreWebView2? core;
    private DesktopWebViews? webViews;
    // Incremented by every switch, so that a slower earlier one doesn't navigate afterwards.
    private int generation;
    // The instance the web view shows (its scope).
    private Uri? shownScope;
    // Navigations that started after the current switch navigated (WebView2 navigation IDs). A
    // navigation from before, such as a slow load of the instance the window switched away from,
    // neither shows its page nor a failure.
    private readonly HashSet<ulong> navigations = [];
    private bool acceptingNavigations;
    // A saved maximized window is maximized when it is first shown.
    private bool maximizeOnShow;
    private bool viewClosed;

    internal DesktopWindow(DesktopShell shell, Uri? instance, bool isMain)
    {
        this.shell = shell;
        Instance = instance;
        IsMain = isMain;
        Title = "Foxwarm";
        placeholder.Children.Add(status);
        placeholder.Children.Add(actions);
        content.Children.Add(view);
        content.Children.Add(placeholder);
        Content = content;
        frame = new DesktopFrame(
            this,
            view,
            IsAppUri,
            DesktopWindowFrame.WebUi,
            anchor => OpenInstanceMenu(this, anchor),
            // Ctrl+Shift+W in the page; never inside the web view's own event.
            () => DispatcherQueue.TryEnqueue(CloseAsButton)
        );
        Activated += (_, e) => shell.WindowActivated(this, e.WindowActivationState != WindowActivationState.Deactivated);
        AppWindow.Changed += (_, e) =>
        {
            if (e.DidPositionChange || e.DidSizeChange || e.DidPresenterChange)
                shell.ScheduleSave();
        };
        if (isMain)
        {
            // The main window hides to the notification area; only Exit closes it.
            AppWindow.Closing += (_, e) =>
            {
                e.Cancel = true;
                if (!shell.Exiting)
                    HideMain();
            };
            return;
        }
        // Its first switch, right after the web view is created, says what it opens.
        status.Text = "";
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Foxwarm.ico"));
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            var scale = DesktopNative.Scale(this);
            presenter.PreferredMinimumWidth = (int)Math.Round(DesktopNative.MinimumWidth * scale);
            presenter.PreferredMinimumHeight = (int)Math.Round(DesktopNative.MinimumHeight * scale);
        }
        DesktopNative.PlaceDefault(this);
        Closed += (_, _) =>
        {
            IsClosed = true;
            // Its app windows belong to it.
            webViews?.CloseAll();
            CloseView();
            shell.WindowClosed(this);
        };
    }

    /// <summary>The first instance window; it hides instead of closing.</summary>
    internal bool IsMain { get; }

    /// <summary>The instance this window shows: null for the local instance, or a listed remote.</summary>
    internal Uri? Instance { get; private set; }

    /// <summary>
    /// Whether the window shows that the local instance is stopped or couldn't start; the next
    /// successful start of local Main opens it again.
    /// </summary>
    internal bool WaitingForLocal { get; private set; }

    internal bool IsClosed { get; private set; }

    /// <summary>Whether the window's web view failed to start; the window shows why and nothing else.</summary>
    internal bool ViewFailed { get; private set; }

    /// <summary>The window's startup (web view, first switch); Exit waits for it.</summary>
    internal Task Startup { get; set; } = Task.CompletedTask;

    private bool Ending => shell.Exiting || IsClosed;

    /// <summary>The instance and frame to reopen at the next launch.</summary>
    internal DesktopWindowState State()
    {
        var (bounds, maximized) = DesktopNative.Placement(this);
        return new DesktopWindowState(Instance, bounds, maximized);
    }

    /// <summary>Puts a saved window where it was, if that is still on a display.</summary>
    internal void Place(DesktopWindowState state)
    {
        if (state.Frame is not { } saved || !DesktopNative.OnDisplay(saved))
            return;
        AppWindow.MoveAndResize(new RectInt32(
            (int)Math.Round(saved.X),
            (int)Math.Round(saved.Y),
            (int)Math.Round(saved.Width),
            (int)Math.Round(saved.Height)
        ));
        maximizeOnShow = state.Maximized;
    }

    /// <summary>
    /// A new window, cascaded from <paramref name="opener"/>'s restored rectangle inside the work
    /// area: the opener's size, smaller where the cascade would leave the work area (down to the
    /// minimum size), so that the opener's edge still shows.
    /// </summary>
    internal void PlaceAfter(DesktopWindow opener)
    {
        var work = DisplayArea.GetFromWindowId(opener.AppWindow.Id, DisplayAreaFallback.Nearest).WorkArea;
        var (bounds, _) = DesktopNative.Placement(opener);
        var scale = DesktopNative.Scale(opener);
        var cascade = Math.Round(DesktopNavigation.Cascade * scale);
        var left = bounds?.X ?? opener.AppWindow.Position.X;
        var top = bounds?.Y ?? opener.AppWindow.Position.Y;
        var width = Math.Min(
            Math.Min(bounds?.Width ?? opener.AppWindow.Size.Width, work.Width),
            Math.Max(Math.Round(DesktopNative.MinimumWidth * scale), work.X + work.Width - left - cascade)
        );
        var height = Math.Min(
            Math.Min(bounds?.Height ?? opener.AppWindow.Size.Height, work.Height),
            Math.Max(Math.Round(DesktopNative.MinimumHeight * scale), work.Y + work.Height - top - cascade)
        );
        var (x, y) = DesktopNavigation.WindowPosition(
            left,
            top,
            width,
            height,
            work.X,
            work.Y,
            work.Width,
            work.Height,
            cascade
        );
        AppWindow.MoveAndResize(new RectInt32((int)x, (int)y, (int)width, (int)height));
    }

    internal void Show()
    {
        if (Ending)
            return;
        AppWindow.Show();
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            if (maximizeOnShow)
                presenter.Maximize();
            else if (presenter.State == OverlappedPresenterState.Minimized)
                presenter.Restore();
            maximizeOnShow = false;
        }
        Activate();
        DesktopNative.Foreground(this);
    }

    /// <summary>Creates the web view and shows the window's instance; false if that failed.</summary>
    internal async Task<bool> StartAsync()
    {
        try
        {
            var environment = await shell.EnvironmentAsync();
            // The frame needs the window's XAML root, which a window just shown doesn't have yet.
            if (content.XamlRoot is null)
            {
                var loaded = new TaskCompletionSource();
                content.Loaded += (_, _) => loaded.TrySetResult();
                await loaded.Task;
            }
            if (Ending)
                return true;
            await view.EnsureCoreWebView2Async(environment);
            if (Ending)
                return true;
            core = view.CoreWebView2;
            shell.UseProfile(environment, core);
            // The scope is set for real by the first switch, before the first navigation.
            webViews = new DesktopWebViews(environment, new Uri("http://127.0.0.1/"), shell.Downloads)
            {
                InstanceMenu = (window, anchor) => OpenInstanceMenu(window, anchor),
                Activated = () => shell.AppWindowActivated(this),
            };
            webViews.Configure(core, this);
            // The frame's one-way messages are the only page-to-host channel.
            await frame.InstallAsync(core, webViews.Scope);
            if (Ending)
                return true;
            core.NavigationStarting += (_, e) =>
            {
                if (acceptingNavigations)
                    navigations.Add(e.NavigationId);
            };
            core.NavigationCompleted += (_, e) => NavigationCompleted(e);
            await SwitchAsync(Instance, retry: false);
            return true;
        }
        catch (Exception error)
        {
            ViewFailed = true;
            if (!Ending)
                ShowMessage(
                    error.HResult == unchecked((int)0x80070002)
                        ? "Microsoft Edge WebView2 Runtime is required. Install the Evergreen x64 Runtime, then restart Foxwarm."
                        : "Foxwarm could not start.\n\n" + error.Message + "\n\nExit from the tray before trying again."
                );
            return false;
        }
    }

    private void NavigationCompleted(CoreWebView2NavigationCompletedEventArgs e)
    {
        if (!navigations.Remove(e.NavigationId) || Ending || shownScope is null || core is null)
            return;
        if (e.IsSuccess)
        {
            if (DesktopNavigation.IsBlank(core.Source))
                return;
            placeholder.Visibility = Visibility.Collapsed;
            view.Visibility = Visibility.Visible;
            return;
        }
        // A navigation replaced by another one, or refused by the navigation policy.
        if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled)
            return;
        var scope = shownScope;
        ShowMessage(
            shell.IsLocal(scope) ? "Foxwarm could not open." : DesktopInstances.Label(scope) + " could not be reached.",
            ("Try again", () => _ = SwitchAsync(Instance)),
            ("Switch instance", null)
        );
    }

    /// <summary>
    /// Shows an instance in this window: starts local Main on demand, closes this window's app
    /// windows and moves its scope before navigating.
    /// </summary>
    internal async Task SwitchAsync(Uri? remote, bool retry = true)
    {
        if (Ending || core is null || webViews is null)
            return;
        var current = ++generation;
        ForgetNavigations();
        await switching.WaitAsync();
        try
        {
            if (current != generation || Ending)
                return;
            WaitingForLocal = false;
            if (Instance != remote)
            {
                Instance = remote;
                shell.SaveWindows();
            }
            webViews.CloseWindows();
            Uri target;
            if (remote is null)
            {
                // The previous page goes away while local Main starts, so it opens no app window meanwhile.
                if (!shell.LocalReady)
                    ShowMessage("Starting Foxwarm…");
                var endpoint = await shell.EnsureLocalAsync(core, retry);
                if (current != generation || Ending)
                    return;
                if (endpoint is null)
                {
                    ShowMessage(
                        "Foxwarm could not start.\n\n" + shell.LocalError,
                        ("Try again", () => _ = SwitchAsync(null)),
                        ("Switch instance", null)
                    );
                    WaitingForLocal = true;
                    return;
                }
                target = endpoint;
            }
            else
                target = remote;
            if (shownScope != target || view.Visibility != Visibility.Visible)
                ShowMessage(shell.IsLocal(target) ? "Opening Foxwarm…" : "Opening " + DesktopInstances.Label(target) + "…");
            // An app window the previous page opened while this switch waited belongs to it too.
            webViews.CloseWindows();
            shownScope = target;
            await webViews.SetScopeAsync(target);
            await frame.SetScopeAsync(target);
            if (current != generation || Ending)
                return;
            acceptingNavigations = true;
            core.Navigate(target.AbsoluteUri);
        }
        catch (Exception error) when (error is HttpRequestException or IOException or InvalidOperationException)
        {
            if (current == generation && !Ending)
                ShowMessage(
                    "Foxwarm could not open.\n\n" + error.Message,
                    ("Try again", () => _ = SwitchAsync(Instance)),
                    ("Switch instance", null)
                );
        }
        finally
        {
            switching.Release();
        }
    }

    /// <summary>Local Main is stopping: closes this window's app windows and shows that; returns the switch generation.</summary>
    internal int BeginLocalStop()
    {
        var current = ++generation;
        ForgetNavigations();
        webViews?.CloseWindows();
        ShowMessage("Stopping the local instance…");
        core?.Navigate("about:blank");
        return current;
    }

    // A switch or stop begins: the page's navigations so far no longer show anything.
    private void ForgetNavigations()
    {
        acceptingNavigations = false;
        navigations.Clear();
    }

    /// <summary>Local Main stopped; unless the window switched meanwhile, it offers to start it again.</summary>
    internal void LocalStopped(int stopping)
    {
        if (stopping != generation || Ending)
            return;
        ShowMessage(
            "The local instance is stopped.",
            ("Start", () => _ = SwitchAsync(null)),
            ("Switch instance", null)
        );
        WaitingForLocal = true;
    }

    private bool IsAppUri(string text) => webViews is not null && webViews.IsAppUri(text);

    // As the title bar's close button: the main window hides to the notification area, others close.
    private void CloseAsButton()
    {
        if (Ending)
            return;
        if (IsMain)
            HideMain();
        else
            Close();
    }

    // Closing the main window with a sharing confirmation open cancels it, like Cancel, so the
    // pending confirmation ends before the hide and a later tray change can ask again.
    private void HideMain()
    {
        pendingConfirmation?.Hide();
        AppWindow.Hide();
    }

    /// <summary>
    /// Replaces the page with a message and optional actions; an action without a callback
    /// opens the instance menu below its button.
    /// </summary>
    private void ShowMessage(string text, params (string Label, Action? Action)[] buttons)
    {
        WaitingForLocal = false;
        view.Visibility = Visibility.Collapsed;
        placeholder.Visibility = Visibility.Visible;
        status.Text = text;
        actions.Children.Clear();
        foreach (var (label, action) in buttons)
        {
            var button = new Button { Content = label };
            button.Click += (_, _) =>
            {
                if (action is not null)
                    action();
                else
                    OpenInstanceMenu(this, null, button);
            };
            actions.Children.Add(button);
        }
        actions.Visibility = buttons.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        frame.Reset();
    }

    /// <summary>Exit: closes this window's app windows, refuses new ones and says so.</summary>
    internal void BeginExit()
    {
        openMenu?.Hide();
        webViews?.CloseAll();
        ShowMessage("Closing Foxwarm…");
    }

    internal void CloseView()
    {
        if (viewClosed)
            return;
        viewClosed = true;
        view.Close();
    }

    /// <summary>Windows shutdown: no messages, nothing awaited.</summary>
    internal void CloseForShutdown()
    {
        webViews?.CloseAll();
        CloseView();
    }
}
