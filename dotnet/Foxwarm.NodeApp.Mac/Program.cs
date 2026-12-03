using AppKit;
using Foxwarm.CliNode;
using Foxwarm.Tools;

namespace Foxwarm.NodeApp;

internal static class Program
{
    private static int Main(string[] args)
    {
        // Restore the caller's cwd before helpers: the Apple launcher changes it to the signed
        // bundle before reaching the managed entry point (as Foxwarm Desktop does).
        Directory.SetCurrentDirectory(ObjCRuntime.Runtime.OriginalWorkingDirectory!);
        // NativeAOT defaults to Contents/MacOS; the PTY library, its helper and the browser host
        // bundle sit beside the Apple SDK's managed assemblies in Contents/MonoBundle.
        AppContext.SetData(
            "APP_CONTEXT_BASE_DIRECTORY",
            Path.Combine(Foundation.NSBundle.MainBundle.BundlePath, "Contents", "MonoBundle")
        );
        // The same-executable helper modes of the Node core, before the instance lock or any UI.
        if (Foxwarm.Terminal.NativeHelperEntry.TryRunAsync(args).GetAwaiter().GetResult())
            return Environment.ExitCode;
        if (LocalTriggerHelper.TryRun(args).GetAwaiter().GetResult() is int triggerExit)
            return triggerExit;
        if (ExecNative.Helper(args) is int helperExit)
            return helperExit;

        var paths = NodeAppPaths.ForCurrentUser();
        using var instance = AcquireInstance(paths);
        // A copy that loses the lock (open -n, another copy of the bundle, a login start while
        // running) exits 0, so the LaunchAgent's KeepAlive doesn't restart it. LaunchServices
        // already delivers links and reopen events of ordinary launches to the running instance.
        var background = args.Contains(NodeAppLaunchAgent.BackgroundArgument);
        if (instance is null)
        {
            if (!background)
                ReopenRunningInstance();
            return 0;
        }
        NSApplication.Init();
        var application = NSApplication.SharedApplication;
        // A menu-bar app: no Dock icon or app menu, also without LSUIElement (development runs).
        application.ActivationPolicy = NSApplicationActivationPolicy.Accessory;
        application.Delegate = new MacNodeApplication(paths, background);
        NSApplication.Main(args);
        return Environment.ExitCode;
    }

    // One instance per user (per FOXWARM_NODE_APP_DIR). NativeAOT's named Mutex is
    // process-local on Unix, so the instance holds an exclusive advisory lock (flock), which
    // the system releases when the process exits, also after a crash.
    private static FileStream? AcquireInstance(NodeAppPaths paths)
    {
        Directory.CreateDirectory(paths.State);
        try
        {
            return new FileStream(
                Path.Combine(paths.State, "instance.lock"),
                FileMode.OpenOrCreate,
                FileAccess.ReadWrite,
                FileShare.None
            );
        }
        catch (IOException)
        {
            return null;
        }
    }

    // Hands an ordinary second start to the running instance the way a Finder launch does:
    // LaunchServices sends it a reopen event, and it points at its menu-bar item.
    private static void ReopenRunningInstance()
    {
        NSApplication.Init();
        var running = NSRunningApplication
            .GetRunningApplications(Foundation.NSBundle.MainBundle.BundleIdentifier)
            .FirstOrDefault(application => application.ProcessIdentifier != Environment.ProcessId && !application.Terminated);
        if (running?.BundleUrl is not { } bundle)
            return;
        using var opened = new ManualResetEventSlim();
        NSWorkspace.SharedWorkspace.OpenApplication(bundle, NSWorkspaceOpenConfiguration.Create(), (_, _) => opened.Set());
        opened.Wait(TimeSpan.FromSeconds(10));
    }
}
