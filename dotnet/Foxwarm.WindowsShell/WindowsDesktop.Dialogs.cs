using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;
using Foxwarm.Nodes;
using static Foxwarm.WindowsShell.WindowsDesktopNative;

namespace Foxwarm.WindowsShell;

internal sealed unsafe partial class WindowsDesktop
{
    // DWM also cloaks ordinary windows on other virtual desktops. Keep those in
    // the list, and only hide a cloaked window known to be on this desktop.
    private static bool Cloaked(nint hwnd) =>
        DwmGetWindowAttribute(hwnd, 14, out int value, sizeof(int)) >= 0 && value != 0;

    private static bool OnCurrentDesktop(nint hwnd)
    {
        var initialized = CoInitializeEx(0, 0);
        void* manager = null;
        try
        {
            var type = new Guid("aa509086-5ca9-4c25-8f95-589d3c07b48a");
            var iid = new Guid("a5cd92ff-29be-454c-8d04-d82879fb3f1b");
            if (CoCreateInstance(&type, 0, 23, &iid, &manager) < 0)
                return false;
            int current;
            var check = (delegate* unmanaged<void*, nint, int*, int>)(*(void***)manager)[3];
            return check(manager, hwnd, &current) >= 0 && current != 0;
        }
        finally
        {
            if (manager != null)
                ((delegate* unmanaged<void*, uint>)(*(void***)manager)[2])(manager);
            if (initialized >= 0)
                CoUninitialize();
        }
    }

    // Some versions of WGC reject owned windows at CreateForWindow. In that
    // case read only the dialog's rectangle, checking coverage on both sides
    // of the copy. Never fall back on permission failures or absent frames.
    private DesktopImage CaptureDialog(DesktopWindow window, int width, int height, int maxBytes, CancellationToken token)
    {
        Activate(window, token).GetAwaiter().GetResult();
        token.ThrowIfCancellationRequested();
        if (!IsForeground(window, null))
            throw new HostToolException("window_activation_failed", "The dialog could not be brought to the front for capture.");
        var region = new DesktopMonitor("", window.Left, window.Top, window.Width, window.Height, false);
        CheckVisible(window);
        var (pixels, stride) = Grab(region);
        CheckVisible(window);
        // DWM rounds corners on Windows 11. Do not expose pixels behind them.
        var corner = Math.Min(16, Math.Min(window.Width, window.Height) / 2);
        for (var y = 0; y < corner; y++)
        {
            var top = y * stride;
            var bottom = (window.Height - 1 - y) * stride;
            var right = (window.Width - corner) * 3;
            Array.Clear(pixels, top, corner * 3);
            Array.Clear(pixels, top + right, corner * 3);
            Array.Clear(pixels, bottom, corner * 3);
            Array.Clear(pixels, bottom + right, corner * 3);
        }
        return WindowsImageEncoder.Encode(pixels, window.Width, window.Height, stride, width, height, maxBytes) with { Foreground = true };
    }

    private void CheckVisible(DesktopWindow window)
    {
        var hwnd = (nint)window.Handle;
        var right = window.Left + window.Width;
        var bottom = window.Top + window.Height;
        const int TransparentOrLayered = 0x20 | 0x80000;
        if (!IsForeground(window, null) || Cloaked(hwnd) || (GetWindowLongW(hwnd, -20) & TransparentOrLayered) != 0
            || !Monitors().Any(m => m.Left <= window.Left && m.Top <= window.Top && m.Left + m.Width >= right && m.Top + m.Height >= bottom))
            throw UncoveredDialogRequired();
        foreach (var other in TopLevelWindows())
        {
            if (other == hwnd)
                return;
            if (IsWindowVisible(other) && !IsIconic(other) && !Cloaked(other) && Bounds(other, out var rect)
                && rect.Left < right && rect.Right > window.Left && rect.Top < bottom && rect.Bottom > window.Top
                && !OwnsPopup(hwnd, other))
                throw UncoveredDialogRequired();
        }
        throw UncoveredDialogRequired();
    }

    private static HostToolException UncoveredDialogRequired() =>
        new("window_capture_unavailable", "This dialog must be fully visible on one display and unobstructed to capture it.");

    [DllImport("user32.dll")]
    private static extern nint GetWindow(nint hwnd, int command);
    [DllImport("user32.dll")]
    private static extern int GetWindowLongW(nint hwnd, int index);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(nint hwnd, int attribute, out int value, int size);
}
