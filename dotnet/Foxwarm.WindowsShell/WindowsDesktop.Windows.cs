using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;
using Foxwarm.Nodes;
using static Foxwarm.WindowsShell.WindowsDesktopNative;

namespace Foxwarm.WindowsShell;

internal sealed unsafe partial class WindowsDesktop
{
    public bool BlockedByDialog(DesktopWindow window) => IsOpen(window) && !IsWindowEnabled((nint)window.Handle);

    [DllImport("user32.dll")]
    private static extern bool IsWindowEnabled(nint hwnd);

    public bool IsOpen(DesktopWindow window) =>
        GetWindowThreadProcessId((nint)window.Handle, out var pid) != 0 && pid == window.ProcessId;

    private static List<nint> TopLevelWindows()
    {
        var handles = new List<nint>();
        var context = GCHandle.Alloc(handles);
        try
        {
            if (!EnumWindows(&Collect, GCHandle.ToIntPtr(context)))
                throw new HostToolException("desktop_unavailable", "Windows could not list open windows.");
        }
        finally
        {
            context.Free();
        }
        return handles;
    }

    // A minimized ApplicationFrameHost detaches its CoreWindow. Retain the
    // last observed identity only for that live, minimized frame.
    private readonly Dictionary<(nint Handle, int Process), DesktopApp> frameApps = new();

    public Task<IReadOnlyList<DesktopWindow>> Windows()
    {
        var handles = TopLevelWindows();
        var windows = new List<DesktopWindow>();
        foreach (var key in frameApps.Keys.ToArray())
            if (!handles.Contains(key.Handle) || GetWindowThreadProcessId(key.Handle, out var p) == 0 || p != key.Process)
                frameApps.Remove(key);
        var applications = new Dictionary<int, DesktopApp>();
        var title = stackalloc char[1024];
        var shell = GetShellWindow();
        foreach (var hwnd in handles)
        {
            if (hwnd == shell || !IsWindowVisible(hwnd) || !Bounds(hwnd, out var rect))
                continue;
            var length = GetWindowTextW(hwnd, title, 1024);
            if (Cloaked(hwnd) && OnCurrentDesktop(hwnd))
                continue;
            var caption = new string(title, 0, length);
            if (length == 0)
            {
                // Standard Win32 menus and untitled dialogs have their own HWND and
                // compositor surface. Do not include arbitrary invisible helper surfaces.
                var name = new string(title, 0, GetClassNameW(hwnd, title, 1024));
                caption = name switch { "#32768" => "Menu", "#32770" => "Dialog", _ => "" };
                if (caption.Length == 0)
                    continue;
            }
            GetWindowThreadProcessId(hwnd, out var pid);
            if (pid == 0)
                continue;
            var minimized = IsIconic(hwnd);
            var app = WindowApplication(hwnd, pid, applications);
            if (IsFrameHost(applications[pid]))
            {
                if (app.Id.Length > 0)
                    frameApps[(hwnd, pid)] = app;
                else if (minimized && frameApps.TryGetValue((hwnd, pid), out var remembered))
                    app = remembered;
                else
                    frameApps.Remove((hwnd, pid));
            }
            windows.Add(new DesktopWindow(hwnd, pid, app.Name, caption, minimized,
                rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top, GetDpiForWindow(hwnd), app.Id));
        }
        return Task.FromResult<IReadOnlyList<DesktopWindow>>(windows);
    }

    [UnmanagedCallersOnly]
    private static int Collect(nint hwnd, nint data)
    {
        ((List<nint>)GCHandle.FromIntPtr(data).Target!).Add(hwnd);
        return 1;
    }

    // WGC excludes the invisible resize border included by GetWindowRect.
    private static bool Bounds(nint hwnd, out Rect rect) =>
        DwmGetWindowAttribute(hwnd, 9, out rect, sizeof(Rect)) >= 0 && rect.Right > rect.Left && rect.Bottom > rect.Top;

    public Task<DesktopImage> CaptureWindow(DesktopWindow window, int width, int height, int maxBytes, CancellationToken token)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 18362))
            throw new HostToolException("window_capture_unavailable", "Window capture requires Windows 10 version 1903 or later.");
        try
        {
            byte[] pixels;
            try
            {
                pixels = WindowsWindowCapture.Capture((nint)window.Handle, window.Width, window.Height, token);
            }
            catch (WindowsWindowCapture.UnsupportedWindow) when (GetWindow((nint)window.Handle, 4) != 0) // GW_OWNER
            {
                return Task.FromResult(CaptureDialog(window, width, height, maxBytes, token));
            }
            IncludePopups(window, pixels, window.Width * 3);
            var image = WindowsImageEncoder.Encode(pixels, window.Width, window.Height, window.Width * 3, width, height, maxBytes);
            return Task.FromResult(image);
        }
        catch (IOException error)
        {
            throw new HostToolException("window_capture_unavailable", error.Message);
        }
    }

    public Task Activate(DesktopWindow window, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var hwnd = (nint)window.Handle;
        if (InFront(hwnd))
            return Task.CompletedTask;
        // A background process can request the foreground after receiving the last
        // input. Send a move to the current position, avoiding a spare modifier key.
        if (Cursor() is { } point)
            Move(point.X, point.Y);
        SetForegroundWindow(hwnd);
        return Task.Delay(100, token);
    }

    // While a native menu tracks input its owner retains the foreground. Only the
    // active menu thread's popup may stand in for that foreground HWND.
    private static bool InFront(nint hwnd)
    {
        var front = GetForegroundWindow();
        if (front == hwnd)
            return true;
        if (front == 0 || GetWindowThreadProcessId(front, out _) != GetWindowThreadProcessId(hwnd, out _))
            return false;
        var name = stackalloc char[16];
        if (new string(name, 0, GetClassNameW(hwnd, name, 16)) != "#32768")
            return false;
        var info = new GuiThreadInfo { Size = sizeof(GuiThreadInfo) };
        return GetGUIThreadInfo(0, &info) && info.MenuOwner != 0 && info.Active == front;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct GuiThreadInfo
    {
        internal int Size, Flags;
        internal nint Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        internal Rect CaretBounds;
    }

    [DllImport("user32.dll")]
    private static extern bool GetGUIThreadInfo(uint thread, GuiThreadInfo* info);
    [DllImport("user32.dll")]
    private static extern int GetClassNameW(nint hwnd, char* name, int count);

    public bool IsForeground(DesktopWindow window, (int X, int Y)? point)
    {
        var hwnd = (nint)window.Handle;
        if (!InFront(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd) || !Bounds(hwnd, out var rect))
            return false;
        GetWindowThreadProcessId(hwnd, out var pid);
        if (pid != window.ProcessId || rect.Left != window.Left || rect.Top != window.Top
            || rect.Right - rect.Left != window.Width || rect.Bottom - rect.Top != window.Height || GetDpiForWindow(hwnd) != window.Scale)
            return false;
        // GA_ROOT includes controls in the window, but not separately owned popups.
        if (point is not { } p)
            return true;
        var hit = GetAncestor(WindowFromPoint(new Point { X = p.X, Y = p.Y }), 2);
        return hit == hwnd || OwnsPopup(hwnd, hit);
    }

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(delegate* unmanaged<nint, nint, int> callback, nint data);
    [DllImport("user32.dll")]
    private static extern nint GetShellWindow();
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(nint hwnd);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(nint hwnd);
    [DllImport("user32.dll")]
    private static extern int GetWindowTextW(nint hwnd, char* text, int length);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint hwnd, out int pid);
    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(nint hwnd);
    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(nint hwnd);
    [DllImport("user32.dll")]
    private static extern nint GetAncestor(nint hwnd, int flags);
    [DllImport("user32.dll")]
    private static extern nint WindowFromPoint(Point point);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(nint hwnd, int attribute, out Rect rect, int size);
    [DllImport("kernel32.dll")]
    private static extern nint OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    private static extern bool QueryFullProcessImageNameW(nint process, uint flags, char* path, int* length);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(nint handle);
}
