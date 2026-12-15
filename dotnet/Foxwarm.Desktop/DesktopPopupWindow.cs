using System.Runtime.InteropServices;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;
using Windows.Graphics;

namespace Foxwarm.Desktop;

/// <summary>
/// An app window opened by a page (window.open or a link with a target). It hosts the
/// opener's new web contents, so <c>window.opener</c> and postMessage keep working. The
/// WebUI and Code have custom frames; other same-origin documents keep the system title
/// bar. Closing it closes it; only the main window hides to the tray.
/// </summary>
internal sealed partial class DesktopPopupWindow : Window
{
    private readonly WebView2 view = new();
    private readonly DesktopWebViews webViews;
    private readonly DesktopFrame? frame;
    // A blank window that its opener sends elsewhere before it shows a page of the app is
    // handed to the default browser and closed.
    private bool hasPage;
    private bool closed;

    internal DesktopPopupWindow(
        DesktopWebViews webViews,
        Window opener,
        DesktopWindowFrame frameKind,
        bool blank,
        double? width,
        double? height
    )
    {
        this.webViews = webViews;
        hasPage = !blank;
        Title = "Foxwarm";
        var content = new Grid();
        content.Children.Add(view);
        Content = content;
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Foxwarm.ico"));
        if (frameKind != DesktopWindowFrame.System)
            frame = new DesktopFrame(
                this,
                view,
                webViews.IsAppUri,
                frameKind,
                webViews.InstanceMenu is { } menu ? anchor => menu(this, anchor) : null,
                // Ctrl+Shift+W, and Ctrl+W in a WebUI app window: as the close button, so without
                // the page's leave prompt that window.close() would ask for.
                CloseLater
            );
        Place(opener, width, height);
        Activated += (_, e) =>
        {
            if (e.WindowActivationState != WindowActivationState.Deactivated)
                webViews.Activated?.Invoke();
        };
        Closed += (_, _) =>
        {
            closed = true;
            view.Close();
        };
    }

    /// <summary>Shows the window and prepares its web view for the opener's new contents.</summary>
    internal async Task<CoreWebView2> InitializeAsync()
    {
        Activate();
        await view.EnsureCoreWebView2Async(webViews.Environment);
        var core = view.CoreWebView2;
        webViews.Configure(core, this, LeftApp);
        core.NavigationStarting += (_, e) =>
        {
            if (!e.Cancel && webViews.IsAppUri(e.Uri))
                hasPage = true;
        };
        // window.close() from the page, including the opener closing its popup.
        core.WindowCloseRequested += (_, _) => CloseLater();
        if (frame is not null)
            await frame.InstallAsync(core, webViews.Scope);
        else
        {
            // Without the frame there is no page-to-host channel at all.
            core.Settings.IsWebMessageEnabled = false;
            core.DocumentTitleChanged += (_, _) =>
                Title = string.IsNullOrWhiteSpace(core.DocumentTitle) ? "Foxwarm" : core.DocumentTitle;
        }
        return core;
    }

    private void LeftApp()
    {
        if (!hasPage)
            CloseLater();
    }

    // Never close the window inside one of its web view's own events.
    private void CloseLater() =>
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!closed)
                Close();
        });

    /// <summary>The requested content size (or the default) in the opener's scale, cascaded from the opener.</summary>
    private void Place(Window opener, double? width, double? height)
    {
        var work = DisplayArea
            .GetFromWindowId(opener.AppWindow.Id, DisplayAreaFallback.Nearest)
            .WorkArea;
        var scale = opener.Content?.XamlRoot?.RasterizationScale ?? 1;
        var (contentWidth, contentHeight) = DesktopNavigation.WindowSize(
            width,
            height,
            work.Width / scale,
            work.Height / scale
        );
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.PreferredMinimumWidth = (int)Math.Round(DesktopNavigation.MinimumWidth * scale);
            presenter.PreferredMinimumHeight = (int)Math.Round(DesktopNavigation.MinimumHeight * scale);
        }
        var wanted = new SizeInt32(
            (int)Math.Round(contentWidth * scale),
            (int)Math.Round(contentHeight * scale)
        );
        AppWindow.ResizeClient(wanted);
        // With the content extended into the title bar, ResizeClient still leaves room for a
        // system title bar; correct to the actual client area.
        if (GetClientRect(WinRT.Interop.WindowNative.GetWindowHandle(this), out var client))
        {
            var extraWidth = client.Right - client.Left - wanted.Width;
            var extraHeight = client.Bottom - client.Top - wanted.Height;
            if (extraWidth != 0 || extraHeight != 0)
                AppWindow.Resize(
                    new SizeInt32(AppWindow.Size.Width - extraWidth, AppWindow.Size.Height - extraHeight)
                );
        }
        // A system title bar and borders add to the content size; keep the whole window within
        // the work area, as the content size alone was clamped to it.
        var size = AppWindow.Size;
        if (size.Width > work.Width || size.Height > work.Height)
        {
            AppWindow.Resize(
                new SizeInt32(Math.Min(size.Width, work.Width), Math.Min(size.Height, work.Height))
            );
            size = AppWindow.Size;
        }
        var (x, y) = DesktopNavigation.WindowPosition(
            opener.AppWindow.Position.X,
            opener.AppWindow.Position.Y,
            size.Width,
            size.Height,
            work.X,
            work.Y,
            work.Width,
            work.Height,
            Math.Round(DesktopNavigation.Cascade * scale)
        );
        AppWindow.Move(new PointInt32((int)x, (int)y));
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ClientRect
    {
        public int Left, Top, Right, Bottom;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetClientRect(nint hwnd, out ClientRect rect);
}
