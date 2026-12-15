using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using Microsoft.UI;
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;
using Windows.Graphics;
using Windows.UI;

namespace Foxwarm.Desktop;

/// <summary>
/// Custom window frame: the WebUI extends into the title bar. The page learns the caption
/// buttons' insets through <c>window.foxwarmFrame</c> and reports its drag surfaces through
/// the one-way <c>frame-regions</c> message, which become the window's caption regions. The
/// brand row's one-way <c>instance-menu</c> message opens the host's instance menu.
/// WinUI's WebView2 control ignores CSS app-region, and the default caption band would
/// swallow clicks on the page's controls, so explicit caption rectangles are always set.
/// </summary>
internal sealed class DesktopFrame
{
    private readonly Window window;
    private readonly WebView2 view;
    private readonly Func<string, bool> isAppUri;
    private readonly bool codeWindow;
    private readonly Action<FrameRect>? instanceMenu;
    private readonly Action? closeWindow;
    private CoreWebView2? core;
    private Uri? scope;
    private string? scriptId;
    private string state = "";
    private DesktopFrameRegions? regions;
    private bool active = true;

    internal DesktopFrame(
        Window window,
        WebView2 view,
        Func<string, bool> isAppUri,
        DesktopWindowFrame frameKind = DesktopWindowFrame.WebUi,
        Action<FrameRect>? instanceMenu = null,
        Action? closeWindow = null
    )
    {
        this.window = window;
        this.view = view;
        this.isAppUri = isAppUri;
        this.instanceMenu = instanceMenu;
        this.closeWindow = closeWindow;
        codeWindow = frameKind == DesktopWindowFrame.Code;
        var bar = window.AppWindow.TitleBar;
        bar.ExtendsContentIntoTitleBar = true;
        bar.PreferredHeightOption = codeWindow ? TitleBarHeightOption.Standard : TitleBarHeightOption.Tall;
        bar.ButtonBackgroundColor = Colors.Transparent;
        bar.ButtonInactiveBackgroundColor = Colors.Transparent;
        ApplyButtonColors(dark: false);
        window.AppWindow.Changed += (_, e) =>
        {
            if (e.DidSizeChange || e.DidPresenterChange)
                Update();
        };
        window.Activated += (_, e) =>
        {
            active = e.WindowActivationState != WindowActivationState.Deactivated;
            // High contrast can change while the window is in the background.
            ApplyButtonColors(regions?.Dark ?? false);
            Update();
        };
    }

    /// <summary>Whether the page last reported a dark color scheme; native menus and dialogs follow it.</summary>
    internal bool Dark => regions?.Dark ?? lastDark;

    private bool lastDark;

    /// <summary>Installs the document-start state and the message handler before the first navigation.</summary>
    internal async Task InstallAsync(CoreWebView2 core, Uri scope)
    {
        this.core = core;
        core.Settings.IsWebMessageEnabled = true;
        core.WebMessageReceived += (_, e) =>
        {
            if (!isAppUri(e.Source))
                return;
            string? json;
            try
            {
                json = e.WebMessageAsJson;
            }
            catch (ArgumentException)
            {
                return;
            }
            var message = DesktopFrameRegions.Parse(json);
            if (message is null)
            {
                // Only while the window is active, so a page in the background can't pop it up or close it.
                if (active && instanceMenu is not null && DesktopInstanceMenuRequest.Parse(json) is { } request)
                    instanceMenu(request.Anchor);
                else if (active && closeWindow is not null && DesktopCloseWindowRequest.Matches(json))
                    closeWindow();
                return;
            }
            regions = message;
            lastDark = message.Dark;
            ApplyButtonColors(message.Dark);
            ApplyRegions();
        };
        // The blank page behind a native message (stopped, unreachable) is titled with its URL.
        core.DocumentTitleChanged += (_, _) =>
            window.Title =
                string.IsNullOrWhiteSpace(core.DocumentTitle) || DesktopNavigation.IsBlank(core.Source)
                    ? "Foxwarm"
                    : core.DocumentTitle;
        core.NavigationStarting += (_, _) =>
        {
            // A new document has no drag surfaces until it reports them.
            regions = null;
            ApplyRegions();
        };
        // WebView2 doesn't run document-created scripts in the first document of a window
        // that hosts an opener's new contents (NewWindowRequested). The page listens for
        // foxwarm-frame, so that document gets the state once its DOM is loaded.
        core.DOMContentLoaded += async (_, _) =>
        {
            try
            {
                await core.ExecuteScriptAsync(
                    "if (!window.foxwarmFrame) { "
                        + DocumentScript(state)
                        + " window.dispatchEvent(new Event('foxwarm-frame')); }"
                );
            }
            catch (Exception error) when (error is ObjectDisposedException or InvalidOperationException or COMException)
            {
                // The web view is closing.
            }
        };
        this.scope = scope;
        view.XamlRoot.Changed += (_, _) => Update();
        state = StateJson();
        if (codeWindow)
            ApplyRegions();
        scriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(DocumentScript(state));
    }

    /// <summary>
    /// Restores the system's default caption band, e.g. while a startup or error message
    /// replaces the page.
    /// </summary>
    internal void Reset()
    {
        regions = null;
        Source().ClearRegionRects(NonClientRegionKind.Caption);
    }

    private double Scale => view.XamlRoot?.RasterizationScale ?? 1;

    private string StateJson()
    {
        var bar = window.AppWindow.TitleBar;
        var scale = Scale;
        // JsonNode items: the generic Add<string> needs reflection metadata, which NativeAOT lacks.
        var tokens = new JsonArray();
        if (!active)
            tokens.Add((JsonNode)"inactive");
        if (window.AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Maximized })
            tokens.Add((JsonNode)"maximized");
        return new JsonObject
        {
            ["platform"] = "windows",
            ["left"] = Math.Round(bar.LeftInset / scale, 2),
            ["right"] = Math.Round(bar.RightInset / scale, 2),
            ["top"] = Math.Round(bar.Height / scale, 2),
            ["state"] = tokens,
        }.ToJsonText();
    }

    // Top-level documents of the selected instance only; frames and other pages see nothing.
    private string DocumentScript(string json) =>
        "if (" + DesktopNavigation.ScopeCondition(scope!) + ") window.foxwarmFrame = " + json + ";";

    /// <summary>Moves the document-start state to another instance's scope before navigating there.</summary>
    internal async Task SetScopeAsync(Uri next)
    {
        if (core is null || scope == next)
            return;
        scope = next;
        var previous = scriptId;
        scriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(DocumentScript(state));
        if (previous is not null)
            core.RemoveScriptToExecuteOnDocumentCreated(previous);
    }

    private async void Update()
    {
        if (core is null)
            return;
        ApplyRegions();
        var next = StateJson();
        if (next == state)
            return;
        state = next;
        try
        {
            // Add the new state before removing the old one, so that no document, such as an
            // app window's first one, is created without either.
            var previous = scriptId;
            scriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(DocumentScript(next));
            if (previous is not null)
                core.RemoveScriptToExecuteOnDocumentCreated(previous);
            await core.ExecuteScriptAsync(
                DocumentScript(next) + " window.dispatchEvent(new Event('foxwarm-frame'));"
            );
        }
        catch (Exception error) when (error is ObjectDisposedException or InvalidOperationException or COMException)
        {
            // The web view is closing.
        }
    }

    private InputNonClientPointerSource Source() =>
        InputNonClientPointerSource.GetForWindowId(window.AppWindow.Id);

    private void ApplyRegions()
    {
        if (core is null)
            return;
        var bar = window.AppWindow.TitleBar;
        var size = window.AppWindow.ClientSize;
        if (codeWindow)
        {
            // Before a page reports, keep a native drag strip over the document. This also
            // covers setup/error responses that never render a workbench (even non-HTML).
            var top = regions is null ? bar.Height / Scale : 0;
            if (view.Margin.Top != top)
                view.Margin = new Thickness(0, top, 0, 0);
            if (regions is null)
            {
                var width = size.Width - bar.LeftInset - bar.RightInset;
                Source().SetRegionRects(NonClientRegionKind.Caption, width > 0 && bar.Height > 0
                    ? [new RectInt32(bar.LeftInset, 0, width, bar.Height)]
                    : []);
                return;
            }
        }
        var rects = regions?.Clip(
                Scale,
                new FrameRect(0, 0, size.Width, size.Height),
                [
                    new FrameRect(0, 0, bar.LeftInset, bar.Height),
                    new FrameRect(size.Width - bar.RightInset, 0, bar.RightInset, bar.Height),
                ]
            )
            .Select(rect =>
            {
                var x = (int)Math.Round(rect.X);
                var y = (int)Math.Round(rect.Y);
                return new RectInt32(x, y, (int)Math.Round(rect.Right) - x, (int)Math.Round(rect.Bottom) - y);
            })
            .Where(rect => rect.Width > 0 && rect.Height > 0)
            .ToArray();
        // An explicit list, even an empty one, replaces the default caption band.
        Source().SetRegionRects(NonClientRegionKind.Caption, rects ?? []);
    }

    private void ApplyButtonColors(bool dark)
    {
        var bar = window.AppWindow.TitleBar;
        if (HighContrast())
        {
            // System-drawn high-contrast colors.
            bar.ButtonForegroundColor = null;
            bar.ButtonHoverForegroundColor = null;
            bar.ButtonHoverBackgroundColor = null;
            bar.ButtonPressedForegroundColor = null;
            bar.ButtonPressedBackgroundColor = null;
            bar.ButtonInactiveForegroundColor = null;
            return;
        }
        var foreground = dark ? Color.FromArgb(255, 0xf3, 0xf4, 0xf6) : Color.FromArgb(255, 0x11, 0x18, 0x27);
        bar.ButtonForegroundColor = foreground;
        bar.ButtonHoverForegroundColor = foreground;
        bar.ButtonPressedForegroundColor = foreground;
        bar.ButtonHoverBackgroundColor = dark ? Color.FromArgb(0x1f, 0xff, 0xff, 0xff) : Color.FromArgb(0x14, 0x00, 0x00, 0x00);
        bar.ButtonPressedBackgroundColor = dark ? Color.FromArgb(0x33, 0xff, 0xff, 0xff) : Color.FromArgb(0x24, 0x00, 0x00, 0x00);
        bar.ButtonInactiveForegroundColor = dark ? Color.FromArgb(255, 0x9c, 0xa3, 0xaf) : Color.FromArgb(255, 0x6b, 0x72, 0x80);
    }

    // WinRT AccessibilitySettings needs a CoreWindow; desktop windows read the system parameter.
    [StructLayout(LayoutKind.Sequential)]
    private struct HighContrastInfo
    {
        public uint Size;
        public uint Flags;
        public IntPtr DefaultScheme;
    }

    [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW")]
    private static extern bool SystemParametersInfo(uint action, uint parameter, ref HighContrastInfo value, uint update);

    private static bool HighContrast()
    {
        var info = new HighContrastInfo { Size = (uint)Marshal.SizeOf<HighContrastInfo>() };
        return SystemParametersInfo(0x42, info.Size, ref info, 0) && (info.Flags & 1) != 0;
    }
}
