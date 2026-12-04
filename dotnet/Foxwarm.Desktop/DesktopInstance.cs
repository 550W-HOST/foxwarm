using Foxwarm.WindowsShell;

namespace Foxwarm.Desktop;

// The per-user single-instance lock; the open request through which a further start shows the
// running copy's window; and the exit request through which the installer stops a running copy
// before it replaces or removes the program files. Shared with Foxwarm Node in WindowsShell.
internal static class DesktopInstance
{
    private static readonly WindowsInstance Instance = new("Foxwarm.Desktop");

    internal static Mutex Lock() => Instance.Lock();

    // Created by the copy that holds the lock; a signal shows its window as its Open menu item does.
    internal static EventWaitHandle OpenRequests() => Instance.Requests("Open");

    // Created by the copy that holds the lock; a signal makes it exit as its Exit menu item does.
    internal static EventWaitHandle ExitRequests() => Instance.Requests("Exit");

    // A further ordinary start: asks the running copy to show its window.
    internal static void RequestOpen() => Instance.Signal("Open");

    // `Foxwarm.Desktop.exe --exit`: stops the Foxwarm started from this executable, if any, and
    // waits until no process runs this executable. Returns 0 once none remains, 1 if one still
    // does after the wait.
    internal static int RequestExit() => Instance.RequestExit();
}
