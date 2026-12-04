using System.ComponentModel;
using System.Runtime.InteropServices;
using Foxwarm.WindowsShell;
using Microsoft.UI.Windowing;
using Windows.Graphics;

namespace Foxwarm.Desktop;

// WinUI owns the window and dispatcher; these Win32 APIs supply its tray and session messages.
internal sealed class DesktopNative : IDisposable
{
    private readonly nint hwnd;
    private readonly uint taskbarCreatedMessage;
    private readonly SubclassProcedure procedure;
    private readonly Action open;
    private readonly Action exit;
    private readonly Action shutdown;
    private readonly Action instances;
    private readonly nint icon;
    private readonly WindowsTrayIcon tray;
    private bool disposed;
    private const int ShortcutId = 1;

    internal DesktopNative(DesktopWindow window, Action open, Action exit, Action shutdown, Action instances)
    {
        this.instances = instances;
        this.open = open;
        this.exit = exit;
        this.shutdown = shutdown;
        hwnd = WinRT.Interop.WindowNative.GetWindowHandle(window);
        taskbarCreatedMessage = WindowsTrayIcon.TaskbarCreatedMessage();
        procedure = WindowProcedure;
        if (!SetWindowSubclass(hwnd, procedure, 1, 0))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        var iconPath = Path.Combine(AppContext.BaseDirectory, "Foxwarm.ico");
        window.AppWindow.SetIcon(iconPath);
        var area = DisplayArea.GetFromWindowId(window.AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var width = Math.Min(1280, area.Width);
        var height = Math.Min(860, area.Height);
        window.AppWindow.MoveAndResize(new RectInt32(
            area.X + (area.Width - width) / 2,
            area.Y + (area.Height - height) / 2,
            width,
            height
        ));
        icon = LoadImage(0, iconPath, 1, 0, 0, 0x10 | 0x40);
        if (icon == 0)
            throw new Win32Exception(Marshal.GetLastWin32Error());
        tray = new WindowsTrayIcon(hwnd, 1, icon, "Foxwarm");
    }

    internal void Foreground() => SetForegroundWindow(hwnd);

    private bool shortcut;

    /// <summary>Ctrl+Shift+F1 opens the instance menu while the window is active; another app may own it.</summary>
    internal void ActivateShortcut(bool active)
    {
        if (disposed || active == shortcut)
            return;
        shortcut = active;
        if (active)
            RegisterHotKey(hwnd, ShortcutId, 0x2 | 0x4 | 0x4000, 0x70); // MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_F1
        else
            UnregisterHotKey(hwnd, ShortcutId);
    }

    internal static void ShowMessage(string text) => MessageBox(0, text, "Foxwarm", 0x40);

    /// <summary>A warning owned by <paramref name="owner"/>, e.g. a failed download.</summary>
    internal static void ShowWarning(nint owner, string text) => MessageBox(owner, text, "Foxwarm", 0x30);

    private nint WindowProcedure(nint window, uint message, nuint wParam, nint lParam, nuint id, nuint data)
    {
        if (message == taskbarCreatedMessage)
        {
            // Explorer recreates the taskbar without retaining notification icons.
            if (!disposed)
                tray.Restore();
            return 0;
        }

        switch (message)
        {
            case WindowsTrayIcon.CallbackMessage:
                if ((uint)lParam == 0x203) // WM_LBUTTONDBLCLK
                    open();
                else if ((uint)lParam == 0x205) // WM_RBUTTONUP
                    ShowMenu();
                return 0;
            case 0x24: // WM_GETMINMAXINFO
                var bounds = Marshal.PtrToStructure<MinMaxInfo>(lParam);
                var scale = GetDpiForWindow(hwnd) / 96.0;
                bounds.MinTrackSize = new Point { X = (int)(800 * scale), Y = (int)(600 * scale) };
                Marshal.StructureToPtr(bounds, lParam, false);
                return 0;
            case 0x312 when wParam == ShortcutId: // WM_HOTKEY
                instances();
                return 0;
            case 0x11: // WM_QUERYENDSESSION: do not veto Windows shutdown.
                return 1;
            case 0x16: // WM_ENDSESSION
                if (wParam != 0)
                    shutdown();
                break;
        }
        return DefSubclassProc(window, message, wParam, lParam);
    }

    private void ShowMenu()
    {
        var selected = WindowsPopupMenu.Show(
            hwnd,
            [
                new(1, "Open"),
                new(3, "Switch instance…"),
                WindowsMenuItem.Line,
                new(2, "Exit"),
            ]
        );
        if (selected == 1)
            open();
        else if (selected == 2)
            exit();
        else if (selected == 3)
            instances();
    }

    public void Dispose()
    {
        if (disposed)
            return;
        ActivateShortcut(false);
        disposed = true;
        tray.Dispose();
        RemoveWindowSubclass(hwnd, procedure, 1);
        DestroyIcon(icon);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X, Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MinMaxInfo
    {
        public Point Reserved, MaxSize, MaxPosition, MinTrackSize, MaxTrackSize;
    }

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate nint SubclassProcedure(nint hwnd, uint message, nuint wParam, nint lParam, nuint id, nuint data);

    [DllImport("comctl32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowSubclass(nint hwnd, SubclassProcedure procedure, nuint id, nuint data);

    [DllImport("comctl32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RemoveWindowSubclass(nint hwnd, SubclassProcedure procedure, nuint id);

    [DllImport("comctl32.dll")]
    private static extern nint DefSubclassProc(nint hwnd, uint message, nuint wParam, nint lParam);

    [DllImport("user32.dll", EntryPoint = "LoadImageW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern nint LoadImage(nint instance, string name, uint type, int width, int height, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyIcon(nint icon);

    [DllImport("user32.dll", EntryPoint = "MessageBoxW", CharSet = CharSet.Unicode)]
    private static extern int MessageBox(nint hwnd, string text, string title, uint type);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RegisterHotKey(nint window, int id, uint modifiers, uint key);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnregisterHotKey(nint window, int id);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(nint hwnd);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(nint hwnd);
}
