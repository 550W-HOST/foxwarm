using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace Foxwarm.WindowsShell;

// Per-user single-instance pieces shared by the Windows hosts (Foxwarm Desktop and Foxwarm
// Node), compiled into each from this source folder: the instance lock, named request events
// that the running copy waits on, and the installer's exit request. Every name is
// `<prefix>.<SID>` or `<prefix>.<kind>.<SID>`, current-user only and valid across sessions.
[SupportedOSPlatform("windows")]
internal sealed class WindowsInstance(string prefix)
{
    private const int ExitTimeoutMilliseconds = 60_000;

    internal static readonly NamedWaitHandleOptions Options = new()
    {
        CurrentUserOnly = true,
        CurrentSessionOnly = false,
    };

    internal static string User { get; } = WindowsIdentity.GetCurrent().User!.Value;

    internal string Prefix { get; } = prefix;

    // `<prefix>.<SID>`: the lock, and other per-user objects of the same identity.
    internal string Name() => Prefix + "." + User;

    internal string Name(string kind) => Prefix + "." + kind + "." + User;

    internal Mutex Lock() => new(false, Name(), Options);

    // Whether this process took the lock; an abandoned lock is taken over.
    internal static bool TryAcquire(Mutex instance)
    {
        try
        {
            return instance.WaitOne(0);
        }
        catch (AbandonedMutexException)
        {
            return true;
        }
    }

    // Created by the copy that holds the lock; a signal asks it to act (open, exit).
    internal EventWaitHandle Requests(string kind) =>
        new(false, EventResetMode.AutoReset, Name(kind), Options, out _);

    // A further start asks the running copy to act. The running copy may still be starting,
    // so its request event is awaited briefly. This start came from the user, so the running
    // copy may bring a window to the front.
    internal void Signal(string kind)
    {
        AllowSetForegroundWindow(-1);
        for (var attempt = 0; attempt < 40; attempt++)
        {
            if (EventWaitHandle.TryOpenExisting(Name(kind), Options, out var request))
            {
                using (request)
                    request.Set();
                return;
            }
            Thread.Sleep(250);
        }
    }

    // `<exe> --exit`: stops the copy started from this executable, if any, through its "Exit"
    // request, and waits until no process runs this executable. A copy elsewhere, such as an
    // extracted ZIP, is left alone. Returns 0 once none remains, 1 if one still does after
    // the wait.
    internal int RequestExit()
    {
        var executable = Path.GetFullPath(
            Environment.ProcessPath ?? throw new IOException("Cannot locate the executable.")
        );
        var processes = Running(executable);
        if (processes.Count == 0)
            return 0;
        var signaled = false;
        var clock = Stopwatch.StartNew();
        try
        {
            while (true)
            {
                // The copy creates its request event just after taking the lock.
                if (!signaled && EventWaitHandle.TryOpenExisting(Name("Exit"), Options, out var request))
                {
                    using (request)
                        request.Set();
                    signaled = true;
                }
                processes.RemoveAll(process =>
                {
                    if (WaitForSingleObject(process, 0) != 0)
                        return false;
                    process.Dispose();
                    return true;
                });
                if (processes.Count == 0)
                    return 0;
                if (clock.ElapsedMilliseconds >= ExitTimeoutMilliseconds)
                    return 1;
                Thread.Sleep(250);
            }
        }
        finally
        {
            foreach (var process in processes)
                process.Dispose();
        }
    }

    // Other processes of this executable: the app itself and its helper children.
    internal static List<SafeProcessHandle> Running(string executable)
    {
        var found = new List<SafeProcessHandle>();
        foreach (var process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(executable)))
        {
            using (process)
            {
                if (process.Id == Environment.ProcessId)
                    continue;
                // PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE; other users' processes are not opened.
                var handle = OpenProcess(0x1000 | 0x100000, false, process.Id);
                if (!handle.IsInvalid && string.Equals(ImagePath(handle), executable, StringComparison.OrdinalIgnoreCase))
                    found.Add(handle);
                else
                    handle.Dispose();
            }
        }
        return found;
    }

    private static string? ImagePath(SafeProcessHandle process)
    {
        var buffer = new char[32768];
        var length = buffer.Length;
        return QueryFullProcessImageName(process, 0, buffer, ref length) ? new string(buffer, 0, length) : null;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, int processId);

    [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, char[] name, ref int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool AllowSetForegroundWindow(int processId);
}
