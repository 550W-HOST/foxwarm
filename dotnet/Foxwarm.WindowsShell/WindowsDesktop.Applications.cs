using System.Diagnostics;
using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;

namespace Foxwarm.WindowsShell;

internal sealed unsafe partial class WindowsDesktop
{
    private static bool IsFrameHost(DesktopApp app) =>
        Path.GetFileName(app.Id).Equals("ApplicationFrameHost.exe", StringComparison.OrdinalIgnoreCase);

    private static DesktopApp WindowApplication(nint hwnd, int pid, Dictionary<int, DesktopApp> cache)
    {
        DesktopApp Lookup(int process)
        {
            if (!cache.TryGetValue(process, out var app))
                cache[process] = app = Application(process);
            return app;
        }

        var owner = Lookup(pid);
        if (!IsFrameHost(owner))
            return owner;
        // ApplicationFrameHost owns many unrelated UWP surfaces. Their CoreWindow
        // children are hosted in the actual apps. Never grant the shared host.
        var children = new List<nint>();
        var context = GCHandle.Alloc(children);
        try { EnumChildWindows(hwnd, &Collect, GCHandle.ToIntPtr(context)); }
        finally { context.Free(); }
        var name = stackalloc char[64];
        DesktopApp? content = null;
        foreach (var child in children)
        {
            if (new string(name, 0, GetClassNameW(child, name, 64)) != "Windows.UI.Core.CoreWindow")
                continue;
            GetWindowThreadProcessId(child, out var childPid);
            if (childPid == 0 || childPid == pid)
                continue;
            var candidate = Lookup(childPid);
            if (candidate.Id.Length == 0 || (content is not null && candidate.Id != content.Id))
                return new("", owner.Name);
            content = candidate;
        }
        return content ?? new("", owner.Name);
    }

    private static DesktopApp Application(int pid)
    {
        var process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == 0)
            return new("", "");
        try
        {
            var buffer = stackalloc char[1024];
            var length = 1024;
            if (!QueryFullProcessImageNameW(process, 0, buffer, &length))
                return new("", "");
            var path = new string(buffer, 0, length);
            var name = Path.GetFileNameWithoutExtension(path);
            try
            {
                var description = FileVersionInfo.GetVersionInfo(path).FileDescription?.Trim();
                if (!string.IsNullOrEmpty(description))
                    name = description;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception) { }
            if (Path.GetFileName(path).Equals("ApplicationFrameHost.exe", StringComparison.OrdinalIgnoreCase))
                return new(path, name);
            length = 1024;
            if (GetApplicationUserModelId(process, &length, buffer) == 0 && length > 1)
                return new("aumid:" + new string(buffer, 0, length - 1), name);
            length = 1024;
            if (GetPackageFamilyName(process, &length, buffer) == 0 && length > 1)
                return new("package:" + new string(buffer, 0, length - 1), name);
            return new(DesktopAccess.WindowsAppId(path), name);
        }
        finally { CloseHandle(process); }
    }

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(nint parent, delegate* unmanaged<nint, nint, int> callback, nint data);
    [DllImport("kernel32.dll")]
    private static extern int GetApplicationUserModelId(nint process, int* length, char* id);
    [DllImport("kernel32.dll")]
    private static extern int GetPackageFamilyName(nint process, int* length, char* name);
}
