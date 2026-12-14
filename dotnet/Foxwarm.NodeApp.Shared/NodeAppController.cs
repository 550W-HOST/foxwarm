using Foxwarm.CliNode;
using Foxwarm.DesktopControl;

namespace Foxwarm.NodeApp;

// What a host supplies to the controller: its paths, credential store and platform services,
// and the callbacks through which it learns about changes. Callbacks run on any thread; the
// host marshals them to its UI thread.
internal sealed record NodeAppOptions(
    NodeAppPaths Paths,
    INodeCredentialStore Credentials,
    INodeAppLoginStart LoginStart,
    NodeAppPlatform Platform,
    NodeAppStrings Strings,
    NodeAppLog Log
)
{
    // The environment commands and terminals start from, read at each launch.
    internal Func<IReadOnlyDictionary<string, string>>? BaseEnvironment { get; init; }

    // State, activity or the available update changed: refresh the icon and tooltip.
    internal Action? Changed { get; init; }

    // A state that needs the user's action was entered (Removed, Elsewhere, Incompatible).
    internal Action<NodeAppNotice>? Notify { get; init; }

    internal NodeAppUpdateFeed? Updates { get; init; }

    // The platform's desktop driver; adds the desktop_* tools and the menu's Allow desktop
    // control toggle. Null on hosts without one.
    internal IDesktopDriver? Desktop { get; init; }
}

internal sealed record NodeAppNotice(string Title, string Text);

// The result of a pairing link or pasted code: either a confirmation (Pairing set) or a
// message. The host shows Dialog, then calls CompletePairing with the user's answer.
internal sealed record NodePairingRequest(NodeAppDialog Dialog)
{
    internal NodePairing? Pairing { get; init; }
    internal bool Pasted { get; init; }
}

// The app's behavior over the Node core, shared by the Windows and macOS hosts: it owns the
// one connection (credential, settings, NodeClient), maps core events to the app state,
// persists Pause, and carries out the menu's actions. Hosts own the UI, the instance lock and
// the platform services.
internal sealed class NodeAppController : IAsyncDisposable
{
    private readonly NodeAppOptions options;
    private readonly object gate = new();
    // Serializes the actions that start, pause or stop the client.
    private readonly SemaphoreSlim actions = new(1, 1);
    private readonly CancellationTokenSource lifetime = new();
    private NodeAppState state = NodeAppState.NotPaired;
    private NodeAppSettings settings = new();
    private ClientRun? run;
    private int generation;
    private bool confirming;
    // The stored credential's token, to recognize a link for the current connection.
    private string? storedToken;
    private bool quitting;
    private NodeAppRelease? update;
    private Task? updates;
    private readonly DesktopTools? desktop;

    private sealed record ClientRun(NodeClient Client, CancellationTokenSource Stop, Task Task, int Generation);

    internal NodeAppController(NodeAppOptions options)
    {
        this.options = options;
        if (options.Desktop is { } driver)
            desktop = new DesktopTools(driver);
    }

    // The desktop_* tools, when this host has a desktop driver.
    internal DesktopTools? Desktop => desktop;

    // Allow desktop control: whether the desktop_* tools work. Null without a desktop driver.
    internal bool? DesktopControl => desktop?.Enabled;

    // The menu's toggle. Turning it off stops a running desktop action; other tools and the
    // connection are unaffected. Persisted across restarts.
    internal void SetDesktopControl(bool enabled)
    {
        if (desktop is null)
            return;
        desktop.Enabled = enabled;
        lock (gate)
            SaveSettings(settings with { DesktopControl = enabled });
        options.Log.Write("desktop_control", enabled ? "on" : "off");
        Changed();
    }

    internal NodeAppStrings Strings => options.Strings;
    internal NodeAppPaths Paths => options.Paths;

    internal NodeAppState State
    {
        get
        {
            lock (gate)
                return state;
        }
    }

    internal bool Quitting
    {
        get
        {
            lock (gate)
                return quitting;
        }
    }

    // A newer release found by the update check, if any.
    internal NodeAppRelease? Update
    {
        get
        {
            lock (gate)
                return update;
        }
    }

    internal NodeActivity? Activity()
    {
        ClientRun? current;
        lock (gate)
            current = run;
        return current?.Client.Activity();
    }

    // Whether any call or command runs: the icon's activity dot.
    internal bool Active => Activity() is { } activity && (activity.Execs.Count > 0 || activity.Calls.Count > 0);

    // While a desktop_* call runs, the tooltip says so instead of the state line.
    internal string Tooltip =>
        Strings.Format(
            NodeAppText.Tooltip,
            ("state", DesktopInUse ? Strings[NodeAppText.TooltipDesktopInUse] : State.Line(Strings))
        );

    internal bool DesktopInUse =>
        desktop is not null
        && Activity() is { } activity
        && activity.Calls.Any(call => desktop.Handles(call.Tool));

    internal IReadOnlyList<NodeAppMenuItem> Menu(DateTimeOffset? now = null) =>
        NodeAppMenu.Build(
            State,
            Activity(),
            new NodeAppMenuOptions(NodeAppVersion.Current.Version)
            {
                StartAtLogin = LoginStartEnabled(),
                DesktopControl = DesktopControl,
                UpdateVersion = Update?.Version,
                MoreSubmenu = options.Platform == NodeAppPlatform.MacOS,
            },
            Strings,
            now ?? DateTimeOffset.UtcNow
        );

    internal string GuideUrl => NodeAppLinks.Guide(options.Platform, Strings.Language);

    internal string? NodesUrl => State.BaseUrl is { } baseUrl ? NodeAppLinks.Nodes(baseUrl) : null;

    // Download update: the newer release from the update check, or, when Main needs another
    // protocol, that protocol's channel.
    internal string DownloadUrl
    {
        get
        {
            var current = State;
            if (current.Status == NodeAppStatus.Incompatible)
                return NodeAppDownloads.IncompatibleUrl(options.Platform, current.MasterProtocol);
            if (Update?.File is { } file)
                return NodeAppDownloads.Base + file;
            return NodeAppDownloads.ChannelUrl(options.Platform, NodeClient.ProtocolMax);
        }
    }

    // Loads the settings and the credential and starts the connection (paused if Pause was on).
    internal async Task Start()
    {
        await actions.WaitAsync();
        try
        {
            options.Paths.Create();
            options.Log.Write("app_started", "version=" + NodeAppVersion.Current.LaunchVersion);
            settings = NodeAppSettings.Load(options.Paths.Settings);
            if (desktop is not null)
                desktop.Enabled = settings.DesktopControl;
            NodeCredential? credential = null;
            try
            {
                credential = await options.Credentials.Load();
            }
            catch (Exception error)
            {
                options.Log.Write("credential_unreadable", error.GetType().Name);
            }
            if (credential?.BaseUrl is not { } baseUrl)
            {
                if (settings.Connection is not null)
                    SaveSettings(settings with { Connection = null });
                SetState(NodeAppState.NotPaired);
            }
            else
            {
                var paused = settings.Matches(baseUrl, credential.NodeId) && settings.Connection!.Paused;
                if (!settings.Matches(baseUrl, credential.NodeId))
                    SaveSettings(settings with { Connection = new(baseUrl, credential.NodeId) });
                lock (gate)
                    storedToken = credential.AuthToken;
                SetState(NodeAppState.For(paused ? NodeAppStatus.Paused : NodeAppStatus.Connecting, baseUrl, credential.NodeId));
                await StartClient(credential, paused);
            }
        }
        finally
        {
            actions.Release();
        }
        if (options.Updates is not null && NodeAppVersion.Current.Build > 0)
            updates = CheckDaily(lifetime.Token);
    }

    // A pairing link (from the URL handler) or pasted text. Null when it is dropped: another
    // confirmation is open or the app is quitting. Otherwise the host shows the dialog and
    // then calls CompletePairing.
    internal NodePairingRequest? BeginPairing(string? text, bool pasted)
    {
        lock (gate)
        {
            if (quitting || confirming)
                return null;
            confirming = true;
        }
        var current = State;
        if (pasted && string.IsNullOrWhiteSpace(text))
            return new(NodeAppDialogs.ClipboardEmpty(Strings)) { Pasted = true };
        var parsed = NodePairingLink.Parse(text);
        options.Log.Write("pairing_link", parsed.Pairing is null ? "result=" + parsed.Error : "result=valid");
        if (parsed.Pairing is not { } pairing)
            return new(NodeAppDialogs.PairingFailed(parsed.Error!.Value, Strings)) { Pasted = pasted };
        if (current.Paired && pairing.SameNode(current.BaseUrl, current.NodeId) && StoredToken == pairing.AuthToken)
            return new(NodeAppDialogs.AlreadyConnected(current, Strings)) { Pasted = pasted };
        return new(NodeAppDialogs.Pairing(pairing, current, Strings)) { Pairing = pairing, Pasted = pasted };
    }

    // Ends the open pairing dialog. On Connect, stores the credential and connects, replacing
    // the current connection. Returns whether a new pairing was applied.
    internal async Task<bool> CompletePairing(NodePairingRequest request, NodeAppDialogResult result)
    {
        try
        {
            if (request.Pairing is not { } pairing || result != NodeAppDialogResult.Accept || Quitting)
            {
                if (request.Pairing is not null)
                    options.Log.Write("pairing_cancelled");
                return false;
            }
            await actions.WaitAsync();
            try
            {
                if (Quitting)
                    return false;
                var replaced = State.Paired;
                await StopClient(pause: true);
                if (replaced)
                    ForgetTrigger();
                var credential = new NodeCredential(pairing.NodeId, pairing.AuthToken)
                {
                    BaseUrl = pairing.BaseUrl,
                    PairedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                };
                await options.Credentials.Save(credential);
                lock (gate)
                    storedToken = credential.AuthToken;
                SaveSettings(settings with { Connection = new(pairing.BaseUrl, pairing.NodeId) });
                options.Log.Write("paired", "node=" + pairing.NodeId + " replaced=" + (replaced ? "true" : "false"));
                SetState(NodeAppState.For(NodeAppStatus.Connecting, pairing.BaseUrl, pairing.NodeId));
                await StartClient(credential, paused: false);
                return true;
            }
            finally
            {
                actions.Release();
            }
        }
        finally
        {
            lock (gate)
                confirming = false;
        }
    }

    internal async Task Pause()
    {
        await actions.WaitAsync();
        try
        {
            var current = State;
            if (current.Status is not (NodeAppStatus.Connected or NodeAppStatus.Connecting) || RunOf() is not { } client)
                return;
            SavePaused(true);
            options.Log.Write("pause");
            await client.Client.Pause();
        }
        finally
        {
            actions.Release();
        }
    }

    internal async Task Resume()
    {
        await actions.WaitAsync();
        try
        {
            if (State.Status != NodeAppStatus.Paused)
                return;
            SavePaused(false);
            options.Log.Write("resume");
            if (RunOf() is { } client && !client.Task.IsCompleted)
                client.Client.Resume();
            else if (await LoadCredential() is { } credential)
            {
                SetState(State with { Status = NodeAppStatus.Connecting, Failures = 0, LastFailure = null });
                await StartClient(credential, paused: false);
            }
        }
        finally
        {
            actions.Release();
        }
    }

    // Retry now (Connecting): an immediate attempt.
    internal void RetryNow() => RunOf()?.Client.Kick();

    // Reconnect here (In use elsewhere): takes the connection back.
    internal void ReconnectHere()
    {
        lock (gate)
        {
            if (state.Status != NodeAppStatus.Elsewhere)
                return;
            state = state with { Status = NodeAppStatus.Connecting, Failures = 0, LastFailure = null };
        }
        options.Log.Write("reconnect_here");
        Changed();
        RunOf()?.Client.Kick();
    }

    // Wake from sleep and network changes start an attempt now while connecting or removed.
    // They never displace a connection in use on another computer.
    internal void NetworkChanged()
    {
        if (State.Status is NodeAppStatus.Connecting or NodeAppStatus.Removed)
            RunOf()?.Client.Kick();
    }

    internal async Task<string> Stop(NodeExecActivity exec)
    {
        if (RunOf() is not { } current)
            return "not-found";
        var outcome = await current.Client.StopLocally(exec);
        options.Log.Write("local_stop", "exec=" + exec.ExecId + " outcome=" + outcome);
        return outcome;
    }

    internal async Task StopAll()
    {
        if (Activity() is not { } activity)
            return;
        foreach (var exec in activity.Execs)
            await Stop(exec);
    }

    // Forget this connection: Pause's drain and close, then delete the credential, the
    // trigger token and the connection settings. Agent files stay; the Node stays on the
    // server, offline.
    internal async Task Forget()
    {
        await actions.WaitAsync();
        try
        {
            if (!State.Paired)
                return;
            await StopClient(pause: true);
            await options.Credentials.Delete();
            lock (gate)
                storedToken = null;
            ForgetTrigger();
            SaveSettings(settings with { Connection = null });
            options.Log.Write("forgotten");
            SetState(NodeAppState.NotPaired);
        }
        finally
        {
            actions.Release();
        }
    }

    internal bool LoginStartEnabled()
    {
        try
        {
            return options.LoginStart.IsEnabled;
        }
        catch (Exception error)
        {
            options.Log.Write("login_start_unreadable", error.GetType().Name);
            return false;
        }
    }

    // Returns false when the change failed; the host shows LoginStartFailed.
    internal bool SetLoginStart(bool enabled)
    {
        try
        {
            options.LoginStart.SetEnabled(enabled);
            options.Log.Write("login_start", enabled ? "on" : "off");
            Changed();
            return true;
        }
        catch (Exception error)
        {
            options.Log.Write("login_start_failed", error.GetType().Name);
            return false;
        }
    }

    // Check for updates from the menu: the dialog to show.
    internal async Task<NodeAppDialog> CheckForUpdates(CancellationToken cancellation = default)
    {
        if (options.Updates is null)
            return NodeAppDialogs.UpdateFailed(Strings);
        var release = await options.Updates.Latest(cancellation);
        if (release is null)
            return NodeAppDialogs.UpdateFailed(Strings);
        RecordRelease(release);
        return release.Build > NodeAppVersion.Current.Build
            ? NodeAppDialogs.UpdateAvailable(release.Version, Strings)
            : NodeAppDialogs.UpToDate(Strings);
    }

    // Quit: the CLI's normal shutdown (exec observers and persistence drain; detached
    // commands keep running), then the connection closes. Pause state is kept as it is.
    internal async Task Quit()
    {
        lock (gate)
            quitting = true;
        lifetime.Cancel();
        await actions.WaitAsync();
        try
        {
            options.Log.Write("quit");
            await StopClient(pause: false);
        }
        finally
        {
            actions.Release();
        }
    }

    // Uninstall (macOS, design 5.2): Quit's drain, then, when the user chose to remove the
    // connection, the credential and the whole state directory (settings, trigger token, PTY
    // and external-owner exec state). Agent files are kept. The host removes the LaunchAgent,
    // the logs and the bundle afterwards.
    internal async Task Uninstall(bool removeConnection)
    {
        await Quit();
        options.Log.Write("uninstall", removeConnection ? "remove_connection=true" : "remove_connection=false");
        if (!removeConnection)
            return;
        try
        {
            await options.Credentials.Delete();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            options.Log.Write("credential_undeletable", error.GetType().Name);
        }
        lock (gate)
            storedToken = null;
        try
        {
            if (Directory.Exists(options.Paths.State))
                Directory.Delete(options.Paths.State, recursive: true);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            options.Log.Write("state_undeletable", error.GetType().Name);
        }
    }

    public async ValueTask DisposeAsync()
    {
        await Quit();
        if (updates is not null)
            await updates.ContinueWith(_ => { }, TaskScheduler.Default);
        lifetime.Dispose();
    }

    private async Task StartClient(NodeCredential credential, bool paused)
    {
        int current;
        lock (gate)
            current = ++generation;
        var backoff = NodeReconnect.Backoff();
        var client = new NodeClient(
            new NodeClientOptions(
                credential.BaseUrl!,
                null,
                null,
                null,
                null,
                LocalTrigger: true,
                OnStatus: (status, detail) => options.Log.Write(status, Bounded(detail))
            )
            {
                CredentialStore = options.Credentials,
                LaunchFacts = new NodeLaunchFacts("app")
                {
                    StateDir = options.Paths.State,
                    Version = NodeAppVersion.Current.LaunchVersion,
                },
                OnConnectionState = change => Apply(current, change),
                ReconnectDelay = context => ReconnectDelay(context, backoff),
                BaseEnvironment = options.BaseEnvironment,
                HostTools = desktop,
                OnActivityChanged = () =>
                {
                    if (Volatile.Read(ref generation) == current)
                        Changed();
                },
            },
            new NodePaths(options.Paths.Startup, options.Paths.Agents, options.Paths.State)
        );
        if (paused)
            await client.Pause();
        var stop = new CancellationTokenSource();
        var task = Task.Run(async () =>
        {
            try
            {
                await client.Run(stop.Token);
                options.Log.Write("client_stopped");
            }
            catch (Exception error)
            {
                options.Log.Write("client_failed", error.GetType().Name);
            }
        });
        lock (gate)
            run = new ClientRun(client, stop, task, current);
    }

    // Stops the client: with pause, first Pause's drain and close, so foreground execs end
    // in the background and Main sees a normal close.
    private async Task StopClient(bool pause)
    {
        ClientRun? current;
        lock (gate)
        {
            current = run;
            run = null;
            generation++;
        }
        if (current is null)
            return;
        if (pause && !current.Task.IsCompleted)
            await current.Client.Pause();
        current.Stop.Cancel();
        await current.Task;
        current.Stop.Dispose();
    }

    private TimeSpan ReconnectDelay(NodeReconnectContext context, Func<NodeReconnectContext, TimeSpan> backoff) =>
        context.Reason switch
        {
            NodeConnectionState.CredentialsRejected
            or NodeConnectionState.CredentialsRemoved
            or NodeConnectionState.CredentialsReplaced
            or NodeConnectionState.Renamed => TimeSpan.FromMinutes(10),
            // Two computers with one credential would otherwise displace each other forever.
            NodeConnectionState.ConnectionReplaced => Timeout.InfiniteTimeSpan,
            _ => backoff(context),
        };

    private void Apply(int source, NodeConnectionEvent change)
    {
        NodeAppState before;
        NodeAppState after;
        bool applyDefault = false;
        lock (gate)
        {
            if (source != generation)
                return;
            before = state;
            after = state.Apply(change);
            state = after;
            if (change.State == NodeConnectionState.Registered && !settings.LoginStartDefaulted)
                applyDefault = true;
        }
        if (before.Status != after.Status)
            options.Log.Write("state", after.Status.ToString());
        if (applyDefault)
            ApplyLoginStartDefault();
        if (after.NeedsAttention && before.Status != after.Status)
            options.Notify?.Invoke(new(Strings[NodeAppText.AppName], after.Line(Strings)));
        if (before != after)
            Changed();
    }

    private void ApplyLoginStartDefault()
    {
        try
        {
            options.LoginStart.ApplyDefault();
        }
        catch (Exception error)
        {
            options.Log.Write("login_start_failed", error.GetType().Name);
        }
        lock (gate)
            SaveSettings(settings with { LoginStartDefaulted = true });
    }

    private async Task CheckDaily(CancellationToken cancellation)
    {
        try
        {
            while (!cancellation.IsCancellationRequested)
            {
                var last = settings.UpdateCheckedAt is { } at ? DateTimeOffset.FromUnixTimeMilliseconds(at) : DateTimeOffset.MinValue;
                var due = last + TimeSpan.FromDays(1) - DateTimeOffset.UtcNow;
                if (due > TimeSpan.Zero)
                    await Task.Delay(due < TimeSpan.FromHours(1) ? due : TimeSpan.FromHours(1), cancellation);
                else
                {
                    if (await options.Updates!.Latest(cancellation) is { } release)
                        RecordRelease(release);
                    lock (gate)
                        SaveSettings(settings with { UpdateCheckedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
                }
            }
        }
        catch (OperationCanceledException) { }
    }

    private void RecordRelease(NodeAppRelease release)
    {
        var newer = release.Build > NodeAppVersion.Current.Build ? release : null;
        bool changed;
        lock (gate)
        {
            changed = update != newer;
            update = newer;
        }
        if (changed)
            Changed();
    }

    private async Task<NodeCredential?> LoadCredential()
    {
        try
        {
            return await options.Credentials.Load() is { BaseUrl: not null } credential ? credential : null;
        }
        catch (Exception error)
        {
            options.Log.Write("credential_unreadable", error.GetType().Name);
            return null;
        }
    }

    private string? StoredToken
    {
        get
        {
            lock (gate)
                return storedToken;
        }
    }

    private ClientRun? RunOf()
    {
        lock (gate)
            return run;
    }

    private void SetState(NodeAppState next)
    {
        lock (gate)
            state = next;
        Changed();
    }

    private void SavePaused(bool paused)
    {
        lock (gate)
            if (settings.Connection is { } connection)
                SaveSettings(settings with { Connection = connection with { Paused = paused } });
    }

    private void SaveSettings(NodeAppSettings next)
    {
        lock (gate)
        {
            settings = next;
            try
            {
                next.Save(options.Paths.Settings);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                options.Log.Write("settings_unwritable", error.GetType().Name);
            }
        }
    }

    // The loopback trigger's token and metadata belong to the connection.
    private void ForgetTrigger()
    {
        foreach (var name in new[] { "node_local_trigger_token", "node_local_trigger.json" })
            try
            {
                File.Delete(Path.Combine(options.Paths.State, name));
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    private void Changed()
    {
        try
        {
            options.Changed?.Invoke();
        }
        catch (Exception error)
        {
            options.Log.Write("changed_observer", error.GetType().Name);
        }
    }

    private static string Bounded(string detail) => detail.Length <= 300 ? detail : detail[..300] + "…";
}
