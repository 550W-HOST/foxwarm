using System.Text.Json.Nodes;

namespace Foxwarm.CliNode;

// Non-secret facts about how this Node was launched, sent in registration as launchInfo.
// A host that sets NodeClientOptions.LaunchFacts replaces the FOXWARM_NODE_LAUNCH_*
// environment variables, so it doesn't need to put them into every exec child.
internal sealed record NodeLaunchFacts(string Method)
{
    // Defaults to the running OS: win32, darwin or linux.
    internal string? Platform { get; init; }
    internal string? InstallDir { get; init; }
    internal string? StateDir { get; init; }
    internal string? SourceDir { get; init; }
    internal string? ComposeFile { get; init; }
    internal string? EnvFile { get; init; }
    internal string? Mode { get; init; }
    internal string? ServiceScope { get; init; }
    internal string? Version { get; init; }

    internal static string CurrentPlatform =>
        OperatingSystem.IsWindows() ? "win32"
        : OperatingSystem.IsMacOS() ? "darwin"
        : "linux";

    internal JsonObject ToJson()
    {
        var result = new JsonObject
        {
            ["method"] = Method,
            ["platform"] = Platform ?? CurrentPlatform,
        };
        foreach (
            var (key, value) in new[]
            {
                ("installDir", InstallDir),
                ("stateDir", StateDir),
                ("sourceDir", SourceDir),
                ("composeFile", ComposeFile),
                ("envFile", EnvFile),
                ("mode", Mode),
                ("serviceScope", ServiceScope),
                ("version", Version),
            }
        )
            if (!string.IsNullOrEmpty(value))
                result[key] = value;
        return result;
    }
}

internal enum NodeConnectionState
{
    Connecting,
    Registered,
    Disconnected,
    ConnectionError,
    Reconnecting,
    PairPending,
    PairApproved,
    PairRejected,
    // A 1008 "Invalid node credentials" close of a client without a pairing token: the Node
    // was deleted, renamed or its token reissued, or Main lost its registry.
    CredentialsRejected,
    // Main closed the connection with 1000 before closing it for good.
    CredentialsRemoved,
    CredentialsReplaced,
    Renamed,
    // Another client authenticated with the same credential and displaced this one.
    ConnectionReplaced,
    // Protocol negotiation failed; automatic reconnect stops.
    Incompatible,
    Paused,
    Resumed,
}

internal readonly record struct NodeProtocolRange(int Min, int Max);

// One typed connection-state change. Hosts receive these through
// NodeClientOptions.OnConnectionState; the console lines stay as they were.
internal sealed record NodeConnectionEvent(NodeConnectionState State)
{
    internal string? Detail { get; init; }
    internal string? NodeId { get; init; }
    internal int? CloseCode { get; init; }
    internal string? CloseReason { get; init; }
    // Main's offered protocol range, when an incompatible result reported a valid one.
    internal NodeProtocolRange? MasterProtocol { get; init; }
    internal TimeSpan? Delay { get; init; }
    // Why a connection attempt failed, for ConnectionError.
    internal NodeConnectionFailure? Failure { get; init; }
}

// The class of a failed connection attempt, for a host's "can't reach" copy.
internal enum NodeConnectionFailure
{
    Other,
    AddressNotFound,
    Refused,
    TimedOut,
    // TLS failed because the server's certificate wasn't trusted.
    CertificateNotTrusted,
    // TLS failed for another reason.
    SecureConnectionFailed,
    // The server answered the WebSocket upgrade with something other than 101.
    HandshakeRejected,
}

internal static class NodeConnectionFailures
{
    // Classifies by exception types and codes only; messages are never reported.
    internal static NodeConnectionFailure Classify(Exception error)
    {
        for (Exception? current = error; current is not null; current = current.InnerException)
        {
            switch (current)
            {
                case System.Security.Authentication.AuthenticationException authentication:
                    // The message (or its resource key, when resources are trimmed) names the
                    // certificate when validation failed; it is matched, never reported.
                    return authentication.Message.Contains("cert", StringComparison.OrdinalIgnoreCase)
                        ? NodeConnectionFailure.CertificateNotTrusted
                        : NodeConnectionFailure.SecureConnectionFailed;
                case System.Net.Sockets.SocketException socket:
                    return socket.SocketErrorCode switch
                    {
                        System.Net.Sockets.SocketError.HostNotFound
                        or System.Net.Sockets.SocketError.NoData
                        or System.Net.Sockets.SocketError.TryAgain => NodeConnectionFailure.AddressNotFound,
                        System.Net.Sockets.SocketError.ConnectionRefused => NodeConnectionFailure.Refused,
                        System.Net.Sockets.SocketError.TimedOut => NodeConnectionFailure.TimedOut,
                        _ => NodeConnectionFailure.Other,
                    };
                case TimeoutException:
                    return NodeConnectionFailure.TimedOut;
                case System.Net.WebSockets.WebSocketException socket
                    when socket.WebSocketErrorCode == System.Net.WebSockets.WebSocketError.NotAWebSocket:
                    return NodeConnectionFailure.HandshakeRejected;
            }
            if (current is HttpRequestException request)
            {
                if (request.HttpRequestError == HttpRequestError.NameResolutionError)
                    return NodeConnectionFailure.AddressNotFound;
                if (request.HttpRequestError == HttpRequestError.SecureConnectionError && request.InnerException is null)
                    return NodeConnectionFailure.SecureConnectionFailed;
            }
        }
        return NodeConnectionFailure.Other;
    }
}

// Input to a reconnect policy after a connection attempt or connection ended.
// Connected is how long that connection stayed registered (zero when it never registered);
// Reason is the classified state that ended it, or ConnectionError/Disconnected.
internal readonly record struct NodeReconnectContext(TimeSpan Connected, NodeConnectionState Reason);

internal static class NodeReconnect
{
    // The CLI's ordinary delay.
    internal static readonly TimeSpan Fixed = TimeSpan.FromSeconds(5);

    // Exponential backoff with full jitter: the ceiling starts at `initial`, doubles after each
    // attempt up to `maximum`, and returns to `initial` once a connection stayed registered for
    // `resetAfter`. Each delay is uniform in [0, ceiling). One instance per client.
    internal static Func<NodeReconnectContext, TimeSpan> Backoff(
        TimeSpan? initial = null,
        TimeSpan? maximum = null,
        TimeSpan? resetAfter = null,
        Func<double>? random = null
    )
    {
        var first = initial ?? TimeSpan.FromSeconds(1);
        var ceiling = maximum ?? TimeSpan.FromSeconds(60);
        var reset = resetAfter ?? TimeSpan.FromSeconds(60);
        var next = random ?? Random.Shared.NextDouble;
        var gate = new object();
        var attempts = 0;
        return context =>
        {
            double bound;
            lock (gate)
            {
                if (context.Connected >= reset)
                    attempts = 0;
                bound = Math.Min(
                    ceiling.TotalMilliseconds,
                    first.TotalMilliseconds * Math.Pow(2, attempts)
                );
                if (attempts < 62)
                    attempts++;
            }
            return TimeSpan.FromMilliseconds(Math.Floor(bound * Math.Clamp(next(), 0, 1)));
        };
    }
}

// A read-only snapshot of what this Node is doing, for a host's status display.
internal sealed record NodeActivity(
    IReadOnlyList<NodeExecActivity> Execs,
    IReadOnlyList<NodeCallActivity> Calls,
    int Terminals,
    int Transfers
);

// A tracked exec of a Session (AgentName/SessionId) or an external owner (ExternalId).
// Command is the first nonblank line of the command text.
internal sealed record NodeExecActivity(
    string ExecId,
    string? AgentName,
    string? SessionId,
    string? ExternalId,
    string Command,
    DateTimeOffset StartedAt,
    bool Background,
    int Pid,
    bool StopRequested
);

// An ordinary tool call in flight: its tool name only, never its arguments.
internal sealed record NodeCallActivity(string CallId, string Tool, DateTimeOffset StartedAt);
