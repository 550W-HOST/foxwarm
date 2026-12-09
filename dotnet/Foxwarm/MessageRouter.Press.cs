using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;

namespace Foxwarm;

internal sealed partial class MessageRouter
{
    /// <summary>
    /// A callback button press from an external channel. Only approval decisions use callbacks;
    /// question options are message buttons and arrive as ordinary input. The Session is the one
    /// currently bound to the press's conversation; the decision is the existing first-wins
    /// transition, so replays and requests settled elsewhere come back stale.
    /// </summary>
    internal async Task<ChannelPressResult> HandleExternalPressAsync(
        ExternalChannelContext source,
        string? data
    )
    {
        if (!runtime.Manager.Accepting)
            return new(ChannelPressStatus.Unavailable);
        if (
            !ChannelPress.TryParse(data, out var approvalId, out var choice)
            || !approvalId.StartsWith("ap-", StringComparison.Ordinal)
            || choice is not ("approve" or "reject")
        )
            return new(ChannelPressStatus.Stale);
        // The check that admits administrative commands: a direct or wildcard allowedUsers
        // match. Override-only senders and guests answer questions by message but never decide.
        var authorization = Authorization(source);
        if (!authorization.Direct && !authorization.Wildcard)
            return new(ChannelPressStatus.NotAllowed);
        const string missing = "This request is no longer pending.";
        if (
            SessionWait.Text(runtime.Manager.ChannelBinding(source.Target)?["sessionId"])
            is not { } bound
        )
            return new(ChannelPressStatus.Stale, missing);
        SessionOwner? owner;
        try
        {
            owner = await runtime.Manager.GetExistingAsync(bound);
        }
        catch (HostShuttingDownException)
        {
            return new(ChannelPressStatus.Unavailable);
        }
        if (owner is null)
            return new(ChannelPressStatus.Unavailable);
        var approve = choice == "approve";
        // Such a sender decides with the administrator's approval authority; the channel and
        // sender are kept beside the kind, which older readers ignore.
        var decidedBy = new JsonObject
        {
            ["kind"] = "administrator",
            ["channel"] = new JsonObject
            {
                ["instance"] = source.Instance,
                ["sender"] = authorization.EffectiveId,
            },
        };
        try
        {
            var record = await runtime.Manager.DecideToolApprovalAsync(
                owner,
                approvalId,
                approve,
                null,
                decidedBy
            );
            return new(
                ChannelPressStatus.Applied,
                (approve ? "Approved: " : "Rejected: ") + ApprovalCall(record)
            );
        }
        catch (KeyNotFoundException)
        {
            return new(ChannelPressStatus.Stale, missing);
        }
        catch (ToolApprovalNotPendingException)
        {
            var status = owner.Entry.WithState(state =>
                SessionApprovals.Find(state.Meta, approvalId) is { } record
                    ? SessionApprovals.Status(record)
                    : null
            );
            return new(
                ChannelPressStatus.Stale,
                status is null ? missing : $"This request was already {status}."
            );
        }
        catch (ToolApprovalNotAllowedException)
        {
            return new(ChannelPressStatus.NotAllowed);
        }
        catch (Exception error)
            when (error is HostShuttingDownException or InvalidOperationException)
        {
            return new(ChannelPressStatus.Unavailable);
        }
    }

    private static string ApprovalCall(JsonObject record) =>
        $"`{SessionWait.Text(record["tool"]?["name"])}` — {SessionWait.Text(record["summary"])}";
}
