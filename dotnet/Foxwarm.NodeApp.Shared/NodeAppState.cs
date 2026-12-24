using Foxwarm.CliNode;

namespace Foxwarm.NodeApp;

// The app's states (design 3.1). Transitions come only from core events and user actions;
// nothing is inferred from timing.
internal enum NodeAppStatus
{
    NotPaired,
    Connecting,
    Connected,
    Paused,
    // The server rejected the credential, or said it removed, renamed or reissued it.
    Removed,
    // Another client connected with this credential.
    Elsewhere,
    Incompatible,
    // The saved credential exists but couldn't be read (a scanner holding the file, damage).
    // The connection stays; Retry now reads it again.
    Unreadable,
}

internal enum NodeAppRemovedReason
{
    Rejected,
    Deleted,
    Renamed,
    Reissued,
}

internal enum NodeAppIcon
{
    Normal,
    Dimmed,
    Paused,
    Attention,
}

internal sealed record NodeAppState(NodeAppStatus Status)
{
    // Consecutive failed attempts after which Connecting reads "Can't reach".
    internal const int UnreachableAfter = 3;

    internal string? BaseUrl { get; init; }
    internal string? NodeId { get; init; }
    // Failed attempts since the last registration.
    internal int Failures { get; init; }
    internal NodeConnectionFailure? LastFailure { get; init; }
    internal NodeAppRemovedReason RemovedReason { get; init; }
    // Main's protocol range, when an incompatible result reported one.
    internal NodeProtocolRange? MasterProtocol { get; init; }
    // How menus and dialogs name the server when the host alone doesn't tell connections apart
    // (NodeAppConnections.Labels); null names it by its host.
    internal string? Label { get; init; }

    internal static NodeAppState NotPaired { get; } = new(NodeAppStatus.NotPaired);

    internal static NodeAppState For(NodeAppStatus status, string baseUrl, string nodeId) =>
        new(status) { BaseUrl = baseUrl, NodeId = nodeId };

    internal bool Paired => Status != NodeAppStatus.NotPaired;

    internal string Host => Label ?? (BaseUrl is null ? "" : NodePairing.DisplayHostOf(BaseUrl));

    internal bool Unreachable => Status == NodeAppStatus.Connecting && Failures >= UnreachableAfter;

    // The states that need the user's action; entering one shows a notification.
    internal bool NeedsAttention =>
        Status is NodeAppStatus.Removed or NodeAppStatus.Elsewhere or NodeAppStatus.Incompatible or NodeAppStatus.Unreadable;

    internal NodeAppIcon Icon =>
        Status switch
        {
            NodeAppStatus.Connected => NodeAppIcon.Normal,
            NodeAppStatus.Paused => NodeAppIcon.Paused,
            NodeAppStatus.Removed or NodeAppStatus.Elsewhere or NodeAppStatus.Incompatible or NodeAppStatus.Unreadable => NodeAppIcon.Attention,
            _ => NodeAppIcon.Dimmed,
        };

    // The first menu line, stating the state in words; the tooltip repeats it.
    internal string Line(NodeAppStrings strings) =>
        Status switch
        {
            NodeAppStatus.NotPaired => strings[NodeAppText.StateNotPaired],
            NodeAppStatus.Connecting when Unreachable => strings.Format(
                NodeAppText.StateUnreachable,
                ("host", Host),
                ("reason", FailureText(strings, LastFailure ?? NodeConnectionFailure.Other))
            ),
            NodeAppStatus.Connecting => strings.Format(NodeAppText.StateConnecting, ("host", Host)),
            NodeAppStatus.Connected => strings.Format(NodeAppText.StateConnected, ("host", Host), ("node", NodeId ?? "")),
            NodeAppStatus.Paused => strings[NodeAppText.StatePaused],
            NodeAppStatus.Removed => strings[
                RemovedReason switch
                {
                    NodeAppRemovedReason.Deleted => NodeAppText.StateRemovedDeleted,
                    NodeAppRemovedReason.Renamed => NodeAppText.StateRemovedRenamed,
                    NodeAppRemovedReason.Reissued => NodeAppText.StateRemovedReissued,
                    _ => NodeAppText.StateRemoved,
                }
            ],
            NodeAppStatus.Elsewhere => strings[NodeAppText.StateElsewhere],
            NodeAppStatus.Incompatible => strings.Format(NodeAppText.StateIncompatible, ("host", Host)),
            NodeAppStatus.Unreadable => strings[NodeAppText.StateUnreadable],
            _ => "",
        };

    internal static string FailureText(NodeAppStrings strings, NodeConnectionFailure failure) =>
        strings[
            failure switch
            {
                NodeConnectionFailure.AddressNotFound => NodeAppText.FailureAddressNotFound,
                NodeConnectionFailure.Refused => NodeAppText.FailureRefused,
                NodeConnectionFailure.TimedOut => NodeAppText.FailureTimedOut,
                NodeConnectionFailure.CertificateNotTrusted => NodeAppText.FailureCertificate,
                NodeConnectionFailure.SecureConnectionFailed => NodeAppText.FailureSecure,
                NodeConnectionFailure.HandshakeRejected => NodeAppText.FailureHandshake,
                _ => NodeAppText.FailureOther,
            }
        ];

    // Applies one core event. Attention states (Removed, Elsewhere, Incompatible) and Paused
    // change only through registration, the user's actions or a stronger server signal; the
    // slow background retry of Removed doesn't flip it back to Connecting.
    internal NodeAppState Apply(NodeConnectionEvent change)
    {
        if (Status == NodeAppStatus.NotPaired)
            return this;
        var active = Status is NodeAppStatus.Connecting or NodeAppStatus.Connected;
        switch (change.State)
        {
            case NodeConnectionState.Registered:
                return this with
                {
                    Status = NodeAppStatus.Connected,
                    Failures = 0,
                    LastFailure = null,
                    MasterProtocol = null,
                };
            case NodeConnectionState.Connecting:
                return active ? this with { Status = NodeAppStatus.Connecting } : this;
            case NodeConnectionState.ConnectionError:
                return active
                    ? this with
                    {
                        Status = NodeAppStatus.Connecting,
                        Failures = Failures + 1,
                        LastFailure = change.Failure ?? NodeConnectionFailure.Other,
                    }
                    : this;
            case NodeConnectionState.Disconnected:
                if (Status == NodeAppStatus.Connected)
                    return this with { Status = NodeAppStatus.Connecting };
                // A close before registration is a failed attempt.
                return Status == NodeAppStatus.Connecting
                    ? this with
                    {
                        Failures = Failures + 1,
                        LastFailure = LastFailure ?? NodeConnectionFailure.Other,
                    }
                    : this;
            case NodeConnectionState.CredentialsRejected:
                return Status == NodeAppStatus.Paused
                    ? this
                    : this with
                    {
                        Status = NodeAppStatus.Removed,
                        // Keep the more specific reason Main gave before rejecting.
                        RemovedReason = Status == NodeAppStatus.Removed ? RemovedReason : NodeAppRemovedReason.Rejected,
                    };
            case NodeConnectionState.CredentialsRemoved:
                return Removed(NodeAppRemovedReason.Deleted);
            case NodeConnectionState.CredentialsReplaced:
                return Removed(NodeAppRemovedReason.Reissued);
            case NodeConnectionState.Renamed:
                return Removed(NodeAppRemovedReason.Renamed);
            case NodeConnectionState.ConnectionReplaced:
                return Status == NodeAppStatus.Paused ? this : this with { Status = NodeAppStatus.Elsewhere };
            case NodeConnectionState.Incompatible:
                return this with
                {
                    Status = NodeAppStatus.Incompatible,
                    MasterProtocol = change.MasterProtocol,
                };
            case NodeConnectionState.Paused:
                return this with { Status = NodeAppStatus.Paused };
            case NodeConnectionState.Resumed:
                return this with
                {
                    Status = NodeAppStatus.Connecting,
                    Failures = 0,
                    LastFailure = null,
                };
            default:
                return this;
        }
    }

    private NodeAppState Removed(NodeAppRemovedReason reason) =>
        Status == NodeAppStatus.Paused ? this : this with { Status = NodeAppStatus.Removed, RemovedReason = reason };
}
