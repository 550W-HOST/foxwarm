using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed class InitialChannelStartupTests
{
    private static TaskCompletionSource Signal() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static async Task<(MainHost Host, ModelConfiguration Config)> MainAsync(
        TempDirectory temp,
        JsonObject channels,
        ChannelTransportDependencies dependencies
    )
    {
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        Directory.CreateDirectory(work);
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            new JsonObject { ["vector"] = false, ["channels"] = channels }.ToJsonString()
        );
        var config = new ModelConfiguration(data);
        var settings = await HttpServerSettings.CaptureDesktopAsync(data);
        var host = await MainHost.CreateAsync(
            [],
            data,
            work,
            config,
            settings,
            null,
            channelDependencies: dependencies
        );
        return (host, config);
    }

    private static JsonObject Status(ModelConfiguration config, string id) =>
        config
            .ManagedChannels!.Statuses()
            .OfType<JsonObject>()
            .Single(row => row["channelId"]!.ToString() == id);

    [Fact]
    public async Task Normal_Main_starts_Telegram_while_QQ_is_pending_and_stop_owns_the_pending_initializer()
    {
        using var temp = new TempDirectory();
        await using var qq = await QQBotPeer.StartAsync();
        await using var telegram = await TelegramPeer.StartAsync();
        var qqReached = Signal();
        var release = Signal();
        var lateReply = Signal();
        var telegramReached = Signal();
        qq.Respond = async call =>
        {
            if (call.Path != "/app/getAppAccessToken")
                return null;
            qqReached.TrySetResult();
            await release.Task;
            lateReply.TrySetResult();
            return Results.Json(new { access_token = "late-fixture-token", expires_in = 7200 });
        };
        telegram.Respond = call =>
        {
            if (call.Method == "getUpdates")
                telegramReached.TrySetResult();
            return Task.FromResult<IResult?>(null);
        };
        var (host, config) = await MainAsync(
            temp,
            new() { ["qq"] = qq.Config(), ["telegram"] = ExternalChannelFixture.Channel() },
            telegram.Dependencies with
            {
                CreateQQBotHttp = qq.Dependencies.CreateQQBotHttp,
            }
        );
        await using var ownedHost = host;
        var lifetime = host.Lifetime;
        var start = host.StartAsync();
        try
        {
            await Task.WhenAll(qqReached.Task, telegramReached.Task)
                .WaitAsync(TimeSpan.FromSeconds(10));
            await start.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.False(release.Task.IsCompleted);
            await TelegramChannelTests.Until(() =>
                Status(config, "telegram")["running"]!.GetValue<bool>()
            );
            Assert.False(Status(config, "qq")["running"]!.GetValue<bool>());
            lifetime.StopApplication();
            await start.WaitAsync(TimeSpan.FromSeconds(5));
            await host.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));
            release.TrySetResult();
            await lateReply.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.All(
                config.ManagedChannels!.Statuses().OfType<JsonObject>(),
                row => Assert.False(row["running"]!.GetValue<bool>())
            );
            Assert.Equal(0, qq.Connections);
            Assert.DoesNotContain(qq.Calls, call => call.Path == "/gateway");
        }
        finally
        {
            release.TrySetResult();
            lifetime.StopApplication();
            await start;
        }
    }

    [Fact]
    public async Task A_refused_endpoint_isnt_retried_at_startup()
    {
        using var temp = new TempDirectory();
        await using var qq = await QQBotPeer.StartAsync();
        await using var telegram = await TelegramPeer.StartAsync();
        var delays = new ConcurrentQueue<TimeSpan>();
        // Both peers listen on loopback, which the hosted policy refuses; QQ Bot's fixed
        // public endpoints resolve there too.
        var hosted = Foxwarm.Net.EgressPolicy.Hosted().WithTransport(
            (_, _) => Task.FromResult(new[] { System.Net.IPAddress.Loopback }),
            (_, _) => throw new InvalidOperationException("A refused endpoint was connected.")
        );
        var (host, config) = await MainAsync(
            temp,
            new() { ["qq"] = qq.Config(), ["telegram"] = ExternalChannelFixture.Channel() },
            telegram.Dependencies with
            {
                CreateHttp = () => ChannelHttpClients.Single(hosted),
                CreateQQBotHttp = () => QQBotChannel.CreateHttp(hosted),
                Delay = (duration, token) =>
                {
                    delays.Enqueue(duration);
                    return Task.CompletedTask;
                },
            }
        );
        await using var ownedHost = host;
        await host.StartAsync().WaitAsync(TimeSpan.FromSeconds(10));
        await config.ManagedChannels!.StartInitialAsync().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Empty(delays);
        Assert.Empty(telegram.Calls);
        Assert.Empty(qq.Calls);
        foreach (var id in new[] { "qq", "telegram" })
        {
            var status = Status(config, id);
            Assert.False(status["running"]!.GetValue<bool>());
            Assert.Contains("blocked by this deployment's network policy", status["lastError"]!.ToString());
        }
    }
}
