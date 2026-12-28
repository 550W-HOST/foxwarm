using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;
using Foxwarm.Nodes;
using static Foxwarm.WindowsShell.WindowsDesktopNative;

namespace Foxwarm.WindowsShell;

internal sealed unsafe partial class WindowsDesktop
{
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

    public Task<IReadOnlyList<DesktopWindow>> Windows()
    {
        var handles = TopLevelWindows();
        var windows = new List<DesktopWindow>();
        var title = stackalloc char[1024];
        var shell = GetShellWindow();
        foreach (var hwnd in handles)
        {
            if (hwnd == shell || !IsWindowVisible(hwnd) || !Bounds(hwnd, out var rect))
                continue;
            var length = GetWindowTextW(hwnd, title, 1024);
            if (length <= 0 || (Cloaked(hwnd) && OnCurrentDesktop(hwnd)))
                continue;
            GetWindowThreadProcessId(hwnd, out var pid);
            if (pid == 0)
                continue;
            windows.Add(new DesktopWindow(hwnd, pid, ApplicationName(pid), new string(title, 0, length), IsIconic(hwnd),
                rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top, GetDpiForWindow(hwnd)));
        }
        return Task.FromResult<IReadOnlyList<DesktopWindow>>(windows);
    }

    [UnmanagedCallersOnly]
    private static int Collect(nint hwnd, nint data)
    {
        ((List<nint>)GCHandle.FromIntPtr(data).Target!).Add(hwnd);
        return 1;
    }

    private static string ApplicationName(int pid)
    {
        var process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == 0)
            return "";
        try
        {
            var path = stackalloc char[1024];
            var length = 1024;
            return QueryFullProcessImageNameW(process, 0, path, &length)
                ? Path.GetFileNameWithoutExtension(new string(path, 0, length))
                : "";
        }
        finally
        {
            CloseHandle(process);
        }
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
        if (GetForegroundWindow() == hwnd)
            return Task.CompletedTask;
        // A background process can request the foreground after receiving the last
        // input. Send a move to the current position, avoiding a spare modifier key.
        if (Cursor() is { } point)
            Move(point.X, point.Y);
        SetForegroundWindow(hwnd);
        return Task.Delay(100, token);
    }

    public bool IsForeground(DesktopWindow window, (int X, int Y)? point)
    {
        var hwnd = (nint)window.Handle;
        if (GetForegroundWindow() != hwnd || IsIconic(hwnd) || !Bounds(hwnd, out var rect))
            return false;
        GetWindowThreadProcessId(hwnd, out var pid);
        if (pid != window.ProcessId || rect.Left != window.Left || rect.Top != window.Top
            || rect.Right - rect.Left != window.Width || rect.Bottom - rect.Top != window.Height || GetDpiForWindow(hwnd) != window.Scale)
            return false;
        // GA_ROOT includes controls in the window, but not separately owned popups.
        return point is not { } p || GetAncestor(WindowFromPoint(new Point { X = p.X, Y = p.Y }), 2) == hwnd;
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
