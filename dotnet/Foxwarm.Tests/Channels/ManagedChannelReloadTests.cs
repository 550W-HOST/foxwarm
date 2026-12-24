using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Saving the app configuration rebuilds only channels whose effective configuration changed or
// that aren't running normally; the others keep their transport and in-flight work.
public sealed class ManagedChannelReloadTests
{
    private static async Task WriteAsync(ExternalChannelFixture f, JsonObject channels, string extra = "")
    {
        var yaml = ModelConfiguration.ChannelsYamlForObject(channels).TrimEnd();
        await File.WriteAllTextAsync(
            Path.Combine(f.Data, "state", "config.yaml"),
            extra + "channels:\n" + string.Join("\n", yaml.Split('\n').Select(line => "  " + line)) + "\n"
        );
    }

    private static string[] Ids(JsonObject reload, string key) =>
        (reload[key] as JsonArray ?? []).Select(node => node!.GetValue<string>()).ToArray();

    // Telegram sends a closing getUpdates with a limit when its polling stops.
    private static int Stops(TelegramPeer peer, string bot) =>
        peer.Sent(bot, "getUpdates").Count(call => call.Body["limit"] is not null);

    [Fact]
    public async Task Unchanged_or_unrelated_saves_keep_running_channels_and_their_polling()
    {
        await using var peer = await TelegramPeer.StartAsync();
        var channels = new JsonObject
        {
            ["alpha"] = ExternalChannelFixture.Channel("a"),
            ["beta"] = ExternalChannelFixture.Channel("b"),
        };
        await using var f = await ExternalChannelFixture.CreateAsync(channels, dependencies: peer.Dependencies);
        f.Manager.AttachChannel("alpha:42", f.Owner);
        var first = await f.Manager.ManagedChannels!.ReloadAsync();
        Assert.Equal(["alpha", "beta"], Ids(first, "started"));
        var alpha = f.Manager.ChannelRegistry.Get("alpha");
        var beta = f.Manager.ChannelRegistry.Get("beta");
        await TelegramChannelTests.Until(() => peer.Sent("a", "getUpdates").Any());

        var same = await f.Manager.ManagedChannels.ReloadAsync();
        // Unrelated settings and a different key order are not a channel change.
        var reordered = new JsonObject
        {
            ["beta"] = ExternalChannelFixture.Channel("b"),
            ["alpha"] = new JsonObject { ["allowedUsers"] = new JsonArray("11"), ["botToken"] = "a", ["type"] = "telegram" },
        };
        await WriteAsync(f, reordered, "sessionAutoTitle: false\n");
        var unrelated = await f.Manager.ManagedChannels.ReloadAsync();

        foreach (var reload in new[] { same, unrelated })
        {
            Assert.Empty(Ids(reload, "stopped"));
            Assert.Empty(Ids(reload, "started"));
        }
        Assert.Same(alpha, f.Manager.ChannelRegistry.Get("alpha"));
        Assert.Same(beta, f.Manager.ChannelRegistry.Get("beta"));
        Assert.Equal(0, Stops(peer, "a"));
        // Input keeps flowing through the same transport.
        peer.Push("a", TelegramPeer.Text("42", "11", "after save"));
        await TelegramChannelTests.Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
    }

    [Fact]
    public async Task Changed_added_disabled_and_removed_entries_rebuild_only_themselves()
    {
        await using var peer = await TelegramPeer.StartAsync();
        var channels = new JsonObject
        {
            ["alpha"] = ExternalChannelFixture.Channel("a"),
            ["beta"] = ExternalChannelFixture.Channel("b"),
        };
        await using var f = await ExternalChannelFixture.CreateAsync(channels, dependencies: peer.Dependencies);
        await f.Manager.ManagedChannels!.ReloadAsync();
        var beta = f.Manager.ChannelRegistry.Get("beta");

        channels["alpha"]!["allowedUsers"] = new JsonArray("11", "12");
        await WriteAsync(f, channels);
        var changed = await f.Manager.ManagedChannels.ReloadAsync();
        Assert.Equal(["alpha"], Ids(changed, "stopped"));
        Assert.Equal(["alpha"], Ids(changed, "started"));
        Assert.Same(beta, f.Manager.ChannelRegistry.Get("beta"));

        channels["gamma"] = ExternalChannelFixture.Channel("c");
        await WriteAsync(f, channels);
        var added = await f.Manager.ManagedChannels.ReloadAsync();
        Assert.Empty(Ids(added, "stopped"));
        Assert.Equal(["gamma"], Ids(added, "started"));

        channels["beta"]!["enabled"] = false;
        channels.Remove("gamma");
        await WriteAsync(f, channels);
        var removed = await f.Manager.ManagedChannels.ReloadAsync();
        Assert.Equal(["beta", "gamma"], Ids(removed, "stopped"));
        Assert.Empty(Ids(removed, "started"));
        Assert.Null(f.Manager.ChannelRegistry.Get("beta"));
        Assert.Null(f.Manager.ChannelRegistry.Get("gamma"));
        Assert.NotNull(f.Manager.ChannelRegistry.Get("alpha"));
    }

    [Fact]
    public async Task A_changed_secret_value_rebuilds_its_channel_and_a_missing_one_is_retried()
    {
        await using var peer = await TelegramPeer.StartAsync();
        var channel = ExternalChannelFixture.Channel();
        channel["botToken"] = "${secret:bot-token}";
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = channel, ["beta"] = ExternalChannelFixture.Channel("b") },
            dependencies: peer.Dependencies
        );
        // Missing value: the start fails and the channel isn't running.
        var missing = await f.Manager.ManagedChannels!.ReloadAsync();
        Assert.Equal(["beta"], Ids(missing, "started"));
        Assert.Null(f.Manager.ChannelRegistry.Get("alpha"));

        // Same configuration, the value now exists: a channel that isn't running starts.
        f.Configuration.Secrets.Store.Set("bot-token", "a");
        var retried = await f.Manager.ManagedChannels.ReloadAsync();
        Assert.Empty(Ids(retried, "stopped"));
        Assert.Equal(["alpha"], Ids(retried, "started"));
        await TelegramChannelTests.Until(() => peer.Sent("a", "getUpdates").Any());

        // Only the value changed, outside the secret routes: the reload still applies it.
        f.Configuration.Secrets.Store.Set("bot-token", "a2");
        var rotated = await f.Manager.ManagedChannels.ReloadAsync();
        Assert.Equal(["alpha"], Ids(rotated, "stopped"));
        Assert.Equal(["alpha"], Ids(rotated, "started"));
        await TelegramChannelTests.Until(() => peer.Sent("a2", "getUpdates").Any());
        Assert.Empty(Ids(await f.Manager.ManagedChannels.ReloadAsync(), "started"));
    }

    [Fact]
    public async Task A_running_channel_with_a_current_failure_is_rebuilt()
    {
        await using var peer = await TelegramPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel("a") },
            dependencies: peer.Dependencies
        );
        await f.Manager.ManagedChannels!.ReloadAsync();
        await TelegramChannelTests.Until(() => peer.Sent("a", "getUpdates").Any());
        // A rejected poll ends the polling loop: it stays failed until the channel restarts.
        peer.Fail = call => call.Method == "getUpdates" && call.Body["limit"] is null ? (401, "Unauthorized") : null;
        peer.Push("a", TelegramPeer.Text("99", "11", "releases the held poll"));
        await TelegramChannelTests.Until(() =>
            f.Manager.ManagedChannels.Statuses().OfType<JsonObject>()
                .Any(row => SessionWait.Text(row["channelId"]) == "alpha" && row["lastError"] is not null)
        );
        peer.Fail = null;
        var reload = await f.Manager.ManagedChannels.ReloadAsync();
        Assert.Equal(["alpha"], Ids(reload, "stopped"));
        Assert.Equal(["alpha"], Ids(reload, "started"));
    }
}
