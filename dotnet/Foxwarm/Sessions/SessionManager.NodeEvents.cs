using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal async Task RegisterRemoteExecBackgroundAsync(string node, JsonObject message)
    {
        var original = SessionWait.Text(message["sessionId"]);
        var id = SessionWait.Text(message["execId"]);
        var grant = SessionWait.Text(message["completionCapability"]);
        if (original is null || id is null || grant is null)
            throw new InvalidDataException("Invalid remote_exec_background message.");
        using var ownerUse = await UseRequiredAsync(original);
        var owner = ownerUse.Owner;
        using var admission = BeginOwnerMutation(owner);
        if (!Nodes.ExecClaims.Activate(node, original, id, grant, owner))
            throw new InvalidDataException(
                "Remote background exec requires an exact Main reservation for this Session lifetime."
            );
    }

    internal async Task AdmitNodeSessionEventAsync(string node, JsonObject message)
    {
        var original = SessionWait.Text(message["sessionId"]);
        var text = SessionWait.Text(message["message"]);
        if (string.IsNullOrEmpty(original) || text is null)
            throw new InvalidDataException("session_event requires sessionId and message.");
        var type = SessionWait.Text(message["eventType"]);
        var queueType = type switch
        {
            "trigger" => QueueItemType.Trigger,
            "onboot" => QueueItemType.OnBoot,
            _ => QueueItemType.Background,
        };
        var hasCompletion = new[]
        {
            "eventId",
            "execId",
            "completionCapability",
            "eventTimestamp",
        }.Any(key => message[key] is not null);
        var execId = SessionWait.Text(message["execId"]);
        var grant = SessionWait.Text(message["completionCapability"]);
        var receipt = SessionWait.Text(message["eventId"]);
        if (
            hasCompletion
            && (
                queueType != QueueItemType.Background
                || string.IsNullOrEmpty(execId)
                || grant is null
                || receipt != "remote-exec-completion:" + execId
                || !Nodes.ExecClaims.Verify(node, original, execId, grant)
            )
        )
            throw new InvalidDataException("Invalid remote exec completion capability.");
        // Lookup never creates an absent Session. Rename aliases identify the original lifetime.
        using var ownerUse = await UseRequiredAsync(original);
        var owner = ownerUse.Owner;
        using var admission = BeginOwnerMutation(owner);
        var claim = hasCompletion ? Nodes.ExecClaims.Exact(node, original, execId!, grant!) : null;
        if (hasCompletion)
        {
            var durableDuplicate = owner.Entry.WithState(state =>
                SessionWait
                    .Strings(state.Meta["acceptedExternalEventIds"])
                    .Contains(receipt!, StringComparer.Ordinal)
            );
            if (!(claim is not null && ReferenceEquals(claim.Owner, owner)) && !durableDuplicate)
                throw new InvalidDataException(
                    "Remote exec completion has no start-time authority in this host lifetime and no durable duplicate receipt."
                );
        }
        else if (CurrentNode(owner) != node)
            throw new InvalidDataException(
                "Authenticated Node does not own this Session's event placement."
            );
        bool admitted;
        try
        {
            admitted = hasCompletion
                ? await owner.Entry.SaveLane.CommitRemoteExecCompletionAsync(
                    execId!,
                    CompletionEvent(text),
                    receipt!,
                    purpose: claim?.Purpose
                )
                : await owner.Entry.SaveLane.AdmitAsync(
                    new QueueItem(queueType, [new JsonObject { ["system"] = text }]),
                    SaveKind.Strict
                );
        }
        catch (AuthorityCommittedException)
        {
            WakeNodeEventOwner(owner);
            throw; // No success ACK until strict admission/duplicate proof succeeds.
        }
        if (claim is not null)
        {
            Nodes.ExecClaims.Complete(claim);
            // Presentation drops it from the running count.
            owner.PublishStateChanged();
        }
        if (admitted)
            WakeNodeEventOwner(owner);
    }

    // A completion is persisted as one framed event. The Node composes its text: current Nodes
    // start with the `[execId]` header, older ones with the legacy title, which is dropped. The
    // text carries command output, so framing look-alikes are neutralized.
    internal static string CompletionEvent(string message)
    {
        const string legacy = "Background Process Finished\n";
        var detail = message.StartsWith(legacy, StringComparison.Ordinal)
            ? message[legacy.Length..]
            : message;
        return $"<foxwarm-system kind=\"event\" type=\"background-process-finished\">\n{SessionBoundary.NeutralizeFraming(detail)}\n</foxwarm-system>";
    }

    private void WakeNodeEventOwner(SessionOwner owner)
    {
        if (
            Accepting
            && !owner.Entry.WithState(state => state.Busy || state.Stopping)
            && owner.Registry.HasRunnableWork(owner.Entry)
        )
            owner.Registry.Trigger(owner.Id);
    }
}
