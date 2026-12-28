using Foxwarm.CliNode;
using Foxwarm.DesktopControl;

namespace Foxwarm.NodeApp;

// One server connection of the app: its credential store, state directory and Agent folder,
// its NodeClient and the app state that the client's events produce. The controller owns the
// list of connections, the settings file and the lock that serializes starting, pausing and
// stopping clients; it calls the methods here under that lock.
internal sealed class NodeAppConnection
{
    private readonly NodeAppController owner;
    private NodeAppState state;
    private ClientRun? run;
    private int generation;
    // The stored credential's token, to recognize a link for this connection.
    private string? storedToken;

    private sealed record ClientRun(NodeClient Client, CancellationTokenSource Stop, Task Task);

    internal NodeAppConnection(NodeAppController owner, NodeAppConnectionSettings settings, DesktopTools? desktop, NodeAppStatus? status = null)
    {
        this.owner = owner;
        Id = settings.Id;
        Folder = settings.Folder;
        StateDirectory = owner.Paths.ConnectionState(settings);
        AgentsDirectory = owner.Paths.ConnectionAgents(settings);
        CredentialFile = Path.Combine(StateDirectory, owner.Options.CredentialFileName);
        Credentials = owner.Options.Credentials(CredentialFile);
        Desktop = desktop?.Scope(settings.Access);
        if (Desktop is not null)
            Desktop.SaveAccess = access => owner.SaveDesktopAccess(this, access);
        state = NodeAppState.For(
            status ?? (settings.Paused ? NodeAppStatus.Paused : NodeAppStatus.Connecting),
            settings.BaseUrl,
            settings.NodeId
        );
    }

    internal string Id { get; }
    internal string? Folder { get; }
    internal bool Root => Id == NodeAppConnectionSettings.RootId;
    internal string StateDirectory { get; }
    internal string AgentsDirectory { get; }
    internal string CredentialFile { get; }
    internal INodeCredentialStore Credentials { get; }
    // This connection's scope of the app's desktop tools: the shared desktop, its own frames.
    internal DesktopTools? Desktop { get; }

    internal NodeAppState State
    {
        get
        {
            lock (owner.Gate)
                return state;
        }
    }

    internal string? StoredToken
    {
        get
        {
            lock (owner.Gate)
                return storedToken;
        }
        set
        {
            lock (owner.Gate)
                storedToken = value;
        }
    }

    internal NodeActivity? Activity() => Run?.Client.Activity();

    // Whether a call or command runs here.
    internal bool Active => Activity() is { } activity && (activity.Execs.Count > 0 || activity.Calls.Count > 0);

    internal bool DesktopInUse =>
        Desktop is not null && Activity() is { } activity && activity.Calls.Any(call => Desktop.Handles(call.Tool));

    internal string? NodesUrl => State.BaseUrl is { } baseUrl ? NodeAppLinks.Nodes(baseUrl) : null;

    internal bool HasClient => Run is not null;

    // Whether the client still runs, so Resume continues it instead of starting one.
    internal bool Running => Run is { } current && !current.Task.IsCompleted;

    private ClientRun? Run
    {
        get
        {
            lock (owner.Gate)
                return run;
        }
    }

    // Log lines of a further connection name it; the root connection's lines are as before.
    internal void Log(string kind, string detail = "") =>
        owner.Log.Write(kind, Root ? detail : "connection=" + Id + (detail.Length == 0 ? "" : " " + detail));

    internal void SetState(NodeAppState next)
    {
        lock (owner.Gate)
            state = next;
        owner.OnChanged();
    }

    // Leaves an attention state for Connecting (Reconnect here); false when not in it.
    internal bool Reconnect()
    {
        lock (owner.Gate)
        {
            if (state.Status != NodeAppStatus.Elsewhere)
                return false;
            state = state with { Status = NodeAppStatus.Connecting, Failures = 0, LastFailure = null };
        }
        return true;
    }

    internal void Kick() => Run?.Client.Kick();

    internal Task Pause() => Run?.Client.Pause() ?? Task.CompletedTask;

    internal void Resume() => Run?.Client.Resume();

    internal async Task<string> Stop(NodeExecActivity exec)
    {
        if (Run is not { } current)
            return "not-found";
        var outcome = await current.Client.StopLocally(exec);
        Log("local_stop", "exec=" + exec.ExecId + " outcome=" + outcome);
        return outcome;
    }

    internal async Task<NodeCredential?> LoadCredential() =>
        (await ReadCredential(Credentials, CredentialFile, Log, 1, TimeSpan.Zero)).Credential;

    // Reads a credential, trying again after a short delay when reading fails (a scanner can
    // hold the file for a moment). Missing is true only when the file doesn't exist; a file
    // that can't be read or holds no app pairing is neither paired nor missing.
    internal static async Task<(NodeCredential? Credential, bool Missing)> ReadCredential(
        INodeCredentialStore store,
        string file,
        Action<string, string> log,
        int attempts,
        TimeSpan delay
    )
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                if (await store.Load() is { BaseUrl: not null } credential)
                    return (credential, false);
                if (!File.Exists(file))
                    return (null, true);
                log("credential_invalid", "");
                return (null, false);
            }
            catch (Exception error)
            {
                log("credential_unreadable", error.GetType().Name);
                if (attempt >= attempts)
                    return (null, false);
            }
            await Task.Delay(delay);
        }
    }

    // Before another server may use this Agent folder (Forget, or another Node of the server in
    // its place): records this server and Node on the commands tracked there that don't name
    // them yet, so their results are never delivered to the next connection here.
    internal void ClaimCommands(string baseUrl, string nodeId)
    {
        if (!Directory.Exists(AgentsDirectory))
            return;
        foreach (var agent in Directory.EnumerateDirectories(AgentsDirectory))
        {
            if ((File.GetAttributes(agent) & FileAttributes.ReparsePoint) != 0)
                continue;
            try
            {
                NodeExecManager.ClaimUnowned(Path.Combine(agent, ".temp", "exec", "running-exec.json"), baseUrl, nodeId);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Log("commands_unclaimed", error.GetType().Name);
            }
        }
    }

    internal async Task StartClient(NodeCredential credential, bool paused)
    {
        int current;
        lock (owner.Gate)
            current = ++generation;
        var backoff = NodeReconnect.Backoff();
        var options = owner.Options;
        var client = new NodeClient(
            new NodeClientOptions(
                credential.BaseUrl!,
                null,
                null,
                null,
                null,
                LocalTrigger: true,
                OnStatus: (status, detail) => Log(status, Bounded(detail))
            )
            {
                CredentialStore = Credentials,
                LaunchFacts = new NodeLaunchFacts("app")
                {
                    StateDir = StateDirectory,
                    Version = NodeAppVersion.Current.LaunchVersion,
                },
                OnConnectionState = change => Apply(current, change),
                ReconnectDelay = context => ReconnectDelay(context, backoff),
                BaseEnvironment = options.BaseEnvironment,
                HostTools = Desktop,
                OnActivityChanged = () =>
                {
                    if (Volatile.Read(ref generation) == current)
                        owner.OnChanged();
                },
            },
            new NodePaths(owner.Paths.Startup, AgentsDirectory, StateDirectory)
        );
        if (paused)
            await client.Pause();
        var stop = new CancellationTokenSource();
        var task = Task.Run(async () =>
        {
            try
            {
                await client.Run(stop.Token);
                Log("client_stopped");
            }
            catch (Exception error)
            {
                Log("client_failed", error.GetType().Name);
            }
        });
        lock (owner.Gate)
            run = new ClientRun(client, stop, task);
    }

    // Stops the client: with pause, first Pause's drain and close, so foreground execs end
    // in the background and Main sees a normal close.
    internal async Task StopClient(bool pause)
    {
        ClientRun? current;
        lock (owner.Gate)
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

    // The loopback trigger's token and metadata belong to the connection.
    internal void ForgetTrigger()
    {
        foreach (var name in new[] { "node_local_trigger_token", "node_local_trigger.json" })
            try
            {
                File.Delete(Path.Combine(StateDirectory, name));
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    private static TimeSpan ReconnectDelay(NodeReconnectContext context, Func<NodeReconnectContext, TimeSpan> backoff) =>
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

    // Events of a replaced or stopped client are ignored by generation, so Forget and
    // replacement never flash Paused.
    private void Apply(int source, NodeConnectionEvent change)
    {
        NodeAppState before;
        NodeAppState after;
        lock (owner.Gate)
        {
            if (source != generation)
                return;
            before = state;
            after = state.Apply(change);
            state = after;
        }
        if (before.Status != after.Status)
            Log("state", after.Status.ToString());
        owner.Applied(this, change, before, after);
    }

    private static string Bounded(string detail) => detail.Length <= 300 ? detail : detail[..300] + "…";
}
