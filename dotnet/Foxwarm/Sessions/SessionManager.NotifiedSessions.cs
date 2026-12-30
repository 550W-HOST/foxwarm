using System.Text.Json.Nodes;
using Foxwarm.Storage;

namespace Foxwarm.Sessions;

// Copies of a user's message to the Sessions they ticked. Contract:
// docs/code-index/units/webui-composer-mentions.md
internal sealed partial class SessionManager
{
    /// <summary>Why a Session can't receive a copy now, or null.</summary>
    internal string? NotifyProblem(string id) =>
        Catalog.Get(id) is not { } row || IsDeletionClaimed(id) ? "unavailable"
        : SessionCatalog.Flag(row["archived"]) ? "archived"
        : agents.FrozenForTransfer(SessionCatalog.Text(row["agent"])!) ? "frozen"
        : null;

    private static JsonObject? NextNotify(SessionOwner owner) =>
        owner.Entry.WithState(state => (state.Meta[NotifiedSessions.Pending] as JsonArray)?[0]?.DeepClone() as JsonObject);

    private static bool HasNotify(SessionOwner owner) =>
        owner.Entry.WithState(state => state.Meta.ContainsKey(NotifiedSessions.Pending));

    // Detached: the save lane or startup calls this, and a delivery loads and commits another Session.
    private void StartNotifyDeliveries(SessionOwner owner)
    {
        if (Accepting && HasNotify(owner))
            TrackNotification(Task.Run(() => DeliverNotifiedAsync(owner)));
    }

    private async Task DeliverNotifiedAsync(SessionOwner source)
    {
        // A moved Session continues when its new owner loads.
        using var use = TryUseOwner(source);
        if (use is null)
            return;
        await source.NotifyGate.WaitAsync();
        try
        {
            while (Accepting && NextNotify(source) is { } row)
            {
                var id = SessionWait.Text(row["id"])!;
                var target = SessionWait.Strings(row["sessions"])[0];
                JsonObject? notice = null;
                try
                {
                    await DeliverNotifiedAsync(source, row, target);
                }
                catch (Exception) when (!Accepting)
                {
                    return;
                }
                catch (Exception error)
                {
                    if (error is not NotifyUnavailableException)
                        MainLog.Diagnostic("Message copy failed: " + MainLog.SafeFailure(error), failure: true);
                    var reason = (error as NotifyUnavailableException)?.Reason ?? "failed";
                    notice = SessionNotices.Create("session", "Message not delivered",
                        $"The message didn't reach Session {target}.", error.Message);
                    // The message itself was handled, so this isn't the Session's own failure.
                    notice["__meta"]!["sessionNotice"]!["severity"] = "warning";
                    notice["__meta"]!["notifyFailure"] = new JsonObject
                    {
                        ["sessionId"] = target,
                        ["seq"] = row["seq"]?.DeepClone(),
                        ["name"] = SessionCatalog.Text(Catalog.Get(target)?["displayName"]),
                        ["reason"] = reason,
                    };
                }
                await source.Entry.SaveLane.SettleNotifyAsync(id, target, notice);
                source.Entry.InvokeCommitted(source.Entry.Snapshot());
            }
        }
        catch (Exception error)
        {
            // Still recorded; the next copy or load tries again, and the receipt prevents a second copy.
            MainLog.Diagnostic("Message copy state: " + MainLog.SafeFailure(error), failure: true);
        }
        finally
        {
            source.NotifyGate.Release();
        }
    }

    private async Task DeliverNotifiedAsync(SessionOwner source, JsonObject row, string requested)
    {
        var id = SessionCatalog.Text(Catalog.Resolve(requested)["sessionId"]) ?? requested;
        void Check()
        {
            if (!Accepting)
                throw new HostShuttingDownException();
            if (NotifyProblem(id) is { } problem)
                throw new NotifyUnavailableException(requested, problem);
        }
        if (NotifyProblem(id) is "unavailable")
            throw new NotifyUnavailableException(requested, "unavailable");
        using var use = await UseRequiredAsync(id);
        var target = use.Owner;
        // Delivered before a restart, whatever has happened to the Session since.
        if (target.Entry.SaveLane.HasNotified(SessionWait.Text(row["id"])!))
            return;
        Check();
        // A stored attachment's path is relative to the reading Agent's own files.
        if (AgentStore is { } store && target.Agent != source.Agent)
            foreach (var file in SessionWait.Strings(row["files"]))
                if (!store.FileExists(target.Agent, file))
                    await store.WriteAsync(target.Agent, file,
                        (await store.ReadAsync(source.Agent, file, admissionStop.Token)).Bytes, 0, admissionStop.Token);
        var seq = (long)SessionWait.Number(row["seq"])!.Value;
        var author = row["author"] as JsonObject;
        var item = new QueueItem(
            QueueItemType.User,
            SessionBoundary.ChannelInput(
                row["parts"]!.AsArray().OfType<JsonObject>().ToArray(),
                "webui",
                Clock.Zone,
                author,
                NotifiedSessions.TargetNote(source.Id, seq),
                (source.Id, seq)
            ),
            OpenFields: InputSender.With(
                new JsonObject
                {
                    ["userInput"] = true,
                    ["receivedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                    [NotifiedSessions.Source] = new JsonObject { ["sessionId"] = source.Id, ["seq"] = seq },
                },
                row[InputSender.Field] as JsonObject,
                author
            )
        );
        await WaitForIdentityMutationAsync(target.Id);
        await target.Registry.Ingress.EnqueueNotifiedAsync(target.Id, item, SessionWait.Text(row["id"])!, Check);
        Overview.MessageDelivered(target.Id, source.Id, null, null);
    }
}
