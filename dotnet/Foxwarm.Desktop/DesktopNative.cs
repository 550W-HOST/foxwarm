using System.ComponentModel;
using System.Runtime.InteropServices;
using Foxwarm.WindowsShell;
using Foxwarm.DesktopControl;
using Microsoft.UI.Windowing;
using Windows.Graphics;

namespace Foxwarm.Desktop;

// WinUI owns the windows and dispatcher; these Win32 APIs supply the main window's tray and
// session messages, the instance windows' placement and the instance menu's hot key.
internal sealed class DesktopNative : IDisposable
{
    /// <summary>Smallest instance window, in DIPs.</summary>
    internal const int MinimumWidth = 800;
    internal const int MinimumHeight = 600;

    private readonly nint hwnd;
    private readonly uint taskbarCreatedMessage;
    private readonly SubclassProcedure procedure;
    private readonly Action open;
    private readonly Action exit;
    private readonly Action shutdown;
    // Called before the tray menu takes the foreground; returns what Switch instance… does.
    private readonly Func<Action> instances;
    private readonly Action shortcutPressed;
    private readonly DesktopSharing sharing;
    private readonly DesktopWindow main;
    private readonly nint icon;
    private readonly WindowsTrayIcon tray;
    private bool disposed;
    private const int ShortcutId = 1;

    internal DesktopNative(
        DesktopWindow window,
        Action open,
        Action exit,
        Action shutdown,
        Func<Action> instances,
        Action shortcutPressed,
        DesktopSharing sharing
    )
    {
        this.instances = instances;
        this.sharing = sharing;
        main = window;
        this.shortcutPressed = shortcutPressed;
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
        PlaceDefault(window);
        icon = LoadImage(0, iconPath, 1, 0, 0, 0x10 | 0x40);
        if (icon == 0)
            throw new Win32Exception(Marshal.GetLastWin32Error());
        tray = new WindowsTrayIcon(hwnd, 1, icon, "Foxwarm");
    }

    /// <summary>The default place of an instance window: 1280 × 860 px, centred on the primary display.</summary>
    internal static void PlaceDefault(Microsoft.UI.Xaml.Window window)
    {
        var area = DisplayArea.GetFromWindowId(window.AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var width = Math.Min(1280, area.Width);
        var height = Math.Min(860, area.Height);
        window.AppWindow.MoveAndResize(new RectInt32(
            area.X + (area.Width - width) / 2,
            area.Y + (area.Height - height) / 2,
            width,
            height
        ));
    }

    internal static void Foreground(Microsoft.UI.Xaml.Window window) =>
        SetForegroundWindow(WinRT.Interop.WindowNative.GetWindowHandle(window));

    /// <summary>The window's display scale (physical pixels per DIP).</summary>
    internal static double Scale(Microsoft.UI.Xaml.Window window)
    {
        var dpi = GetDpiForWindow(WinRT.Interop.WindowNative.GetWindowHandle(window));
        return dpi > 0 ? dpi / 96.0 : 1;
    }

    /// <summary>Whether Ctrl is held, e.g. for a Ctrl-click on a menu row.</summary>
    internal static bool ControlDown() => (GetKeyState(0x11) & 0x8000) != 0; // VK_CONTROL

    /// <summary>
    /// The window's restored rectangle in physical screen pixels, also while it is maximized,
    /// minimized or hidden, and whether it is maximized.
    /// </summary>
    internal static (FrameRect? Frame, bool Maximized) Placement(Microsoft.UI.Xaml.Window window)
    {
        var placement = new WindowPlacement { Length = (uint)Marshal.SizeOf<WindowPlacement>() };
        if (!GetWindowPlacement(WinRT.Interop.WindowNative.GetWindowHandle(window), ref placement))
            return (null, false);
        // The placement is in workspace coordinates, which start at the primary display's work area.
        var work = new Rect();
        SystemParametersInfo(0x30, 0, ref work, 0); // SPI_GETWORKAREA
        var normal = placement.NormalPosition;
        var maximized =
            placement.ShowCommand == 3 // SW_SHOWMAXIMIZED
            || (placement.ShowCommand == 2 && (placement.Flags & 0x2) != 0); // minimized, WPF_RESTORETOMAXIMIZED
        return (
            new FrameRect(normal.Left + work.Left, normal.Top + work.Top, normal.Right - normal.Left, normal.Bottom - normal.Top),
            maximized
        );
    }

    /// <summary>Whether a saved rectangle (physical screen pixels) is at least partly on a display now.</summary>
    internal static bool OnDisplay(FrameRect frame)
    {
        var rect = new Rect
        {
            Left = (int)Math.Round(frame.X),
            Top = (int)Math.Round(frame.Y),
            Right = (int)Math.Round(frame.Right),
            Bottom = (int)Math.Round(frame.Bottom),
        };
        return MonitorFromRect(ref rect, 0) != 0; // MONITOR_DEFAULTTONULL
    }

    private bool shortcut;

    /// <summary>Ctrl+Shift+F1 opens the instance menu while an instance window is active; another app may own it.</summary>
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
                bounds.MinTrackSize = new Point { X = (int)(MinimumWidth * scale), Y = (int)(MinimumHeight * scale) };
                Marshal.StructureToPtr(bounds, lParam, false);
                return 0;
            case 0x312 when wParam == ShortcutId: // WM_HOTKEY
                shortcutPressed();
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
        var switchInstance = instances();
        var menu = new WindowsSharing();
        var selected = WindowsPopupMenu.Show(
            hwnd,
            [
                new(1, "Open"),
                new(3, "Switch instance…"),
                menu.Build(sharing.Menu()),
                WindowsMenuItem.Line,
                new(2, "Exit"),
            ]
        );
        if (selected == 1)
            open();
        else if (selected == 2)
            exit();
        else if (selected == 3)
            switchInstance();
        else if (menu.Find(selected) is { } item)
            _ = sharing.Run(item, items => WindowsSharing.Choose(hwnd, items), async prompt =>
            {
                // WinUI ContentDialog needs a visible XamlRoot. Don't restore other
                // instance windows when the only entry point was the tray.
                var hidden = !main.AppWindow.IsVisible;
                main.Show();
                try { return await main.ConfirmAsync(prompt.Title, prompt.Body, prompt.Accept, prompt.Cancel); }
                finally
                {
                    if (hidden)
                        main.AppWindow.Hide();
                }
            });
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

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowPlacement
    {
        public uint Length;
        public uint Flags;
        public uint ShowCommand;
        public Point MinPosition;
        public Point MaxPosition;
        public Rect NormalPosition;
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

    [DllImport("user32.dll")]
    private static extern short GetKeyState(int key);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowPlacement(nint hwnd, ref WindowPlacement placement);

    [DllImport("user32.dll")]
    private static extern nint MonitorFromRect(ref Rect rect, uint flags);

    [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SystemParametersInfo(uint action, uint parameter, ref Rect value, uint update);
}
