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
            if (source.WindowLayer != 0 || source.OwningApplication is not { } app || app.ProcessId <= 0
                || rect.Width < 1 || rect.Height < 1 || string.IsNullOrEmpty(source.Title))
                continue;
            using var filter = new SCContentFilter(source);
            var window = new DesktopWindow(source.WindowId, app.ProcessId, app.ApplicationName, source.Title, null,
                (int)rect.X, (int)rect.Y, (int)rect.Width, (int)rect.Height, filter.PointPixelScale);
            // A window on another Space can still be captured; off-screen alone doesn't
            // distinguish that case from a minimized window.
            bool? minimized = onScreen.Contains(source.WindowId) ? false : trusted ? MacWindowAccess.Minimized(window) : null;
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
            return Encode(image, maxBytes);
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
        for (var i = 0; i < 10 && !IsForeground(window, null); i++)
            await Task.Delay(50, token);
    }

    public bool IsForeground(DesktopWindow window, (int X, int Y)? point)
    {
        // Quartz returns front-to-back order. Check the frontmost application's first
        // ordinary window, not just its PID: another document may now have focus.
        var active = false;
        NSApplication.SharedApplication.InvokeOnMainThread(() =>
        {
            if (NSWorkspace.SharedWorkspace.FrontmostApplication?.ProcessIdentifier != window.ProcessId)
                return;
            if (point is { } p)
            {
                var height = CGDisplay.GetBounds((int)CGDisplay.MainDisplayID).Height;
                if (NSWindow.WindowNumberAtPoint(new CGPoint(p.X, height - p.Y), 0) != window.Handle)
                    return;
            }
            active = true;
        });
        if (!active)
            return false;
        using var visible = OnScreenWindows();
        for (nuint i = 0; i < visible.Count; i++)
        {
            var info = visible.GetItem<NSDictionary>(i);
            if ((info["kCGWindowOwnerPID"] as NSNumber)?.Int32Value != window.ProcessId
                || (info["kCGWindowLayer"] as NSNumber)?.Int32Value != 0)
                continue;
            return (info["kCGWindowNumber"] as NSNumber)?.Int64Value == window.Handle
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
