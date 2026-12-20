using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using AppKit;
using CoreGraphics;
using Foundation;
using WebKit;

namespace Foxwarm.Desktop;

/// <summary>
/// An instance window. It shows its own instance ([D-desktop-instances]): the local instance,
/// whose Main runs in this process and starts on demand, or a remote instance the app only
/// browses. Its brand-row menu switches only this window, and the app windows its pages open
/// belong to it. A native message with actions replaces the page while an instance starts, is
/// stopped or can't be reached. Closing the main window keeps it for Open Foxwarm; other
/// instance windows close.
/// </summary>
internal sealed class DesktopWindow
{
    private readonly DesktopApplication app;
    private readonly DesktopFrame frame;
    private readonly List<DesktopPopupWindow> popups = [];
    private readonly List<NSObject> observers = [];
    private readonly NSStackView placeholder = new()
    {
        Orientation = NSUserInterfaceLayoutOrientation.Vertical,
        Spacing = 16,
        Alignment = NSLayoutAttribute.CenterX,
    };
    private readonly NSTextField status = NSTextField.CreateWrappingLabel("Starting Foxwarm…");
    private readonly NSStackView actions = new()
    {
        Orientation = NSUserInterfaceLayoutOrientation.Horizontal,
        Spacing = 8,
    };
    private readonly List<NSButton> actionButtons = [];
    private readonly SemaphoreSlim switching = new(1, 1);
    // This window's resource rules in the app's store; numbers are reused after a window closes.
    private readonly int ruleNumber;
    private WKWebView? view;
    // Navigations that started after the current switch loaded its target. A navigation from
    // before, such as a slow load of the instance the window switched away from, neither shows
    // its page nor a failure.
    private readonly HashSet<ObjCRuntime.NativeHandle> navigations = [];
    private bool acceptingNavigations;
    private Navigation? navigation;
    private BrowserUi? browserUi;
    private WKContentRuleList? ruleList;
    // The instance the web view shows: its origin and base path.
    private Uri? scope;
    // Incremented by every switch, so that a slower earlier one doesn't navigate afterwards.
    private int generation;
    // The frame to reopen; not taken while the window is in full screen.
    private CGRect savedFrame;

    internal DesktopWindow(DesktopApplication app, Uri? instance, bool isMain, int ruleNumber)
    {
        this.app = app;
        this.ruleNumber = ruleNumber;
        Instance = instance;
        IsMain = isMain;
        Window = new NSWindow(
            new CGRect(0, 0, 1100, 760),
            NSWindowStyle.Titled
                | NSWindowStyle.Closable
                | NSWindowStyle.Resizable
                | NSWindowStyle.Miniaturizable,
            NSBackingStore.Buffered,
            false
        )
        {
            Title = "Foxwarm",
            MinSize = new CGSize(640, 440),
        };
        Window.ReleaseWhenClosed(false);
        frame = new DesktopFrame(Window, app.Notifications, DesktopWindowFrame.WebUi, (webView, anchor) => app.ShowInstanceMenu(this, webView, anchor));
        status.Alignment = NSTextAlignment.Center;
        status.PreferredMaxLayoutWidth = 520;
        placeholder.AddArrangedSubview(status);
        placeholder.AddArrangedSubview(actions);
        placeholder.TranslatesAutoresizingMaskIntoConstraints = false;
        var content = Window.ContentView!;
        content.AddSubview(placeholder);
        NSLayoutConstraint.ActivateConstraints([
            placeholder.CenterXAnchor.ConstraintEqualTo(content.CenterXAnchor),
            placeholder.CenterYAnchor.ConstraintEqualTo(content.CenterYAnchor),
            placeholder.WidthAnchor.ConstraintLessThanOrEqualTo(content.WidthAnchor, 1, -48),
        ]);
        actions.Hidden = true;
        Window.Center();
        savedFrame = Window.Frame;
        Observe(NSWindow.DidMoveNotification, FrameChanged);
        Observe(NSWindow.DidResizeNotification, FrameChanged);
        Observe(NSWindow.DidBecomeKeyNotification, () => app.WindowActivated(this));
        if (!isMain)
            Observe(NSWindow.WillCloseNotification, Closed);
    }

    internal NSWindow Window { get; }

    /// <summary>The first instance window; closing it keeps it for Open Foxwarm.</summary>
    internal bool IsMain { get; }

    /// <summary>The instance this window shows: null for the local instance, or a listed remote.</summary>
    internal Uri? Instance { get; private set; }

    /// <summary>
    /// Whether the window shows that the local instance is stopped or couldn't start; the next
    /// successful start of local Main opens it again.
    /// </summary>
    internal bool WaitingForLocal { get; private set; }

    internal bool IsClosed { get; private set; }

    /// <summary>Whether a sheet (add a remote, stop confirmation) is open on the window.</summary>
    internal bool SheetOpen { get; set; }

    /// <summary>The window's startup (web view, first switch); Quit waits for it.</summary>
    internal Task Startup { get; set; } = Task.CompletedTask;

    internal int RuleNumber => ruleNumber;

    /// <summary>Whether the window, or one of its app windows, is <paramref name="window"/>.</summary>
    internal bool Owns(NSWindow? window) =>
        window is not null && (window == Window || popups.Any(popup => popup.Window == window));

    /// <summary>The web view in <paramref name="window"/> when that is this window or one of its app windows.</summary>
    internal WKWebView? WebViewIn(NSWindow? window) =>
        window is null ? null
        : window == Window ? view
        : popups.FirstOrDefault(popup => popup.Window == window)?.View;

    /// <summary>File › Close Tab: the page closes its active workbench tab, if it shows one.</summary>
    internal void CloseTab()
    {
        if (view is { Hidden: false } && !Ending)
            view.EvaluateJavaScript("window.dispatchEvent(new Event('foxwarm-close-tab'));", (_, _) => { });
    }

    private bool Ending => app.Exiting || IsClosed;

    private void Observe(NSString name, Action action) =>
        observers.Add(NSNotificationCenter.DefaultCenter.AddObserver(name, _ => action(), Window));

    private void FrameChanged()
    {
        if (Window.StyleMask.HasFlag(NSWindowStyle.FullScreenWindow))
            return;
        savedFrame = Window.Frame;
        app.ScheduleSave();
    }

    /// <summary>The instance and frame to reopen at the next launch.</summary>
    internal DesktopWindowState State() =>
        new(Instance, new FrameRect(savedFrame.X, savedFrame.Y, savedFrame.Width, savedFrame.Height));

    /// <summary>Puts a saved window where it was, if its title area is still on a screen.</summary>
    internal void Place(DesktopWindowState state)
    {
        if (state.Frame is not { } saved)
            return;
        var rect = new CGRect(saved.X, saved.Y, saved.Width, saved.Height);
        var title = new CGRect(rect.X, rect.GetMaxY() - 38, rect.Width, 38);
        if (!NSScreen.Screens.Any(screen => screen.VisibleFrame.IntersectsWith(title)))
            return;
        Window.SetFrame(rect, true);
        savedFrame = Window.Frame;
    }

    /// <summary>A new window: the size of <paramref name="opener"/>, cascaded from it inside the visible screen area.</summary>
    internal void PlaceAfter(DesktopWindow opener)
    {
        var visible = (opener.Window.Screen ?? NSScreen.MainScreen)?.VisibleFrame ?? new CGRect(0, 0, 1440, 900);
        var size = opener.savedFrame.Size;
        var width = Math.Min(size.Width, visible.Width);
        var height = Math.Min(size.Height, visible.Height);
        // DesktopNavigation works downwards from the top of the visible area.
        var top = visible.GetMaxY();
        var (x, y) = DesktopNavigation.WindowPosition(
            opener.Window.Frame.X,
            top - opener.Window.Frame.GetMaxY(),
            width,
            height,
            visible.X,
            0,
            visible.Width,
            visible.Height
        );
        Window.SetFrame(new CGRect(x, top - y - height, width, height), true);
        savedFrame = Window.Frame;
    }

    internal void Show()
    {
        if (Ending)
            return;
        Window.Deminiaturize(null);
        Window.MakeKeyAndOrderFront(null);
        NSApplication.SharedApplication.Activate();
    }

    /// <summary>Creates the web view and shows the window's instance.</summary>
    internal async Task StartAsync()
    {
        try
        {
            var configuration = new WKWebViewConfiguration
            {
                WebsiteDataStore = WKWebsiteDataStore.DefaultDataStore,
            };
            // The first switch sets the real scope, with its rules, before the first navigation.
            scope = new Uri("http://127.0.0.1/");
            frame.Configure(configuration, scope);
            navigation = new Navigation(this, frame, null);
            browserUi = new BrowserUi(this);
            view = new WKWebView(Window.ContentView!.Bounds, configuration)
            {
                AutoresizingMask = NSViewResizingMask.WidthSizable | NSViewResizingMask.HeightSizable,
                NavigationDelegate = navigation,
                UIDelegate = browserUi,
                Hidden = true,
            };
            Window.ContentView.AddSubview(view, NSWindowOrderingMode.Below, placeholder);
            frame.Attach(view);
            await SwitchAsync(Instance, retry: false);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            if (!Ending)
                ShowMessage("Foxwarm could not start.\n\n" + error.Message);
        }
    }

    /// <summary>
    /// Shows an instance in this window: starts local Main on demand, closes this window's app
    /// windows and moves its scope and resource rules before navigating.
    /// </summary>
    internal async Task SwitchAsync(Uri? remote, bool retry = true)
    {
        if (Ending || view is null)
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
                app.SaveWindows();
            }
            CloseAppWindows();
            Uri target;
            if (remote is null)
            {
                // The previous page goes away while local Main starts, so it opens no app window meanwhile.
                if (!app.LocalReady)
                    ShowMessage("Starting Foxwarm…");
                var endpoint = await app.EnsureLocalAsync(retry);
                if (current != generation || Ending)
                    return;
                if (endpoint is null)
                {
                    ShowMessage(
                        "Foxwarm could not start.\n\n" + app.LocalError,
                        ("Try Again", () => _ = SwitchAsync(null)),
                        ("Switch Instance", null)
                    );
                    WaitingForLocal = true;
                    return;
                }
                target = endpoint;
            }
            else
                target = remote;
            if (scope != target || view.Hidden)
                ShowMessage(app.IsLocal(target) ? "Opening Foxwarm…" : "Opening " + DesktopInstances.Label(target) + "…");
            if (scope != target || ruleList is null)
            {
                var rules = await CompileRulesAsync(target);
                if (current != generation || Ending)
                    return;
                var controller = view.Configuration.UserContentController;
                controller.RemoveAllContentRuleLists();
                controller.AddContentRuleList(rules);
                ruleList = rules;
            }
            // An app window the previous page opened while this switch waited belongs to it too.
            CloseAppWindows();
            scope = target;
            frame.SetScope(target);
            acceptingNavigations = true;
            view.LoadRequest(new NSUrlRequest(new NSUrl(target.AbsoluteUri)));
        }
        catch (Exception error) when (error is HttpRequestException or IOException or InvalidOperationException or NSErrorException)
        {
            if (current == generation && !Ending)
                ShowMessage(
                    "Foxwarm could not open.\n\n" + error.Message,
                    ("Try Again", () => _ = SwitchAsync(Instance)),
                    ("Switch Instance", null)
                );
        }
        finally
        {
            switching.Release();
        }
    }

    /// <summary>
    /// Blocks HTTP(S) loads outside the scope, in this window and its app windows. New windows are
    /// exempt: WebKit checks window.open's address against the rules as a popup load before the UI
    /// delegate sees it, and a blocked one returns null silently; CreateWebView decides them.
    /// </summary>
    private async Task<WKContentRuleList> CompileRulesAsync(Uri target)
    {
        var prefix = target.GetLeftPart(UriPartial.Authority) + target.AbsolutePath;
        var rules = new JsonArray(
            new JsonObject
            {
                ["trigger"] = new JsonObject { ["url-filter"] = "^https?://" },
                ["action"] = new JsonObject { ["type"] = "block" },
            },
            new JsonObject
            {
                ["trigger"] = new JsonObject
                {
                    ["url-filter"] = "^https?://",
                    ["resource-type"] = new JsonArray("popup"),
                },
                ["action"] = new JsonObject { ["type"] = "ignore-previous-rules" },
            },
            Allow("^" + Regex.Escape(prefix))
        );
        // A base path without its trailing slash is the instance's root too. Content-rule
        // filters have no alternation, so each form is its own rule.
        if (target.AbsolutePath != "/")
        {
            var bare = Regex.Escape(prefix.TrimEnd('/'));
            rules.Add((JsonNode)Allow("^" + bare + "$"));
            rules.Add((JsonNode)Allow("^" + bare + "\\?"));
        }
        // Each instance window has its own list, so a switch in one doesn't replace another's.
        var identifier = ruleNumber == 0 ? "FoxwarmInstanceResources" : "FoxwarmInstanceResources-" + ruleNumber;
        return await app.RulesStore.CompileContentRuleListAsync(identifier, rules.ToJsonText());

        static JsonObject Allow(string filter) =>
            new()
            {
                ["trigger"] = new JsonObject { ["url-filter"] = filter },
                ["action"] = new JsonObject { ["type"] = "ignore-previous-rules" },
            };
    }

    /// <summary>Local Main is stopping: closes this window's app windows and shows that; returns the switch generation.</summary>
    internal int BeginLocalStop()
    {
        var current = ++generation;
        ForgetNavigations();
        CloseAppWindows();
        ShowMessage("Stopping the local instance…");
        view?.LoadRequest(new NSUrlRequest(new NSUrl("about:blank")));
        return current;
    }

    // A switch or stop begins: the page's navigations so far no longer show anything.
    private void ForgetNavigations()
    {
        acceptingNavigations = false;
        navigations.Clear();
    }

    private void NavigationStarted(WKNavigation? navigation)
    {
        if (acceptingNavigations && navigation is not null)
            navigations.Add(navigation.Handle);
    }

    // Whether a navigation that finished or failed is one of the current switch's. WebKit may
    // report one without a navigation object; it counts while the switch's navigations do.
    private bool OwnNavigationEnded(WKNavigation? navigation) =>
        navigation is null ? acceptingNavigations : navigations.Remove(navigation.Handle);

    /// <summary>Local Main stopped; unless the window switched meanwhile, it offers to start it again.</summary>
    internal void LocalStopped(int stopping)
    {
        if (stopping != generation || Ending)
            return;
        ShowMessage(
            "The local instance is stopped.",
            ("Start", () => _ = SwitchAsync(null)),
            ("Switch Instance", null)
        );
        WaitingForLocal = true;
    }

    /// <summary>Replaces the page with a message and optional actions; an action without a callback opens the instance menu.</summary>
    internal void ShowMessage(string text, params (string Label, Action? Action)[] buttons)
    {
        WaitingForLocal = false;
        if (view is not null)
            view.Hidden = true;
        frame.ResetRegions();
        status.StringValue = text;
        foreach (var button in actionButtons)
        {
            actions.RemoveView(button);
            button.Dispose();
        }
        actionButtons.Clear();
        foreach (var (label, action) in buttons)
        {
            NSButton? created = null;
            created = NSButton.CreateButton(label, () =>
            {
                if (action is not null)
                    action();
                else
                    app.ShowInstanceMenu(this, created!);
            });
            actionButtons.Add(created);
            actions.AddArrangedSubview(created);
        }
        actions.Hidden = buttons.Length == 0;
        placeholder.Hidden = false;
    }

    private void ShowPage()
    {
        placeholder.Hidden = true;
        if (view is not null)
            view.Hidden = false;
    }

    /// <summary>Whether the page last reported a dark color scheme; native menus and dialogs follow it.</summary>
    internal bool Dark => frame.Dark;

    internal void CloseAppWindows()
    {
        foreach (var popup in popups.ToArray())
            popup.Window.Close();
    }

    /// <summary>Quit: closes this window's app windows and stops loading.</summary>
    internal void BeginExit() => CloseAppWindows();

    internal void StopLoading() => view?.StopLoading();

    private void Closed()
    {
        IsClosed = true;
        foreach (var observer in observers)
            NSNotificationCenter.DefaultCenter.RemoveObserver(observer);
        observers.Clear();
        // Its app windows belong to it.
        CloseAppWindows();
        view?.StopLoading();
        frame.Dispose();
        app.WindowClosed(this);
    }

    /// <summary>
    /// Opens a new-window request in the scope as an app window. Its web view must be built
    /// from WebKit's configuration, which keeps the opener relationship.
    /// </summary>
    private WKWebView OpenWindow(
        WKWebView opener,
        WKWebViewConfiguration configuration,
        string? url,
        DesktopTarget target,
        WKWindowFeatures features
    )
    {
        var popup = new DesktopPopupWindow(
            opener.Window,
            app.Notifications,
            configuration,
            ruleList!,
            scope!,
            DesktopNavigation.FrameFor(scope!, url),
            target == DesktopTarget.Blank,
            features,
            closed => popups.Remove(closed),
            (webView, anchor) => app.ShowInstanceMenu(this, webView, anchor),
            () => app.WindowActivated(this)
        );
        var policy = new Navigation(this, popup.Frame, popup);
        popup.Navigation = policy;
        popup.View.NavigationDelegate = policy;
        popup.View.UIDelegate = browserUi!;
        popups.Add(popup);
        popup.Show();
        return popup.View;
    }

    private static void OpenExternal(NSUrl? url)
    {
        if (url?.Scheme is "http" or "https")
            NSWorkspace.SharedWorkspace.OpenUrl(url);
    }

    private sealed class Navigation(
        DesktopWindow owner,
        DesktopFrame? frame,
        DesktopPopupWindow? popup
    ) : WKNavigationDelegate
    {
        public override void DidCommitNavigation(WKWebView webView, WKNavigation navigation) =>
            frame?.CloseNotifications();

        public override void DidStartProvisionalNavigation(WKWebView webView, WKNavigation navigation)
        {
            frame?.ResetRegions();
            if (popup is null)
                owner.NavigationStarted(navigation);
        }

        public override void DidFinishNavigation(WKWebView webView, WKNavigation navigation)
        {
            if (
                popup is null
                && owner.OwnNavigationEnded(navigation)
                && !owner.Ending
                && !DesktopNavigation.IsBlank(webView.Url?.AbsoluteString)
            )
                owner.ShowPage();
        }

        public override void DidFailProvisionalNavigation(WKWebView webView, WKNavigation navigation, NSError error) =>
            Failed(navigation, error);

        public override void DidFailNavigation(WKWebView webView, WKNavigation navigation, NSError error) =>
            Failed(navigation, error);

        // The instance window's document could not load: the instance isn't reachable.
        private void Failed(WKNavigation navigation, NSError error)
        {
            if (popup is not null || !owner.OwnNavigationEnded(navigation) || owner.Ending || owner.scope is not { } scope)
                return;
            // A navigation replaced by another one, or refused by the navigation policy.
            if (
                (error.Domain == NSError.NSUrlErrorDomain.ToString() && error.Code == (long)NSUrlError.Cancelled)
                || (error.Domain == "WebKitErrorDomain" && error.Code == 102)
            )
                return;
            owner.ShowMessage(
                owner.app.IsLocal(scope) ? "Foxwarm could not open." : DesktopInstances.Label(scope) + " could not be reached.",
                ("Try Again", () => _ = owner.SwitchAsync(owner.Instance)),
                ("Switch Instance", null)
            );
        }

        public override void DecidePolicy(
            WKWebView webView,
            WKNavigationAction action,
            Action<WKNavigationActionPolicy> decisionHandler
        )
        {
            var url = action.Request.Url?.AbsoluteString;
            // A link with the download attribute, including blob: and data: links that pages
            // build; any other download request falls through to the navigation policy.
            if (
                action.ShouldPerformDownload
                && !owner.app.Exiting
                && DesktopDownloadPolicy.Allows(owner.scope!, url, webView.Url?.AbsoluteString)
            )
            {
                decisionHandler(WKNavigationActionPolicy.Download);
                return;
            }
            var target = DesktopNavigation.Classify(owner.scope!, url);
            var mainFrame = action.TargetFrame?.MainFrame != false;
            if (target is DesktopTarget.App or DesktopTarget.Blank)
            {
                if (mainFrame && target == DesktopTarget.App)
                    popup?.ShowsPage();
                decisionHandler(WKNavigationActionPolicy.Allow);
                return;
            }
            decisionHandler(WKNavigationActionPolicy.Cancel);
            if (!mainFrame)
                return;
            if (target == DesktopTarget.Browser)
                OpenExternal(action.Request.Url);
            popup?.LeftApp();
        }

        // A response marked as an attachment, or one WebKit can't show, is a download.
        public override void DecidePolicy(
            WKWebView webView,
            WKNavigationResponse navigationResponse,
            Action<WKNavigationResponsePolicy> decisionHandler
        )
        {
            var response = navigationResponse.Response;
            if (
                navigationResponse.CanShowMimeType
                && !DesktopDownloadPolicy.IsAttachment(Header(response, "Content-Disposition"))
            )
            {
                decisionHandler(WKNavigationResponsePolicy.Allow);
                return;
            }
            decisionHandler(
                !owner.app.Exiting
                && DesktopDownloadPolicy.Allows(owner.scope!, response.Url?.AbsoluteString, webView.Url?.AbsoluteString)
                    ? WKNavigationResponsePolicy.Download
                    : WKNavigationResponsePolicy.Cancel
            );
        }

        public override void NavigationActionDidBecomeDownload(
            WKWebView webView,
            WKNavigationAction navigationAction,
            WKDownload download
        ) => owner.app.Downloads.Start(download);

        public override void NavigationResponseDidBecomeDownload(
            WKWebView webView,
            WKNavigationResponse navigationResponse,
            WKDownload download
        ) => owner.app.Downloads.Start(download);

        private static string? Header(NSUrlResponse response, string name)
        {
            if (response is not NSHttpUrlResponse http)
                return null;
            foreach (var (key, value) in http.AllHeaderFields)
                if (string.Equals(key.ToString(), name, StringComparison.OrdinalIgnoreCase))
                    return value.ToString();
            return null;
        }
    }

    private sealed class BrowserUi(DesktopWindow owner) : WKUIDelegate
    {
        public override async void RunJavaScriptAlertPanel(
            WKWebView webView,
            string message,
            WKFrameInfo frame,
            Action completionHandler
        )
        {
            using var alert = new NSAlert { MessageText = "Foxwarm", InformativeText = message };
            alert.AddButton("OK");
            await alert.BeginSheetAsync(webView.Window!);
            completionHandler();
        }

        public override async void RunJavaScriptConfirmPanel(
            WKWebView webView,
            string message,
            WKFrameInfo frame,
            Action<bool> completionHandler
        )
        {
            using var alert = new NSAlert { MessageText = "Foxwarm", InformativeText = message };
            alert.AddButton("OK");
            alert.AddButton("Cancel");
            var result = await alert.BeginSheetAsync(webView.Window!);
            completionHandler((long)result == 1000);
        }

        public override void RunOpenPanel(
            WKWebView webView,
            WKOpenPanelParameters parameters,
            WKFrameInfo frame,
            Action<NSUrl[]> completionHandler
        )
        {
            var panel = NSOpenPanel.OpenPanel;
            panel.CanChooseFiles = true;
            panel.CanChooseDirectories = parameters.AllowsDirectories;
            panel.AllowsMultipleSelection = parameters.AllowsMultipleSelection;
            panel.BeginSheet(
                webView.Window!,
                result =>
                {
                    try
                    {
                        completionHandler(
                            (long)result == (long)NSModalResponse.OK ? panel.Urls : []
                        );
                    }
                    finally
                    {
                        panel.Dispose();
                    }
                }
            );
        }

        public override WKWebView? CreateWebView(
            WKWebView webView,
            WKWebViewConfiguration configuration,
            WKNavigationAction action,
            WKWindowFeatures windowFeatures
        )
        {
            var url = action.Request.Url?.AbsoluteString;
            var target = DesktopNavigation.Classify(owner.scope!, url);
            if (owner.Ending || target is DesktopTarget.Browser or DesktopTarget.Ignore)
            {
                // Returning no web view makes window.open return null.
                if (!owner.Ending && target == DesktopTarget.Browser)
                    OpenExternal(action.Request.Url);
                return null;
            }
            return owner.OpenWindow(webView, configuration, url, target, windowFeatures);
        }

        // window.close() from the page, including the opener closing its popup.
        public override void DidClose(WKWebView webView) =>
            owner.popups.FirstOrDefault(popup => popup.View == webView)?.CloseLater();

        public override void RequestMediaCapturePermission(
            WKWebView webView,
            WKSecurityOrigin origin,
            WKFrameInfo frame,
            WKMediaCaptureType type,
            Action<WKPermissionDecision> decisionHandler
        )
        {
            var allowed = type == WKMediaCaptureType.Microphone
                && !owner.Ending
                && owner.scope is { } scope
                && DesktopNavigation.IsApp(scope, webView.Url?.AbsoluteString)
                && DesktopFrame.InScope(scope, frame)
                && DesktopFrame.IsOwnOrigin(scope, origin);
            decisionHandler(allowed ? WKPermissionDecision.Grant : WKPermissionDecision.Deny);
        }
    }
}
