using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;

namespace Foxwarm.Tests;

public sealed partial class McpNotificationTests
{
    [Fact]
    public async Task Same_context_GET_disconnect_reconnect_drops_offline_sends_and_does_not_replay()
    {
        using var disconnect = new CancellationTokenSource();
        var ended = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var reconnect = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var gets = 0;
        await using var peer = await InboundMcpFixture.CreateAsync(configure: app =>
            app.Use(
                async (http, next) =>
                {
                    if (http.Request.Method != "GET")
                    {
                        await next(http);
                        return;
                    }
                    var index = Interlocked.Increment(ref gets);
                    using var abort = index == 1 ? disconnect.Token.Register(http.Abort) : default;
                    if (index > 1)
                        await reconnect.Task.WaitAsync(http.RequestAborted);
                    try
                    {
                        await next(http);
                    }
                    finally
                    {
                        if (index == 1)
                            ended.TrySetResult();
                    }
                }
            )
        );
        await using var f = await OutboundMcpFixture.CreateAsync();
        await Connect(f, peer);
        Assert.Equal("receiving", State(await Notifications(f, "start")));
        var target = Target(
            await f.CallAsync(f.First, "foxwarm_session", Send(peer.Target.Id, "one"))
        );
        Assert.Null((await Reply(peer, target, "before"))!["error"]);
        await Until(() => Queue(f.First).Length == 1);
        disconnect.Cancel();
        await ended.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await Until(() =>
            State(Notifications(f, "status").GetAwaiter().GetResult()) == "disconnected"
        );
        Assert.NotNull((await Reply(peer, target, "offline"))!["error"]);
        Assert.NotNull(
            (await f.CallAsync(f.First, "foxwarm_session", Send(peer.Target.Id, "offline-input")))![
                "error"
            ]
        );
        Assert.Single(Queue(peer.Target));
        reconnect.TrySetResult();
        await Until(() =>
            State(Notifications(f, "status").GetAwaiter().GetResult()) == "receiving"
        );
        Assert.Equal(
            target,
            Target(
                await f.CallAsync(f.First, "foxwarm_session", Send(peer.Target.Id, "same-context"))
            )
        );
        Assert.Null((await Reply(peer, target, "after"))!["error"]);
        await Until(() => Queue(f.First).Length == 2);
        Assert.Equal(
            new[] { "before", "after" },
            Queue(f.First).Select(item => item.Parts![1]["text"]!.GetValue<string>())
        );
        Assert.Equal(2, gets);
    }
}
