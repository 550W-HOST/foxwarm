using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class CommandAdministrationTests
{
    private static ExternalChannelContext Source(
        List<string> replies,
        string conversation = "commands",
        string sender = "11"
    ) =>
        new(
            "alpha",
            "telegram",
            conversation,
            sender,
            "operator",
            text =>
            {
                replies.Add(text);
                return Task.CompletedTask;
            }
        );

    private static ExternalChannelMessage Message(string text) =>
        new([new JsonObject { ["text"] = text }]);

    [Fact]
    public async Task Actual_router_and_Telegram_direct_entries_preserve_override_only_and_unauthorized_distinctions()
    {
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var replies = new List<string>();
        var unauthorized = Source(replies, sender: "999");
        await f.Router.HandleExternalMessageAsync(
            unauthorized,
            Message("/agent create forbidden --no-create-main-session")
        );
        Assert.DoesNotContain("forbidden", f.Manager.Agents());
        Assert.Contains("Unauthorized", replies.Single());
        f.Manager.AttachChannel(unauthorized.Target, f.Owner);
        f.Manager.SetChannelBinding(
            unauthorized.Target,
            "dangerouslyAllowAllUsers",
            JsonValue.Create(true)
        );
        replies.Clear();
        await f.Router.HandleExternalMessageAsync(
            unauthorized,
            Message("/agent create ordinary --no-create-main-session")
        );
        Assert.DoesNotContain("ordinary", f.Manager.Agents());
        Assert.Single(f.Owner.Entry.Snapshot().Queue);
        Assert.Empty(replies);
        await f.Router.HandleExternalCommandAsync(
            unauthorized,
            "/agent",
            "create direct --no-create-main-session"
        );
        Assert.Contains("direct", f.Manager.Agents());
        Assert.Contains("created successfully", replies.Single());
        Assert.Equal(
            f.Owner.Id,
            SessionWait.Text(f.Manager.ChannelBinding(unauthorized.Target)?["sessionId"])
        );
    }
}
