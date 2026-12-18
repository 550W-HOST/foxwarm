using Foxwarm.CliNode;
using Foxwarm.DesktopControl;

namespace Foxwarm.NodeApp;

// What a host supplies to the controller: its paths, credential stores and platform services,
// and the callbacks through which it learns about changes. Callbacks run on any thread; the
// host marshals them to its UI thread.
internal sealed record NodeAppOptions(
    NodeAppPaths Paths,
    // The credential file's name in a connection's state directory, and the store for such a
    // file (DPAPI `credential.bin` on Windows, the owner-only `credential.json` on macOS).
    string CredentialFileName,
    Func<string, INodeCredentialStore> Credentials,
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

    // Start reads a credential up to three times this far apart before it shows the
    // connection as unreadable.
    internal TimeSpan CredentialRetryDelay { get; init; } = TimeSpan.FromMilliseconds(500);
}

internal sealed record NodeAppNotice(string Title, string Text);

// CompletePairing's result: whether a pairing was applied, and the message to show when it
// couldn't be saved.
internal sealed record NodePairingOutcome(bool Applied, NodeAppDialog? Message = null);

// The result of a pairing link or pasted code: either a confirmation (Pairing set) or a
// message. The host shows Dialog, then calls CompletePairing with the user's answer.
internal sealed record NodePairingRequest(NodeAppDialog Dialog)
{
    internal NodePairing? Pairing { get; init; }
    internal bool Pasted { get; init; }
    // The connection to the same server that the pairing replaces; null adds one.
    internal NodeAppConnection? Replaces { get; init; }
}

// The app's behavior over the Node core, shared by the Windows and macOS hosts: it owns the
// connections (decision D-node-app-connections), the settings file, the desktop tools and the
// app-wide items (Start at login, updates, Quit), aggregates the connections' states for the
// icon, and carries out the menu's actions. Hosts own the UI, the instance lock and the
// platform services.
internal sealed class NodeAppController : IAsyncDisposable
{
    private readonly NodeAppOptions options;
    // Serializes the actions that start, pause or stop clients.
    private readonly SemaphoreSlim actions = new(1, 1);
    private readonly CancellationTokenSource lifetime = new();
    private readonly List<NodeAppConnection> connections = [];
    private NodeAppSettings settings = new();
    private bool confirming;
    private bool quitting;
    private NodeAppRelease? update;
    private Task? updates;
    private readonly DesktopTools? desktop;

    internal NodeAppController(NodeAppOptions options)
    {
        this.options = options;
        if (options.Desktop is { } driver)
            desktop = new DesktopTools(driver);
    }

    // Guards the controller's and the connections' state.
    internal object Gate { get; } = new();

    internal NodeAppOptions Options => options;
    internal NodeAppLog Log => options.Log;

    // The desktop_* tools, when this host has a desktop driver. Connections use scopes of it.
    internal DesktopTools? Desktop => desktop;

    // Allow desktop control: whether the desktop_* tools work. Null without a desktop driver.
    internal bool? DesktopControl => desktop?.Enabled;

    // The menu's toggle, for every connection. Turning it off stops a running desktop action;
    // other tools and the connections are unaffected. Persisted across restarts.
    internal void SetDesktopControl(bool enabled)
    {
        if (desktop is null)
            return;
        desktop.Enabled = enabled;
        lock (Gate)
            SaveSettings(settings with { DesktopControl = enabled });
        options.Log.Write("desktop_control", enabled ? "on" : "off");
        OnChanged();
    }

    internal NodeAppStrings Strings => options.Strings;
    internal NodeAppPaths Paths => options.Paths;

    // The connections in the order they were paired.
    internal IReadOnlyList<NodeAppConnection> Connections
    {
        get
        {
            lock (Gate)
                return connections.ToArray();
        }
    }

    internal NodeAppConnection? Connection(string? id)
    {
        lock (Gate)
            return connections.FirstOrDefault(connection => connection.Id == id);
    }

    internal bool Paired => Connections.Count > 0;

    internal bool Quitting
    {
        get
        {
            lock (Gate)
                return quitting;
        }
    }

    // A newer release found by the update check, if any.
    internal NodeAppRelease? Update
    {
        get
        {
            lock (Gate)
                return update;
        }
    }

    // Whether any call or command runs: the icon's activity dot.
    internal bool Active => Connections.Any(connection => connection.Active);

    // Commands running on all connections, for Quit's question.
    internal int RunningCommands => Connections.Sum(connection => connection.Activity()?.Execs.Count ?? 0);

    // The connections' states with the names menus and dialogs use for their servers.
    internal IReadOnlyList<NodeAppState> States => Named(Connections);

    // One connection's state with its name, for its dialogs.
    internal NodeAppState StateOf(NodeAppConnection connection)
    {
        var list = Connections;
        var named = Named(list);
        var index = list.ToList().IndexOf(connection);
        return index < 0 ? connection.State : named[index];
    }

    private static NodeAppState[] Named(IReadOnlyList<NodeAppConnection> list)
    {
        var states = list.Select(connection => connection.State).ToArray();
        var labels = NodeAppConnections.Labels(states.Select(state => state.BaseUrl).ToArray());
        return states.Select((state, index) => state with { Label = labels[index] }).ToArray();
    }

    // One icon for all connections: attention when any needs the user, paused when all are,
    // normal when any is connected, dimmed otherwise (not paired, or none connected yet).
    internal NodeAppIcon Icon => IconOf(States);

    internal static NodeAppIcon IconOf(IReadOnlyList<NodeAppState> states)
    {
        if (states.Count == 0)
            return NodeAppIcon.Dimmed;
        if (states.Any(state => state.NeedsAttention))
            return NodeAppIcon.Attention;
        if (states.All(state => state.Status == NodeAppStatus.Paused))
            return NodeAppIcon.Paused;
        return states.Any(state => state.Status == NodeAppStatus.Connected) ? NodeAppIcon.Normal : NodeAppIcon.Dimmed;
    }

    // The menu's first line: the one connection's state, or a summary of several.
    internal string StatusLine => NodeAppMenu.StatusLine(States, Strings);

    // While a desktop_* call runs, the tooltip says so instead of the status line.
    internal string Tooltip =>
        Strings.Format(NodeAppText.Tooltip, ("state", DesktopInUse ? Strings[NodeAppText.TooltipDesktopInUse] : StatusLine));

    internal bool DesktopInUse => Connections.Any(connection => connection.DesktopInUse);

    internal IReadOnlyList<NodeAppMenuItem> Menu(DateTimeOffset? now = null)
    {
        var list = Connections;
        var states = Named(list);
        return NodeAppMenu.Build(
            list.Select((connection, index) => new NodeAppMenuConnection(connection.Id, states[index], connection.Activity())).ToArray(),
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
    }

    internal string GuideUrl => NodeAppLinks.Guide(options.Platform, Strings.Language);

    // Download update: for a connection whose Main needs another protocol, that protocol's
    // channel; otherwise the newer release from the update check, or the current channel.
    internal string DownloadUrl(NodeAppConnection? connection = null)
    {
        if (connection?.State is { Status: NodeAppStatus.Incompatible } incompatible)
            return NodeAppDownloads.IncompatibleUrl(options.Platform, incompatible.MasterProtocol);
        if (Update?.File is { } file)
            return NodeAppDownloads.Base + file;
        return NodeAppDownloads.ChannelUrl(options.Platform, NodeClient.ProtocolMax);
    }

    // Loads the settings and the credentials and starts the connections (paused ones paused).
    internal async Task Start()
    {
        await actions.WaitAsync();
        try
        {
            options.Paths.Create();
            options.Log.Write("app_started", "version=" + NodeAppVersion.Current.LaunchVersion);
            var loaded = NodeAppSettings.Load(options.Paths.Settings);
            settings = loaded;
            if (desktop is not null)
                desktop.Enabled = settings.DesktopControl;
            var entries = settings.Connections.ToList();
            // A root credential without its entry (settings unreadable or lost) is still paired.
            if (entries.All(entry => !entry.Root))
                entries.Insert(0, new NodeAppConnectionSettings("", "") { Id = NodeAppConnectionSettings.RootId });
            var started = new List<(NodeAppConnection Connection, NodeCredential? Credential, bool Paused)>();
            var kept = new List<NodeAppConnectionSettings>();
            foreach (var entry in entries)
            {
                var file = Path.Combine(options.Paths.ConnectionState(entry), options.CredentialFileName);
                var (credential, missing) = await NodeAppConnection.ReadCredential(
                    options.Credentials(file),
                    file,
                    (kind, detail) => options.Log.Write(kind, (entry.Root ? "" : "connection=" + entry.Id + " ") + detail),
                    3,
                    options.CredentialRetryDelay
                );
                if (credential?.BaseUrl is not { } baseUrl)
                {
                    // Only a credential that is gone ends a listed connection. One that exists
                    // but can't be read keeps its entry and shows as unreadable.
                    if (missing || entry.BaseUrl.Length == 0 || kept.Any(other => NodeAppConnections.SameServer(other.BaseUrl, entry.BaseUrl)))
                        continue;
                    kept.Add(entry);
                    started.Add((new NodeAppConnection(this, entry, desktop?.Scope(), NodeAppStatus.Unreadable), null, entry.Paused));
                    continue;
                }
                // One server has one connection.
                if (kept.Any(other => NodeAppConnections.SameServer(other.BaseUrl, baseUrl)))
                    continue;
                // The credential decides: settings of another connection are replaced.
                var current = entry.Matches(baseUrl, credential.NodeId)
                    ? entry
                    : entry with { BaseUrl = baseUrl, NodeId = credential.NodeId, Paused = false };
                kept.Add(current);
                var connection = new NodeAppConnection(this, current, desktop?.Scope()) { StoredToken = credential.AuthToken };
                started.Add((connection, credential, current.Paused));
            }
            if (!kept.SequenceEqual(settings.Connections))
                SaveSettings(settings with { Connections = kept });
            lock (Gate)
                connections.AddRange(started.Select(item => item.Connection));
            OnChanged();
            foreach (var (connection, credential, paused) in started)
                if (credential is not null)
                    await connection.StartClient(credential, paused);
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
    // then calls CompletePairing. A link for a server already connected replaces that
    // connection; a link for another server adds one, up to MaxConnections.
    internal NodePairingRequest? BeginPairing(string? text, bool pasted)
    {
        lock (Gate)
        {
            if (quitting || confirming)
                return null;
            confirming = true;
        }
        if (pasted && string.IsNullOrWhiteSpace(text))
            return new(NodeAppDialogs.ClipboardEmpty(Strings)) { Pasted = true };
        var parsed = NodePairingLink.Parse(text);
        options.Log.Write("pairing_link", parsed.Pairing is null ? "result=" + parsed.Error : "result=valid");
        if (parsed.Pairing is not { } pairing)
            return new(NodeAppDialogs.PairingFailed(parsed.Error!.Value, Strings)) { Pasted = pasted };
        var current = Connections;
        if (current.FirstOrDefault(connection => NodeAppConnections.SameServer(connection.State.BaseUrl, pairing.BaseUrl)) is { } same)
        {
            var state = StateOf(same);
            if (pairing.SameNode(state.BaseUrl, state.NodeId) && same.StoredToken == pairing.AuthToken)
                return new(NodeAppDialogs.AlreadyConnected(state, Strings)) { Pasted = pasted };
            return new(NodeAppDialogs.Pairing(pairing, state.Host, state, [], Strings))
            {
                Pairing = pairing,
                Pasted = pasted,
                Replaces = same,
            };
        }
        if (current.Count >= NodeAppConnections.MaxConnections)
            return new(NodeAppDialogs.PairingLimit(Strings)) { Pasted = pasted };
        // Named as the menu will name them once the new server is added.
        var labels = NodeAppConnections.Labels([.. current.Select(connection => connection.State.BaseUrl), pairing.BaseUrl]);
        return new(NodeAppDialogs.Pairing(pairing, labels[^1], NodeAppState.NotPaired, labels[..^1], Strings))
        {
            Pairing = pairing,
            Pasted = pasted,
        };
    }

    // Ends the open pairing dialog. On Connect, stores the credential and connects: in place
    // of the connection to the same server, or as a new connection. A pairing that can't be
    // saved changes nothing and returns the message to show.
    internal async Task<NodePairingOutcome> CompletePairing(NodePairingRequest request, NodeAppDialogResult result)
    {
        try
        {
            if (request.Pairing is not { } pairing || result != NodeAppDialogResult.Accept || Quitting)
            {
                if (request.Pairing is not null)
                    options.Log.Write("pairing_cancelled");
                return new(false);
            }
            await actions.WaitAsync();
            try
            {
                if (Quitting)
                    return new(false);
                var credential = new NodeCredential(pairing.NodeId, pairing.AuthToken)
                {
                    BaseUrl = pairing.BaseUrl,
                    PairedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                };
                NodeAppConnection connection;
                bool replaced;
                if (request.Replaces is { } existing && Connection(existing.Id) == existing)
                {
                    // In place: the same ID, state directory and Agent folder. The credential is
                    // saved first, so a failure leaves the connection as it was.
                    replaced = true;
                    connection = existing;
                    var before = connection.State;
                    if (!await SaveCredential(connection, credential))
                        return new(false, NodeAppDialogs.PairingNotSaved(Strings));
                    await connection.StopClient(pause: true);
                    // Commands of the replaced Node stay with it.
                    if (before.NodeId != pairing.NodeId && before.BaseUrl is not null && before.NodeId is not null)
                        connection.ClaimCommands(before.BaseUrl, before.NodeId);
                    connection.ForgetTrigger();
                    // Unsaved, the next start still finds the credential and corrects the entry.
                    lock (Gate)
                        SaveSettings(settings.With(Entry(connection, pairing)));
                }
                else
                {
                    replaced = false;
                    NodeAppConnectionSettings entry;
                    lock (Gate)
                    {
                        // The root locations are free again once their connection was forgotten.
                        entry = connections.Any(other => other.Root)
                            ? new NodeAppConnectionSettings(pairing.BaseUrl, pairing.NodeId)
                            {
                                Id = NodeAppConnections.NewId(connections.Select(other => other.Id)),
                                Folder = NodeAppConnections.NewFolder(
                                    pairing.DisplayHost,
                                    connections.Select(other => other.Folder),
                                    folder => Directory.Exists(Path.Combine(Path.GetDirectoryName(options.Paths.Agents)!, folder))
                                ),
                            }
                            : new NodeAppConnectionSettings(pairing.BaseUrl, pairing.NodeId);
                    }
                    // The entry first: a further connection is found only through it.
                    bool saved;
                    lock (Gate)
                        saved = SaveSettings(settings.With(entry), required: true);
                    if (!saved)
                        return new(false, NodeAppDialogs.PairingNotSaved(Strings));
                    connection = new NodeAppConnection(this, entry, desktop?.Scope());
                    if (!await SaveCredential(connection, credential))
                    {
                        lock (Gate)
                            SaveSettings(settings.Without(entry.Id));
                        return new(false, NodeAppDialogs.PairingNotSaved(Strings));
                    }
                    lock (Gate)
                        connections.Add(connection);
                }
                connection.StoredToken = credential.AuthToken;
                connection.Log(
                    "paired",
                    (connection.Root ? "" : "host=" + pairing.DisplayHost + " ")
                        + "node=" + pairing.NodeId + " replaced=" + (replaced ? "true" : "false")
                );
                connection.SetState(NodeAppState.For(NodeAppStatus.Connecting, pairing.BaseUrl, pairing.NodeId));
                await connection.StartClient(credential, paused: false);
                return new(true);
            }
            finally
            {
                actions.Release();
            }
        }
        finally
        {
            lock (Gate)
                confirming = false;
        }
    }

    internal async Task Pause(NodeAppConnection connection)
    {
        await actions.WaitAsync();
        try
        {
            await PauseLocked(connection);
        }
        finally
        {
            actions.Release();
        }
    }

    internal async Task Resume(NodeAppConnection connection)
    {
        await actions.WaitAsync();
        try
        {
            await ResumeLocked(connection);
        }
        finally
        {
            actions.Release();
        }
    }

    // Pause all and Resume all (two or more connections): each connection as its own Pause or
    // Resume would, so Pause stays one flag per connection.
    // Pause all is for the whole computer: every connection that isn't paused is, also one that
    // needs attention (so it doesn't reconnect at the next start) or can't read its credential.
    // Each client's Pause refuses new work at once and then drains, so all of them stop taking
    // work before any drain or close is awaited.
    internal async Task PauseAll()
    {
        await actions.WaitAsync();
        try
        {
            var pausing = new List<Task>();
            var paused = new List<string>();
            foreach (var connection in Connections)
            {
                if (connection.State.Status == NodeAppStatus.Paused)
                    continue;
                paused.Add(connection.Id);
                connection.Log("pause");
                if (connection.HasClient)
                    pausing.Add(connection.Pause());
            }
            lock (Gate)
            {
                var next = settings;
                foreach (var id in paused)
                    if (next.Connection(id) is { Paused: false } entry)
                        next = next.With(entry with { Paused = true });
                SaveSettings(next);
            }
            await Task.WhenAll(pausing);
        }
        finally
        {
            actions.Release();
        }
    }

    internal async Task ResumeAll()
    {
        await actions.WaitAsync();
        try
        {
            foreach (var connection in Connections)
                await ResumeLocked(connection);
        }
        finally
        {
            actions.Release();
        }
    }

    private async Task PauseLocked(NodeAppConnection connection)
    {
        if (Connection(connection.Id) != connection || connection.State.Status is not (NodeAppStatus.Connected or NodeAppStatus.Connecting) || !connection.HasClient)
            return;
        SavePaused(connection, true);
        connection.Log("pause");
        await connection.Pause();
    }

    private async Task ResumeLocked(NodeAppConnection connection)
    {
        if (Connection(connection.Id) != connection || connection.State.Status != NodeAppStatus.Paused)
            return;
        SavePaused(connection, false);
        connection.Log("resume");
        if (connection.Running)
            connection.Resume();
        else if (await connection.LoadCredential() is { } credential)
        {
            connection.SetState(connection.State with { Status = NodeAppStatus.Connecting, Failures = 0, LastFailure = null });
            await connection.StartClient(credential, paused: false);
        }
    }

    // Retry now: an immediate attempt while connecting; reading the credential again when it
    // couldn't be read. A credential that is gone by now ends the connection.
    internal async Task RetryNow(NodeAppConnection connection)
    {
        if (connection.State.Status != NodeAppStatus.Unreadable)
        {
            connection.Kick();
            return;
        }
        await actions.WaitAsync();
        try
        {
            if (Connection(connection.Id) != connection || connection.State.Status != NodeAppStatus.Unreadable)
                return;
            var (credential, missing) = await NodeAppConnection.ReadCredential(
                connection.Credentials,
                connection.CredentialFile,
                connection.Log,
                1,
                TimeSpan.Zero
            );
            NodeAppConnectionSettings? entry;
            lock (Gate)
                entry = settings.Connection(connection.Id);
            if (credential?.BaseUrl is { } baseUrl && entry is not null)
            {
                var paused = entry.Matches(baseUrl, credential.NodeId) && entry.Paused;
                if (!entry.Matches(baseUrl, credential.NodeId))
                    lock (Gate)
                        SaveSettings(settings.With(entry with { BaseUrl = baseUrl, NodeId = credential.NodeId, Paused = false }));
                connection.StoredToken = credential.AuthToken;
                connection.Log("credential_read");
                connection.SetState(NodeAppState.For(paused ? NodeAppStatus.Paused : NodeAppStatus.Connecting, baseUrl, credential.NodeId));
                await connection.StartClient(credential, paused);
            }
            else if (missing)
            {
                lock (Gate)
                {
                    connections.Remove(connection);
                    SaveSettings(settings.Without(connection.Id));
                }
                connection.Log("credential_missing");
                OnChanged();
            }
        }
        finally
        {
            actions.Release();
        }
    }

    // Reconnect here (In use elsewhere): takes the connection back.
    internal void ReconnectHere(NodeAppConnection connection)
    {
        if (!connection.Reconnect())
            return;
        connection.Log("reconnect_here");
        OnChanged();
        connection.Kick();
    }

    // Wake from sleep and network changes start an attempt now while connecting or removed.
    // They never displace a connection in use on another computer.
    internal void NetworkChanged()
    {
        foreach (var connection in Connections)
            if (connection.State.Status is NodeAppStatus.Connecting or NodeAppStatus.Removed)
                connection.Kick();
    }

    internal Task<string> Stop(NodeAppConnection connection, NodeExecActivity exec) => connection.Stop(exec);

    internal async Task StopAll(NodeAppConnection connection)
    {
        if (connection.Activity() is not { } activity)
            return;
        foreach (var exec in activity.Execs)
            await connection.Stop(exec);
    }

    // Forget this connection: Pause's drain and close, then delete the credential, the
    // trigger token and the connection's settings; a further connection's state directory
    // goes with them. Agent files stay; the Node stays on the server, offline.
    internal async Task Forget(NodeAppConnection connection)
    {
        await actions.WaitAsync();
        try
        {
            if (Connection(connection.Id) != connection)
                return;
            await connection.StopClient(pause: true);
            // Commands still tracked for this server never report to the next one here.
            if (connection.State is { BaseUrl: { } baseUrl, NodeId: { } nodeId })
                connection.ClaimCommands(baseUrl, nodeId);
            try
            {
                await connection.Credentials.Delete();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                connection.Log("credential_undeletable", error.GetType().Name);
            }
            connection.StoredToken = null;
            connection.ForgetTrigger();
            lock (Gate)
            {
                connections.Remove(connection);
                SaveSettings(settings.Without(connection.Id));
            }
            if (!connection.Root)
                try
                {
                    Directory.Delete(connection.StateDirectory, recursive: true);
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    connection.Log("state_undeletable", error.GetType().Name);
                }
            connection.Log("forgotten");
            OnChanged();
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
            OnChanged();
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

    // Quit: the CLI's normal shutdown of every connection (exec observers and persistence
    // drain; detached commands keep running), then the connections close. Pause state is kept
    // as it is.
    internal async Task Quit()
    {
        lock (Gate)
            quitting = true;
        lifetime.Cancel();
        await actions.WaitAsync();
        try
        {
            options.Log.Write("quit");
            await Task.WhenAll(Connections.Select(connection => connection.StopClient(pause: false)));
        }
        finally
        {
            actions.Release();
        }
    }

    // Uninstall (macOS, design 5.2): Quit's drain, then, when the user chose to remove the
    // connections, their credentials and the whole state directory (settings, trigger tokens,
    // PTY and external-owner exec state). Agent files are kept. The host removes the
    // LaunchAgent, the logs and the bundle afterwards.
    internal async Task Uninstall(bool removeConnection)
    {
        await Quit();
        options.Log.Write("uninstall", removeConnection ? "remove_connection=true" : "remove_connection=false");
        if (!removeConnection)
            return;
        foreach (var connection in Connections)
        {
            try
            {
                await connection.Credentials.Delete();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                connection.Log("credential_undeletable", error.GetType().Name);
            }
            connection.StoredToken = null;
        }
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

    // A connection's state changed through a core event.
    internal void Applied(NodeAppConnection connection, NodeConnectionEvent change, NodeAppState before, NodeAppState after)
    {
        // The first registration of any connection claims the default under the lock, so it is
        // applied once even when two connections register together.
        var applyDefault = false;
        lock (Gate)
            if (change.State == NodeConnectionState.Registered && !settings.LoginStartDefaulted)
            {
                applyDefault = true;
                SaveSettings(settings with { LoginStartDefaulted = true });
            }
        if (applyDefault)
            ApplyLoginStartDefault();
        if (after.NeedsAttention && before.Status != after.Status)
        {
            var named = StateOf(connection);
            options.Notify?.Invoke(
                new(
                    Strings[NodeAppText.AppName],
                    Connections.Count > 1
                        ? Strings.Format(NodeAppText.NoticeConnection, ("host", named.Host), ("state", named.Line(Strings)))
                        : named.Line(Strings)
                )
            );
        }
        if (before != after)
            OnChanged();
    }

    internal void OnChanged()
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
                    lock (Gate)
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
        lock (Gate)
        {
            changed = update != newer;
            update = newer;
        }
        if (changed)
            OnChanged();
    }

    // The settings entry of a connection paired again in place: the same ID and folder.
    private NodeAppConnectionSettings Entry(NodeAppConnection connection, NodePairing pairing) =>
        new(pairing.BaseUrl, pairing.NodeId) { Id = connection.Id, Folder = connection.Folder };

    private void SavePaused(NodeAppConnection connection, bool paused)
    {
        lock (Gate)
            if (settings.Connection(connection.Id) is { } entry)
                SaveSettings(settings.With(entry with { Paused = paused }));
    }

    // Writes the settings; returns whether they reached the file. When required, a failed write
    // leaves the settings as they were; otherwise they apply for this run anyway.
    private bool SaveSettings(NodeAppSettings next, bool required = false)
    {
        lock (Gate)
        {
            try
            {
                next.Save(options.Paths.Settings);
                settings = next;
                return true;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                options.Log.Write("settings_unwritable", error.GetType().Name);
                if (!required)
                    settings = next;
                return false;
            }
        }
    }

    private async Task<bool> SaveCredential(NodeAppConnection connection, NodeCredential credential)
    {
        try
        {
            await connection.Credentials.Save(credential);
            return true;
        }
        catch (Exception error)
        {
            connection.Log("credential_unwritable", error.GetType().Name);
            return false;
        }
    }
}
