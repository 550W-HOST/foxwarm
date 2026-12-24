using System.Net.NetworkInformation;
using AppKit;
using Foundation;
using Foxwarm.CliNode;
using Foxwarm.MacShell;
using ObjCRuntime;

namespace Foxwarm.NodeApp;

/// <summary>
/// The menu-bar app: an accessory NSApplication with one status item over the shared
/// NodeAppController. It receives pairing links through the GetURL Apple Event (never argv),
/// keeps Start at login as a LaunchAgent and resolves the login-shell environment for
/// commands. AppKit work runs on the main thread; controller callbacks are marshalled to it.
/// </summary>
[Register("FoxwarmNodeApplication")]
internal sealed partial class MacNodeApplication : NSApplicationDelegate
{
    // keyDirectObject ('----'): the URL of a GetURL event.
    private const uint DirectObjectKeyword = 0x2D2D2D2D;

    private readonly NodeAppPaths paths;
    // Started by the LaunchAgent at login: no menu-bar notice.
    private readonly bool background;
    private readonly NodeAppStrings strings;
    private readonly NodeAppLog log;
    private readonly NodeAppLaunchAgent launchAgent;
    private readonly NodeAppController controller;
    // Completes once the controller has loaded the stored connection; links wait for it, also
    // the one that launched the app, which arrives before launching finishes.
    private readonly TaskCompletionSource started = new();
    private Task<NodeAppEnvironment> environment;
    private bool linkReceived;
    private bool terminating;
    private NSObject? wakeObserver;

    internal MacNodeApplication(NodeAppPaths paths, bool background)
    {
        this.paths = paths;
        this.background = background;
        strings = NodeAppStrings.ForUiLanguages(NSLocale.PreferredLanguages);
        paths.Create();
        log = new NodeAppLog(paths.Logs);
        AppDomain.CurrentDomain.UnhandledException += (_, error) =>
            log.Write("unhandled", error.ExceptionObject.GetType().Name);
        launchAgent = NodeAppLaunchAgent.ForCurrentUser(Environment.ProcessPath ?? NSBundle.MainBundle.ExecutablePath!);
        environment = ResolveEnvironment();
        controller = new NodeAppController(
            new NodeAppOptions(
                paths,
                "credential.json",
                file => new NodeCredentialFile(file),
                launchAgent,
                NodeAppPlatform.MacOS,
                strings,
                log
            )
            {
                Desktop = new MacDesktop(),
                BaseEnvironment = BaseEnvironment,
                Changed = () => NSApplication.SharedApplication.BeginInvokeOnMainThread(Refresh),
                Notify = notice => NSApplication.SharedApplication.BeginInvokeOnMainThread(() => ShowNotice(notice.Text)),
                Updates = new NodeAppUpdateFeed(NodeAppPlatform.MacOS, NodeAppVersion.Current),
            }
        );
    }

    // Before launch finishes, so the link that launched the app arrives here too.
    public override void WillFinishLaunching(NSNotification notification) =>
        NSAppleEventManager.SharedAppleEventManager.SetEventHandler(
            this,
            new Selector("handleGetURLEvent:withReplyEvent:"),
            AEEventClass.Internet,
            AEEventID.GetUrl
        );

    public override void DidFinishLaunching(NSNotification notification)
    {
        CreateStatusItem();
        wakeObserver = NSWorkspace.SharedWorkspace.NotificationCenter.AddObserver(
            NSWorkspace.DidWakeNotification,
            _ => controller.NetworkChanged()
        );
        try
        {
            NetworkChange.NetworkAddressChanged += OnNetworkChanged;
        }
        catch (PlatformNotSupportedException)
        {
            log.Write("network_changes_unavailable");
        }
        try
        {
            if (launchAgent.Refresh())
                log.Write("login_start_moved");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            log.Write("login_start_failed", error.GetType().Name);
        }
        _ = StartAsync();
    }

    private async Task StartAsync()
    {
        try
        {
            await controller.Start();
        }
        catch (Exception error)
        {
            log.Write("start_failed", error.GetType().Name);
        }
        started.TrySetResult();
        Refresh();
        if (background || terminating)
            return;
        if (launchAgent.Translocated)
            await QuitTranslocatedAsync();
        else if (!linkReceived)
            ShowNotice(strings[NodeAppText.NoticeMenuBar]);
    }

    // Opening the app again while it runs (Finder, Spotlight, `open`) points at the menu bar.
    public override bool ApplicationShouldHandleReopen(NSApplication sender, bool hasVisibleWindows)
    {
        ShowNotice(strings[NodeAppText.NoticeMenuBar]);
        return false;
    }

    [Export("handleGetURLEvent:withReplyEvent:")]
    private void HandleGetUrlEvent(NSAppleEventDescriptor appleEvent, NSAppleEventDescriptor reply)
    {
        linkReceived = true;
        var text = appleEvent.ParamDescriptorForKeyword(DirectObjectKeyword)?.StringValue;
        _ = PairAsync(text, pasted: false);
    }

    // A link or a pasted code: the controller decides between the confirmation and a message.
    private async Task PairAsync(string? text, bool pasted)
    {
        await started.Task;
        if (terminating || controller.BeginPairing(text, pasted) is not { } request)
        {
            log.Write("pairing_link_dropped");
            return;
        }
        var answer = await ShowDialog(request.Dialog);
        var outcome = await controller.CompletePairing(request, answer);
        if (outcome.Message is { } message)
            await ShowDialog(message);
        // The pasted code is a credential: don't leave it on the clipboard (or Universal Clipboard).
        if (outcome.Applied && pasted && ClipboardText() == text)
            NSPasteboard.GeneralPasteboard.ClearContents();
    }

    private void OnNetworkChanged(object? sender, EventArgs e) => controller.NetworkChanged();

    // The environment of commands and terminals: the login shell's, resolved off the main
    // thread. A command started before it is ready waits for it (at most the shell timeout).
    private Task<NodeAppEnvironment> ResolveEnvironment()
    {
        var process = NodeAppLoginShell.ProcessEnvironment();
        var shell = process.TryGetValue("SHELL", out var value) ? value : "/bin/zsh";
        return Task.Run(async () =>
        {
            var resolved = await NodeAppLoginShell.Resolve(shell, process, paths.Startup, NodeAppLoginShell.DefaultTimeout);
            log.Write(
                "environment",
                resolved.Failure is { } failure ? "fallback reason=" + failure : "login_shell variables=" + resolved.Variables.Count
            );
            return resolved;
        });
    }

    private IReadOnlyDictionary<string, string> BaseEnvironment() =>
        Volatile.Read(ref environment).GetAwaiter().GetResult().Variables;

    public override bool ApplicationShouldTerminateAfterLastWindowClosed(NSApplication sender) => false;

    // Quit, logout and Uninstall: the controller's drain (the CLI's normal shutdown), then exit
    // 0, which the LaunchAgent's KeepAlive doesn't restart.
    public override NSApplicationTerminateReply ApplicationShouldTerminate(NSApplication sender)
    {
        if (terminating)
            return NSApplicationTerminateReply.Later;
        terminating = true;
        _ = StopAsync(sender);
        return NSApplicationTerminateReply.Later;
    }

    private async Task StopAsync(NSApplication sender)
    {
        try
        {
            NetworkChange.NetworkAddressChanged -= OnNetworkChanged;
            if (wakeObserver is not null)
                NSWorkspace.SharedWorkspace.NotificationCenter.RemoveObserver(wakeObserver);
            await controller.DisposeAsync();
        }
        catch (Exception error)
        {
            log.Write("quit_failed", error.GetType().Name);
        }
        finally
        {
            log.Dispose();
            sender.ReplyToApplicationShouldTerminate(true);
        }
    }

    private async Task RunAsync(NodeAppCommand command, NodeExecActivity? exec, string? connectionId)
    {
        if (terminating)
            return;
        // The connection an item is for; null for the app's items, or when it was forgotten.
        var connection = controller.Connection(connectionId);
        switch (command)
        {
            case NodeAppCommand.PastePairingCode:
                await PairAsync(ClipboardText(), pasted: true);
                break;
            case NodeAppCommand.HowToConnect:
                Open(controller.GuideUrl);
                break;
            case NodeAppCommand.RetryNow when connection is not null:
                await controller.RetryNow(connection);
                break;
            case NodeAppCommand.Pause when connection is not null:
                await controller.Pause(connection);
                break;
            case NodeAppCommand.Resume when connection is not null:
                // Resume resolves the environment again: the user may have installed tools.
                Volatile.Write(ref environment, ResolveEnvironment());
                await controller.Resume(connection);
                break;
            case NodeAppCommand.PauseAll:
                await controller.PauseAll();
                break;
            case NodeAppCommand.ResumeAll:
                Volatile.Write(ref environment, ResolveEnvironment());
                await controller.ResumeAll();
                break;
            case NodeAppCommand.OpenFoxwarm:
                if (connection?.NodesUrl is { } nodes)
                    Open(nodes);
                break;
            case NodeAppCommand.ReconnectHere when connection is not null:
                controller.ReconnectHere(connection);
                break;
            case NodeAppCommand.DownloadUpdate:
                Open(controller.DownloadUrl(connection));
                break;
            case NodeAppCommand.StopCommand when exec is not null && connection is not null:
                if (await ShowDialog(NodeAppDialogs.StopCommand(exec, strings, DateTimeOffset.UtcNow)) == NodeAppDialogResult.Accept)
                    await controller.Stop(connection, exec);
                break;
            case NodeAppCommand.StopAll when connection is not null:
                var running = connection.Activity()?.Execs.Count ?? 0;
                if (running > 0 && await ShowDialog(NodeAppDialogs.StopAll(running, strings)) == NodeAppDialogResult.Accept)
                    await controller.StopAll(connection);
                break;
            case NodeAppCommand.OpenFiles when connection is not null:
                OpenFolder(connection.AgentsDirectory);
                break;
            case NodeAppCommand.DesktopControl:
                controller.SetDesktopControl(controller.DesktopControl != true);
                break;
            case NodeAppCommand.StartAtLogin:
                await ToggleLoginStartAsync();
                break;
            case NodeAppCommand.OpenLogs:
                OpenFolder(paths.Logs);
                break;
            case NodeAppCommand.CheckUpdates:
                var update = await controller.CheckForUpdates();
                if (await ShowDialog(update) == NodeAppDialogResult.Accept && controller.Update is not null)
                    Open(controller.DownloadUrl());
                break;
            case NodeAppCommand.Forget when connection is not null:
                await ForgetAsync(connection);
                break;
            case NodeAppCommand.About:
                Activate();
                NSApplication.SharedApplication.OrderFrontStandardAboutPanel(this);
                break;
            case NodeAppCommand.Uninstall:
                await UninstallAsync();
                break;
            case NodeAppCommand.Quit:
                var commands = controller.RunningCommands;
                if (commands == 0 || await ShowDialog(NodeAppDialogs.Quit(commands, strings)) == NodeAppDialogResult.Accept)
                    NSApplication.SharedApplication.Terminate(this);
                break;
        }
    }

    private async Task ToggleLoginStartAsync()
    {
        var enable = !controller.LoginStartEnabled();
        if (enable && launchAgent.Translocated)
        {
            await QuitTranslocatedAsync();
            return;
        }
        if (!controller.SetLoginStart(enable))
            await ShowDialog(NodeAppDialogs.Message(strings, strings[NodeAppText.LoginStartFailed], [], NodeAppDialogIcon.Warning));
    }

    // A translocated copy says to move the app and quits, however the message ends. It must not
    // keep running: moving its bundle to Applications while it runs crashes it the next time
    // it needs code macOS hasn't loaded yet (a reopen when the moved copy is opened, a menu).
    private async Task QuitTranslocatedAsync()
    {
        await ShowDialog(NodeAppMacDialogs.Translocated(strings));
        log.Write("translocated_quit");
        NSApplication.SharedApplication.Terminate(this);
    }

    private async Task ForgetAsync(NodeAppConnection connection)
    {
        var running = connection.Activity()?.Execs.Count ?? 0;
        switch (await ShowDialog(NodeAppDialogs.Forget(controller.StateOf(connection), running, strings)))
        {
            case NodeAppDialogResult.Accept:
                await controller.Forget(connection);
                break;
            case NodeAppDialogResult.Secondary when connection.NodesUrl is { } nodes:
                Open(nodes);
                break;
        }
    }

    // Uninstall Foxwarm Node… (design 5.2): drain like Quit, optionally remove the connection
    // and state, remove the LaunchAgent, move the bundle to the Trash and quit. Agent files
    // in ~/Foxwarm are kept.
    private async Task UninstallAsync()
    {
        var running = controller.RunningCommands;
        if (await ShowDialog(NodeAppMacDialogs.Uninstall(running, strings)) != NodeAppDialogResult.Accept)
            return;
        var states = controller.States;
        var removeConnection =
            states.Count > 0
            && await ShowDialog(NodeAppMacDialogs.UninstallRemoveConnection(states, strings)) == NodeAppDialogResult.Accept;
        if (terminating)
            return;
        terminating = true;
        RemoveStatusItem();
        await controller.Uninstall(removeConnection);
        var bundle = NSBundle.MainBundle.BundlePath;
        var recycled = await RecycleAsync(bundle);
        if (!recycled)
            await ShowDialog(NodeAppMacDialogs.UninstallFailed(bundle, strings));
        log.Write("uninstalled", "recycled=" + (recycled ? "true" : "false"));
        log.Dispose();
        if (removeConnection)
            TryDelete(paths.Logs);
        try
        {
            // Last: when launchd started this process, booting its job out ends it.
            launchAgent.Remove();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        Environment.Exit(0);
    }

    private static Task<bool> RecycleAsync(string bundle)
    {
        var done = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        NSWorkspace.SharedWorkspace.RecycleUrls(
            NSArray.FromNSObjects(NSUrl.FromFilename(bundle)),
            (moved, error) => done.TrySetResult(error is null && moved is { Count: > 0 })
        );
        return done.Task;
    }

    private static void TryDelete(string directory)
    {
        try
        {
            if (Directory.Exists(directory))
                Directory.Delete(directory, recursive: true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    private static string? ClipboardText() =>
        NSPasteboard.GeneralPasteboard.GetStringForType(NSPasteboardType.String.GetConstant()!);

    private void OpenFolder(string directory)
    {
        try
        {
            Directory.CreateDirectory(directory);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            log.Write("open_failed", error.GetType().Name);
        }
        if (!NSWorkspace.SharedWorkspace.OpenUrl(NSUrl.FromFilename(directory)))
            _ = ShowDialog(NodeAppDialogs.Message(strings, strings[NodeAppText.OpenFailed], [], NodeAppDialogIcon.Warning));
    }

    private void Open(string url)
    {
        if (NSUrl.FromString(url) is not { } target || !NSWorkspace.SharedWorkspace.OpenUrl(target))
            _ = ShowDialog(NodeAppDialogs.Message(strings, strings[NodeAppText.OpenFailed], [], NodeAppDialogIcon.Warning));
    }
}
