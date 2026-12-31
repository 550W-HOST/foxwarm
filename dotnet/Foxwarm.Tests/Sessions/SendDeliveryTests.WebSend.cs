using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class SendDeliveryTests
{
    [Fact]
    public async Task Closing_during_a_strict_commit_observes_the_result_before_allowing_a_retry()
    {
        var rig = new Rig();
        var instance = await rig.Entry.SaveLane.WebSendInstanceAsync(() => { });
        var id = $"{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{Guid.NewGuid():N}";
        var send = new WebSend(instance + ":sender", "sender", id, 1);
        Task<bool> Post() => rig.Registry.Ingress.EnqueueWebSendAsync("s", Input(id), send, null, QueueDelivery.Now);
        rig.Store.ResetCommitSignal("s");
        rig.Store.Hold("s");
        var post = Post();
        await rig.Store.WaitForCommitAsync("s").WaitAsync(TimeSpan.FromSeconds(5));
        var close = rig.Entry.SaveLane.CloseWebSendAsync(send, () => { });
        Assert.False(close.IsCompleted);
        Assert.Empty(rig.Entry.Snapshot().Queue);
        Assert.Equal(0, rig.Triggers);
        rig.Store.Release("s");
        Assert.True(await post);
        Assert.True(await close);
        Assert.Equal(1, rig.Triggers);
        await rig.Run();
        Assert.Empty(rig.Entry.Snapshot().Queue);
        Assert.False(await Post());
        Assert.Empty(rig.Entry.Snapshot().Queue);
        Assert.Equal(1, rig.Triggers);
    }

    [Fact]
    public async Task Precommit_errors_leave_no_receipt_but_postcommit_errors_still_run_the_message_once()
    {
        var rig = new Rig();
        var ingress = rig.Registry.Ingress;
        var instance = await rig.Entry.SaveLane.WebSendInstanceAsync(() => { });
        var id = $"{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{Guid.NewGuid():N}";
        var send = new WebSend(instance + ":sender", "sender", id, 1);
        Task<bool> Post() => ingress.EnqueueWebSendAsync("s", Input(id), send, null, QueueDelivery.Now);
        Task<bool> Close() => rig.Entry.SaveLane.CloseWebSendAsync(send, () => { });

        rig.Store.Fail("s", new IOException(), SaveKind.Strict);
        await Assert.ThrowsAsync<IOException>(Post);
        await Assert.ThrowsAsync<IOException>(Close);
        Assert.Empty(rig.Entry.Snapshot().Queue);
        Assert.Equal(0, rig.Triggers);
        rig.Store.Fail("s", new AuthorityCommittedException("sync", new IOException()), SaveKind.Strict);
        Assert.False(await Close());
        Assert.False(await Close());
        await Assert.ThrowsAsync<WebSendConflict>(Post);

        send = send with { Attempt = 2 };
        Assert.True(await Post());
        Assert.Equal(1, rig.Triggers);
        Assert.Single(rig.Entry.Snapshot().Queue);
        Assert.True(await Close());
        Assert.False(await Post());
        rig.Store.ClearFailure("s", SaveKind.Strict);
        await rig.Run();
        Assert.True(Rig.Contains(Assert.Single(rig.Chat.Calls), id));
        Assert.Empty(rig.Entry.Snapshot().Queue);
        Assert.Equal(1, rig.Triggers);
    }
}
