using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    [Fact]
    public void A_recalled_block_spanning_the_same_wall_time_in_a_fold_keeps_both_offsets()
    {
        var zone = TimeZoneInfo.FindSystemTimeZoneById("America/New_York");
        var first = DateTimeOffset.Parse("2024-11-03T05:30:00Z").ToUnixTimeMilliseconds();
        var block = new ArchiveBlockRecord("main", "main", 1, 1, "message", 1, 2, null,
            1, 2, first, first + 3_600_000, "Summary", null, first + 3_600_000);
        var span = ArchiveCoverage.TimeSpan(block, zone);
        Assert.Contains("01:30:00 -0400", span);
        Assert.Contains("01:30:00 -0500", span);
        Assert.Contains("01:30:00 -0400 -> 2024-11-03 01:30:00 -0500", block.ToMessage(zone)["parts"]![0]!["text"]!.ToString());
    }

    [Fact]
    public async Task Changing_the_space_zone_only_dates_new_history_in_the_new_zone()
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(3, (index, stream, _) =>
        {
            var reply = ResponsesWsTests.Response(index + 1);
            if (index == 0)
                reply["output"] = new JsonArray(new JsonObject
                {
                    ["type"] = "function_call",
                    ["call_id"] = "status",
                    ["name"] = "ctl",
                    ["arguments"] = """{"command":"session status"}""",
                });
            return LoopbackResponsesServer.WriteResponseAsync(
                stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(Event(reply))
            );
        });
        await using var manager = await CreateManager(temp.Path, peer.BaseUri,
            capabilities: RuntimeCapabilities.Operator with
            {
                InitialTimeZone = TimeZoneInfo.FindSystemTimeZoneById("Asia/Shanghai"),
                Egress = RuntimeCapabilities.File.Egress,
            });
        var owner = await manager.CreateNamedAsync("main", "dated", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        async Task Input(string text, int expectedRequests)
        {
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, new QueueItem(
                QueueItemType.User,
                SessionBoundary.ChannelInput([new JsonObject { ["text"] = text }], "webui", manager.Clock.Zone)
            ));
            await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
            // Once the turn ends, a missing request would leave RequestAt waiting forever.
            Assert.Equal(expectedRequests, peer.RequestCount);
        }
        await Input("first", 2);
        await manager.ChangeTimeZoneAsync(TimeZoneInfo.Utc);
        await Input("second", 3);
        using var before = JsonDocument.Parse((await peer.RequestAt(1)).Body);
        using var after = JsonDocument.Parse((await peer.RequestAt(2)).Body);
        var first = before.RootElement.GetProperty("input");
        var next = after.RootElement.GetProperty("input");
        Assert.Contains("+0800", first.ToString().Replace("\\u002B", "+"));
        Assert.Contains("function_call_output", first.GetRawText());
        Assert.True(next.GetArrayLength() > first.GetArrayLength());
        for (int i = 0; i < first.GetArrayLength(); i++)
            Assert.Equal(first[i].GetRawText(), next[i].GetRawText());
        Assert.Contains("+0000", next.ToString().Replace("\\u002B", "+"));
        Assert.DoesNotContain("session-settings-changed", next.GetRawText());
    }
}