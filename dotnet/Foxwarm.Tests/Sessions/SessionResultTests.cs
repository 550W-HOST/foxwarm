using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Tests;

// Which turns leave the user a new result, and what each viewer has seen of them.
public sealed class SessionResultTests
{
    private const string Typed = "Check the build";
    private const string Channel = "<foxwarm-message type=\"channel\" channelInstanceId=\"team-chat\" channelTargetId=\"c1\">\nHi\n</foxwarm-message>";
    private const string Timer = "<foxwarm-message type=\"timer\" timerId=\"t1\">\nDaily report\n</foxwarm-message>";
    private const string Parent = "<foxwarm-message type=\"inter-agent\" sourceSessionId=\"lead\">\nDo it\n</foxwarm-message>";
    private const string Notice = "<foxwarm-system kind=\"event\" type=\"background-process-finished\">\nDone\n</foxwarm-system>";

    private static QueueItem Input(string text) => new(QueueItemType.User, [new JsonObject { ["text"] = text }]);

    private static async Task<double?> Turn(SessionOwner owner, IChatService chat, bool completed, params string[] inputs)
    {
        var before = SessionWait.Number(owner.Entry.Snapshot().Meta["lastResultAt"]);
        await Task.Delay(5);
        var host = new LocalSessionTurnHost(owner.Entry, owner.Registry.Store, chat, owner.Registry.HostFor(owner.Id).RuntimeTools);
        Assert.True(await host.TryClaimBusyAsync());
        foreach (var input in inputs)
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, Input(input));
        await host.AppendQueuedInputsAsync(owner.Entry.WithState(state => state.Queue.ToArray()));
        await host.ChatAsync("turn");
        await host.ReleaseBusyAsync(releaseHeld: completed);
        var after = owner.Metadata().LastResultAt;
        return after == before ? null : after;
    }

    private static ActivityIndexTests.ScriptedChat Reply() => new();

    [Fact]
    public async Task A_finished_turn_with_a_reply_is_a_result_unless_someone_else_reads_it()
    {
        await using var f = await ActivityIndexTests.Fixture.Create();
        var top = f.Owner;
        Assert.Null(top.Metadata().LastResultAt);
        Assert.NotNull(await Turn(top, Reply(), true, Typed));
        Assert.NotNull(await Turn(top, Reply(), true, Timer));
        Assert.NotNull(await Turn(top, Reply(), true, Notice));
        Assert.Null(await Turn(top, Reply(), true, Channel));
        // A notice goes on with the input it followed.
        Assert.Null(await Turn(top, Reply(), true, Notice));
        Assert.NotNull(await Turn(top, Reply(), true, Channel, Typed));
        // Stopped, failed and waiting turns end nothing.
        Assert.Null(await Turn(top, Reply(), false, Typed));

        var child = await f.Manager.CreateNamedAsync("main", "child", null, null, parentSessionId: top.Id);
        Assert.Null(await Turn(child, Reply(), true, Parent));
        Assert.Null(await Turn(child, Reply(), true, Timer));
        Assert.NotNull(await Turn(child, Reply(), true, Typed));
        Assert.NotNull(await Turn(child, Reply(), true, Parent, Typed));

        // The list, its change signal and a reloaded Session carry the time.
        var result = child.Metadata().LastResultAt;
        Assert.Equal(result, SessionWait.Number(f.Manager.CatalogPresentations([child.Id], true)[0]["lastResultAt"]));
        Assert.Equal(result, SessionWait.Number((await child.Registry.Store.LoadAsync(child.Id))!.Meta["lastResultAt"]));
    }

    [Fact]
    public async Task Each_viewer_sees_results_once_from_their_first_visit_on()
    {
        using var temp = new TempDirectory();
        var document = new FileStateDocuments(temp.Path).Open(StateDocumentName.SessionSeen);
        var seen = new SessionSeen(document);
        var changes = new List<string>();
        seen.Changed += (viewer, id, at) => changes.Add($"{viewer} {id}");
        var since = (long)SessionWait.Number(seen.Read("instance")["since"])!;
        await Task.Delay(5);
        seen.Read("account:sam");

        seen.Mark("instance", "report", since);
        Assert.Empty(changes);
        seen.Mark("instance", "report", since + 10);
        var written = document.ReadText();
        seen.Mark("instance", "report", since + 10);
        seen.Mark("instance", "report", since + 5);
        Assert.Equal(["instance report"], changes);
        Assert.Equal(written, document.ReadText());
        Assert.Empty(seen.Read("account:sam")["seen"]!.AsObject());

        seen.Rename("report", "weekly");
        var reopened = new SessionSeen(document);
        Assert.Equal(since, SessionWait.Number(reopened.Read("instance")["since"]));
        Assert.Equal(since + 10, SessionWait.Number(reopened.Read("instance")["seen"]!["weekly"]));
        reopened.Forget("weekly");
        Assert.Empty(new SessionSeen(document).Read("instance")["seen"]!.AsObject());
    }

    [Fact]
    public async Task Renaming_and_deleting_a_session_carries_and_drops_what_was_seen()
    {
        await using var f = await ActivityIndexTests.Fixture.Create();
        var since = (long)SessionWait.Number(f.Manager.Seen.Read("instance")["since"])!;
        f.Manager.Seen.Mark("instance", f.Owner.Id, since + 10);
        await f.Manager.MoveIdentityAsync(f.Owner, new() { ["newSessionId"] = "renamed" });
        Assert.Equal([f.Owner.Id], f.Manager.Seen.Read("instance")["seen"]!.AsObject().Select(pair => pair.Key));
        await f.Manager.DeleteAsync(f.Owner.Id);
        Assert.Empty(f.Manager.Seen.Read("instance")["seen"]!.AsObject());
    }
}
