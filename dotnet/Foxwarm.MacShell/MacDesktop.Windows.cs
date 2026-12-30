using System.Runtime.InteropServices;
using AppKit;
using CoreGraphics;
using Foundation;
using Foxwarm.DesktopControl;
using Foxwarm.Nodes;
using ObjCRuntime;
using ScreenCaptureKit;

namespace Foxwarm.MacShell;

internal sealed partial class MacDesktop
{
    public bool BlockedByDialog(DesktopWindow window) => MacWindowAccess.HasSheet(window);

    public bool IsOpen(DesktopWindow window)
    {
        const uint IncludingWindow = 8;
        using var info = Runtime.GetNSObject<NSArray>(CGWindowListCopyWindowInfo(IncludingWindow, (uint)window.Handle), owns: true);
        return info is { Count: > 0 } && (info.GetItem<NSDictionary>(0)["kCGWindowOwnerPID"] as NSNumber)?.Int32Value == window.ProcessId;
    }

    private static bool AppLayer(int layer) => (NSWindowLevel)layer is NSWindowLevel.Normal or NSWindowLevel.Floating
        or NSWindowLevel.ModalPanel or NSWindowLevel.PopUpMenu or NSWindowLevel.Submenu;

    public async Task<IReadOnlyList<DesktopWindow>> Windows()
    {
        using var content = await WindowContent();
        var windows = new List<DesktopWindow>();
        var trusted = AXIsProcessTrusted();
        using var visible = OnScreenWindows();
        var onScreen = new HashSet<long>();
        for (nuint i = 0; i < visible.Count; i++)
            if (visible.GetItem<NSDictionary>(i)["kCGWindowNumber"] is NSNumber number)
                onScreen.Add(number.Int64Value);
        foreach (var source in content.Windows)
        {
            var rect = source.Frame;
            if (!AppLayer((int)source.WindowLayer) || source.OwningApplication is not { } app || app.ProcessId <= 0
                || rect.Width < 1 || rect.Height < 1)
                continue;
            var title = source.Title;
            if (string.IsNullOrEmpty(title))
            {
                title = (NSWindowLevel)source.WindowLayer switch
                {
                    NSWindowLevel.PopUpMenu or NSWindowLevel.Submenu => "Menu",
                    NSWindowLevel.ModalPanel => "Dialog",
                    _ => null,
                };
                if (title is null)
                    continue;
            }
            // AppKit exposes the same panel under the client and its XPC service.
            // Only the client window owns focus and participates in the app grant.
            var bundle = app.BundleIdentifier ?? "";
            if (bundle.Equals("com.apple.appkit.xpc.openAndSavePanelService", StringComparison.OrdinalIgnoreCase))
                continue;
            var visibleNow = onScreen.Contains(source.WindowId);
            if (!visibleNow && MacWindowAccess.HasNoSpace(source.WindowId))
                continue;
            using var filter = new SCContentFilter(source);
            var window = new DesktopWindow(source.WindowId, app.ProcessId, app.ApplicationName, title, null,
                (int)rect.X, (int)rect.Y, (int)rect.Width, (int)rect.Height, filter.PointPixelScale, bundle);
            // A window on another Space can still be captured; off-screen alone doesn't
            // distinguish that case from a minimized window.
            bool? minimized = visibleNow ? false : trusted ? MacWindowAccess.Minimized(window) : null;
            windows.Add(window with { Minimized = minimized });
        }
        return windows;
    }

    private static async Task<SCShareableContent> WindowContent()
    {
        try
        {
            return await SCShareableContent.GetShareableContentAsync(true, false);
        }
        catch (NSErrorException error)
        {
            if (error.Code == -3801)
                throw DesktopTools.Unavailable(DesktopUnavailable.ScreenRecordingRequired);
            throw new HostToolException("desktop_unavailable", "ScreenCaptureKit couldn't list windows: " + error.Error.LocalizedDescription);
        }
    }

    public async Task<DesktopImage> CaptureWindow(DesktopWindow window, int width, int height, int maxBytes, CancellationToken token)
    {
        using var content = await WindowContent();
        var source = content.Windows.FirstOrDefault(w => w.WindowId == window.Handle && w.OwningApplication?.ProcessId == window.ProcessId)
            ?? throw new HostToolException("window_unavailable", "This window is no longer available. Check desktop_windows.");
        using var filter = new SCContentFilter(source);
        using var config = new SCStreamConfiguration
        {
            Width = (nuint)width,
            Height = (nuint)height,
            ScalesToFit = true,
            ShowsCursor = false,
            IgnoreShadowsSingleWindow = true,
            IgnoreGlobalClipSingleWindow = true,
            IncludeChildWindows = false,
            ShouldBeOpaque = true,
        };
        try
        {
            // SCScreenshotManager can wait indefinitely after the window is minimized.
            using var image = await SCScreenshotManager.CaptureImageAsync(filter, config).WaitAsync(TimeSpan.FromSeconds(3), token);
            var popups = new List<long>();
            if (!InFront(window, null, popups) || popups.Count == 0)
                return Encode(image, maxBytes);
            using var colors = CGColorSpace.CreateDeviceRGB();
            using var canvas = new CGBitmapContext(IntPtr.Zero, width, height, 8, width * 4, colors, CGImageAlphaInfo.PremultipliedLast);
            canvas.DrawImage(new CGRect(0, 0, width, height), image);
            var sx = (double)width / window.Width;
            var sy = (double)height / window.Height;
            foreach (var number in popups.AsEnumerable().Reverse())
            {
                var popup = content.Windows.FirstOrDefault(item => item.WindowId == number && item.OwningApplication?.ProcessId == window.ProcessId);
                if (popup is null)
                    continue;
                var rect = popup.Frame;
                if (!rect.IntersectsWith(source.Frame))
                    continue;
                using var layer = new SCContentFilter(popup);
                config.Width = (nuint)Math.Max(1, (int)Math.Round(rect.Width * sx));
                config.Height = (nuint)Math.Max(1, (int)Math.Round(rect.Height * sy));
                using var overlay = await SCScreenshotManager.CaptureImageAsync(layer, config).WaitAsync(TimeSpan.FromSeconds(3), token);
                canvas.DrawImage(new CGRect((rect.X - window.Left) * sx, height - (rect.Y + rect.Height - window.Top) * sy,
                    rect.Width * sx, rect.Height * sy), overlay);
            }
            using var composed = canvas.ToImage() ?? throw new IOException("Could not compose the menu image.");
            return Encode(composed, maxBytes);
        }
        catch (TimeoutException)
        {
            throw new HostToolException("window_capture_unavailable", "No window frame arrived. If the window is minimized, restore it first.");
        }
        catch (NSErrorException error)
        {
            if (error.Code == -3801)
                throw DesktopTools.Unavailable(DesktopUnavailable.ScreenRecordingRequired);
            throw new HostToolException("window_capture_unavailable", "ScreenCaptureKit couldn't capture this window: " + error.Error.LocalizedDescription);
        }
    }

    public async Task Activate(DesktopWindow window, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (IsForeground(window, null))
            return;
        NSApplication.SharedApplication.InvokeOnMainThread(() =>
            NSRunningApplication.GetRunningApplication(window.ProcessId)?.Activate(NSApplicationActivationOptions.Default));
        MacWindowAccess.Raise(window);
        for (var i = 0; i < 40 && !IsForeground(window, null); i++)
            await Task.Delay(50, token);
    }

    public bool IsForeground(DesktopWindow window, (int X, int Y)? point) => InFront(window, point, []);

    private static bool InFront(DesktopWindow window, (int X, int Y)? point, List<long> menus)
    {
        // Quartz returns front-to-back order. Check the frontmost application's first
        // ordinary window, not just its PID: another document may now have focus.
        var active = false;
        long hit = window.Handle;
        NSApplication.SharedApplication.InvokeOnMainThread(() =>
        {
            if (NSWorkspace.SharedWorkspace.FrontmostApplication?.ProcessIdentifier != window.ProcessId)
                return;
            if (point is { } p)
            {
                var height = CGDisplay.GetBounds((int)CGDisplay.MainDisplayID).Height;
                hit = NSWindow.WindowNumberAtPoint(new CGPoint(p.X, height - p.Y), 0);
            }
            active = true;
        });
        if (!active)
            return false;
        using var visible = OnScreenWindows();
        var needsFocusCheck = false;
        for (nuint i = 0; i < visible.Count; i++)
        {
            var info = visible.GetItem<NSDictionary>(i);
            if ((info["kCGWindowOwnerPID"] as NSNumber)?.Int32Value != window.ProcessId
                || info["kCGWindowLayer"] is not NSNumber layer || !AppLayer(layer.Int32Value))
                continue;
            var number = (info["kCGWindowNumber"] as NSNumber)?.Int64Value ?? 0;
            if (number != window.Handle && (NSWindowLevel)layer.Int32Value is NSWindowLevel.PopUpMenu or NSWindowLevel.Submenu)
            {
                menus.Add(number);
                continue;
            }
            if (number != window.Handle)
            {
                // Chrome puts its link status and address suggestions in untitled
                // normal windows. Require positive AX focus on the document below
                // them, and still reject any point that hits the overlay itself.
                if ((NSWindowLevel)layer.Int32Value != NSWindowLevel.Normal || info["kCGWindowName"] is NSString { Length: > 0 })
                    return false;
                needsFocusCheck = true;
                continue;
            }
            return (hit == window.Handle || menus.Contains(hit))
                && (!needsFocusCheck || MacWindowAccess.IsFocused(window))
                && info["kCGWindowBounds"] is NSDictionary bounds
                && (bounds["X"] as NSNumber)?.Int32Value == window.Left
                && (bounds["Y"] as NSNumber)?.Int32Value == window.Top
                && (bounds["Width"] as NSNumber)?.Int32Value == window.Width
                && (bounds["Height"] as NSNumber)?.Int32Value == window.Height;
        }
        return false;
    }

    private static NSArray OnScreenWindows() =>
        Runtime.GetNSObject<NSArray>(CGWindowListCopyWindowInfo(1, 0), owns: true)
            ?? throw new HostToolException("desktop_unavailable", "Quartz couldn't list visible windows.");

    [DllImport(Graphics)]
    private static extern nint CGWindowListCopyWindowInfo(uint options, uint relativeTo);
}
