using System.Collections.Concurrent;
using System.Net.NetworkInformation;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Foxwarm.WindowsShell;

namespace Foxwarm.NodeApp;

// The Windows host: a hidden top-level window owns the message loop (a message-only window
// would not receive the TaskbarCreated, WM_SETTINGCHANGE and power broadcasts), the
// notification-area icon, the menu and the TaskDialogs, over the shared controller.
internal sealed class NodeAppHost
{
    // Above the tray's callback message (WM_APP + 1).
    private const uint WM_RUN = Native.WM_APP + 0x100;
    private const string WindowClassName = "Foxwarm.NodeApp";

    private static NodeAppHost? current;

    private readonly StartRequest start;
    private readonly WaitHandle exitRequests;
    private readonly ConcurrentQueue<Action> posted = new();
    private readonly CancellationTokenSource stop = new();
    private readonly NodeAppPaths paths;
    private readonly NodeAppStrings strings;
    private readonly NodeAppLog log;
    private readonly WindowsEnvironment environment = new();
    private readonly NodeAppController controller;
    private nint window;
    private uint taskbarCreated;
    private WindowsTrayIcon? tray;
    private TrayIcons? icons;
    private bool refreshPending;
    private int modal;
    private bool exiting;
    private int exitCode;

    internal NodeAppHost(StartRequest start, WaitHandle exitRequests)
    {
        this.start = start;
        this.exitRequests = exitRequests;
        paths = NodeAppPaths.ForCurrentUser();
        strings = NodeAppStrings.ForUiLanguages([Native.UiLanguage()]);
        Directory.CreateDirectory(paths.Logs);
        log = new NodeAppLog(paths.Logs);
        controller = new NodeAppController(
            new NodeAppOptions(
                paths,
                "credential.bin",
                file => new DpapiCredentialStore(file),
                new WindowsLoginStart(),
                NodeAppPlatform.Windows,
                strings,
                log
            )
            {
                BaseEnvironment = () => environment.Current,
                Changed = () => Post(RequestRefresh),
                Notify = notice => Post(() => tray?.Notify(notice.Title, notice.Text, WindowsTrayIcon.BalloonWarning)),
                Updates = new NodeAppUpdateFeed(NodeAppPlatform.Windows, NodeAppVersion.Current),
                Desktop = new WindowsDesktop(Post),
            }
        );
    }

    internal unsafe int Run()
    {
        current = this;
        AppDomain.CurrentDomain.UnhandledException += (_, args) =>
            log.Write("crash", args.ExceptionObject.GetType().Name + " " + (args.ExceptionObject as Exception)?.StackTrace?.ReplaceLineEndings(" | "));
        log.Write("start", (start.Background ? "background " : "") + (start.Url is null ? "" : "url ") + NodeAppVersion.Current.Version + "+" + NodeAppVersion.Current.Build);
        CreateWindow();
        SynchronizationContext.SetSynchronizationContext(new HostContext(this));
        taskbarCreated = WindowsTrayIcon.TaskbarCreatedMessage();
        icons = new TrayIcons(Path.Combine(AppContext.BaseDirectory, "FoxwarmNode.ico"));
        tray = new WindowsTrayIcon(window, 1, icons.Get(NodeAppIcon.Dimmed, false), strings[NodeAppText.AppName], required: false);
        if (!tray.Added)
            log.Write("tray_unavailable");
        ThreadPool.RegisterWaitForSingleObject(exitRequests, (_, _) => Post(() => Exit(confirm: false)), null, Timeout.Infinite, executeOnlyOnce: true);
        _ = InstancePipe.Serve(Program.Instance.Name(), message => Post(() => Received(message)), log, stop.Token);
        NetworkChange.NetworkAddressChanged += (_, _) => Post(controller.NetworkChanged);
        new WindowsCrashRestart(log).Register();
        Post(() => _ = Started());
        Native.Message message;
        while (Native.GetMessage(&message, 0, 0, 0) > 0)
        {
            Native.TranslateMessage(&message);
            Native.DispatchMessage(&message);
        }
        tray?.Dispose();
        icons?.Dispose();
        log.Dispose();
        return exitCode;
    }

    private async Task Started()
    {
        await controller.Start();
        Refresh();
        if (start.Url is { } url)
            await Pair(url, pasted: false);
        else if (!start.Background)
            ShowRunning();
    }

    // A further start's request, from the pipe.
    private void Received(string message)
    {
        if (message.StartsWith("open-url ", StringComparison.Ordinal))
            _ = Pair(message["open-url ".Length..], pasted: false);
        else if (message == "show")
            ShowRunning();
    }

    private void ShowRunning() =>
        tray?.Notify(strings[NodeAppText.AppName], strings[NodeAppText.NoticeRunning] + "\n" + controller.StatusLine, WindowsTrayIcon.BalloonInfo);

    private unsafe void CreateWindow()
    {
        var instance = Native.GetModuleHandle(0);
        fixed (char* name = WindowClassName)
        {
            var windowClass = new Native.WindowClass
            {
                Size = (uint)sizeof(Native.WindowClass),
                Procedure = &WindowProcedure,
                Instance = instance,
                ClassName = name,
            };
            if (Native.RegisterClassEx(&windowClass) == 0)
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastPInvokeError());
        }
        // WS_EX_TOOLWINDOW, WS_POPUP; never shown.
        window = Native.CreateWindowEx(0x80, WindowClassName, "Foxwarm Node", 0x80000000, 0, 0, 0, 0, 0, 0, instance, 0);
        if (window == 0)
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastPInvokeError());
    }

    // Runs an action on the UI thread.
    internal void Post(Action action)
    {
        posted.Enqueue(action);
        Native.PostMessage(window, WM_RUN, 0, 0);
    }

    [UnmanagedCallersOnly]
    private static nint WindowProcedure(nint window, uint message, nuint wParam, nint lParam)
    {
        try
        {
            if (current is { } host && host.window == window)
                return host.Handle(message, wParam, lParam);
        }
        catch (Exception error)
        {
            current?.log.Write("window_error", error.GetType().Name);
        }
        return Native.DefWindowProc(window, message, wParam, lParam);
    }

    private unsafe nint Handle(uint message, nuint wParam, nint lParam)
    {
        if (message == taskbarCreated && taskbarCreated != 0)
        {
            tray?.Restore();
            Refresh();
            return 0;
        }
        switch (message)
        {
            case WM_RUN:
                while (posted.TryDequeue(out var action))
                    action();
                return 0;
            case WindowsTrayIcon.CallbackMessage:
                if ((uint)lParam is Native.WM_LBUTTONUP or Native.WM_RBUTTONUP)
                    _ = ShowMenu();
                return 0;
            case Native.WM_SETTINGCHANGE:
                if (lParam != 0 && new string((char*)lParam) == "Environment")
                {
                    environment.Refresh();
                    log.Write("environment_refreshed");
                }
                break;
            case Native.WM_POWERBROADCAST:
                if (wParam is Native.PBT_APMRESUMEAUTOMATIC or Native.PBT_APMRESUMESUSPEND)
                    controller.NetworkChanged();
                return 1;
            case Native.WM_DISPLAYCHANGE or Native.WM_DPICHANGED:
                Refresh();
                break;
            case Native.WM_QUERYENDSESSION:
                // Never veto Windows shutdown.
                return 1;
            case Native.WM_ENDSESSION:
                if (wParam != 0)
                {
                    // Windows ends the process soon after this returns.
                    log.Write("session_ending");
                    Task.Run(controller.Quit).Wait(TimeSpan.FromSeconds(5));
                }
                return 0;
            case Native.WM_DESTROY:
                Native.PostQuitMessage(0);
                return 0;
        }
        return Native.DefWindowProc(window, message, wParam, lParam);
    }

    private void RequestRefresh()
    {
        if (refreshPending)
            return;
        refreshPending = true;
        Post(Refresh);
    }

    private void Refresh()
    {
        refreshPending = false;
        if (tray is null || icons is null)
            return;
        tray.Update(icons.Get(controller.Icon, controller.Active), controller.Tooltip);
    }

    // The menu, rebuilt each time it opens.
    private async Task ShowMenu()
    {
        if (modal > 0 || exiting)
            return;
        var model = controller.Menu();
        var commands = new Dictionary<uint, NodeAppMenuItem>();
        var items = Convert(model, commands);
        var chosen = WindowsPopupMenu.Show(window, items);
        if (chosen != 0 && commands.TryGetValue(chosen, out var item))
            await Run(item);
    }

    private static List<WindowsMenuItem> Convert(IReadOnlyList<NodeAppMenuItem> model, Dictionary<uint, NodeAppMenuItem> commands)
    {
        var items = new List<WindowsMenuItem>();
        foreach (var item in model)
        {
            switch (item.Kind)
            {
                case NodeAppMenuItemKind.Separator:
                    items.Add(WindowsMenuItem.Line);
                    break;
                case NodeAppMenuItemKind.Text:
                    items.Add(new WindowsMenuItem(0, (item.Indented ? "    " : "") + item.Text) { Disabled = true });
                    break;
                case NodeAppMenuItemKind.Submenu:
                    items.Add(new WindowsMenuItem(0, (item.Indented ? "    " : "") + item.Text) { Children = Convert(item.Children, commands) });
                    break;
                default:
                    var id = (uint)(commands.Count + 1);
                    commands[id] = item;
                    items.Add(new WindowsMenuItem(id, item.Text) { Checked = item.Checked });
                    break;
            }
        }
        return items;
    }

    private NodeAppDialogResult Show(NodeAppDialog dialog)
    {
        modal++;
        try
        {
            return WindowsDialog.Show(dialog);
        }
        finally
        {
            modal--;
        }
    }

    private async Task Run(NodeAppMenuItem item)
    {
        // The connection an item is for; null for the app's items, or when it was forgotten.
        var connection = controller.Connection(item.Connection);
        try
        {
            switch (item.Command)
            {
                case NodeAppCommand.PastePairingCode:
                    await Pair(WindowsClipboard.Text(window), pasted: true);
                    break;
                case NodeAppCommand.HowToConnect:
                    Open(controller.GuideUrl);
                    break;
                case NodeAppCommand.RetryNow when connection is not null:
                    await controller.RetryNow(connection);
                    break;
                case NodeAppCommand.ReconnectHere when connection is not null:
                    controller.ReconnectHere(connection);
                    break;
                case NodeAppCommand.Pause when connection is not null:
                    await controller.Pause(connection);
                    break;
                case NodeAppCommand.Resume when connection is not null:
                    environment.Refresh();
                    await controller.Resume(connection);
                    break;
                case NodeAppCommand.PauseAll:
                    await controller.PauseAll();
                    break;
                case NodeAppCommand.ResumeAll:
                    environment.Refresh();
                    await controller.ResumeAll();
                    break;
                case NodeAppCommand.OpenFoxwarm:
                    if (connection?.NodesUrl is { } nodes)
                        Open(nodes);
                    break;
                case NodeAppCommand.DownloadUpdate:
                    Open(controller.DownloadUrl(connection));
                    break;
                case NodeAppCommand.StopCommand when item.Exec is { } exec && connection is not null:
                    if (Show(NodeAppDialogs.StopCommand(exec, strings, DateTimeOffset.UtcNow)) == NodeAppDialogResult.Accept)
                        await controller.Stop(connection, exec);
                    break;
                case NodeAppCommand.StopAll when connection is not null:
                    var count = connection.Activity()?.Execs.Count ?? 0;
                    if (count > 0 && Show(NodeAppDialogs.StopAll(count, strings)) == NodeAppDialogResult.Accept)
                        await controller.StopAll(connection);
                    break;
                case NodeAppCommand.OpenFiles when connection is not null:
                    Directory.CreateDirectory(connection.AgentsDirectory);
                    Open(connection.AgentsDirectory);
                    break;
                case NodeAppCommand.OpenLogs:
                    Directory.CreateDirectory(paths.Logs);
                    Open(paths.Logs);
                    break;
                case NodeAppCommand.DesktopControl:
                    if (item.Sharing is { } sharing)
                        await sharing.Menu.Run(sharing.Item, items => WindowsSharing.Choose(window, items),
                            prompt => Task.FromResult(Show(NodeAppDialogs.Sharing(prompt)) == NodeAppDialogResult.Accept));
                    break;
                case NodeAppCommand.StartAtLogin:
                    if (!controller.SetLoginStart(!controller.LoginStartEnabled()))
                        Show(NodeAppDialogs.Message(strings, strings[NodeAppText.LoginStartFailed], [], NodeAppDialogIcon.Error));
                    break;
                case NodeAppCommand.CheckUpdates:
                    if (Show(await controller.CheckForUpdates()) == NodeAppDialogResult.Accept && controller.Update is not null)
                        Open(controller.DownloadUrl());
                    break;
                case NodeAppCommand.Forget when connection is not null:
                    var answer = Show(NodeAppDialogs.Forget(controller.StateOf(connection), connection.Activity()?.Execs.Count ?? 0, strings));
                    if (answer == NodeAppDialogResult.Accept)
                        await controller.Forget(connection);
                    else if (answer == NodeAppDialogResult.Secondary && connection.NodesUrl is { } url)
                        Open(url);
                    break;
                case NodeAppCommand.Quit:
                    Exit(confirm: true);
                    break;
            }
        }
        catch (Exception error)
        {
            log.Write("command_failed", item.Command + " " + error.GetType().Name);
        }
        Refresh();
    }

    // A pairing link or pasted code: the shared confirmation, then the pairing.
    private async Task Pair(string? text, bool pasted)
    {
        var request = controller.BeginPairing(text, pasted);
        if (request is null)
            return;
        var answer = Show(request.Dialog);
        var outcome = await controller.CompletePairing(request, answer);
        if (outcome.Message is { } message)
            Show(message);
        if (outcome.Applied && pasted && text is not null)
            WindowsClipboard.ClearIf(window, text);
        Refresh();
    }

    private void Open(string target)
    {
        if (!Native.Open(target))
            Show(NodeAppDialogs.Message(strings, strings[NodeAppText.OpenFailed], [], NodeAppDialogIcon.Error));
    }

    // Quit from the menu asks first while commands run; the installer's exit request doesn't.
    private void Exit(bool confirm)
    {
        if (exiting)
            return;
        if (confirm && controller.RunningCommands is > 0 and var running)
            if (Show(NodeAppDialogs.Quit(running, strings)) != NodeAppDialogResult.Accept)
                return;
        exiting = true;
        log.Write("exit", confirm ? "menu" : "request");
        _ = Task.Run(async () =>
        {
            try
            {
                await controller.DisposeAsync();
            }
            catch (Exception error)
            {
                log.Write("quit_failed", error.GetType().Name);
                exitCode = 1;
            }
            stop.Cancel();
            Post(() => Native.DestroyWindow(window));
        });
    }

    private sealed class HostContext(NodeAppHost host) : SynchronizationContext
    {
        public override void Post(SendOrPostCallback callback, object? state) =>
            host.Post(() => callback(state));

        public override SynchronizationContext CreateCopy() => this;
    }
}
