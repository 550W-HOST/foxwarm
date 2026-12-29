using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public abstract partial class ArchiveStoreContractTests
{
    private static JsonObject Notice(long seq) => Said("user", seq, new JsonObject
    {
        ["system"] = "<foxwarm-system kind=\"event\" type=\"background-process-finished\">\n[calm-river] Finished\n</foxwarm-system>",
    });

    // The activity rows that carry files, as "row's last message: files", for a page over
    // messages whose tool rows each changed one file named after their sequence.
    private static string[] Changed(IArchiveSession store, IReadOnlyList<JsonObject> messages, ConversationQuery query, bool busy = false)
    {
        var tools = messages.Where(message => (string?)message["role"] == "tool").Select(ConversationMessage.Seq).ToArray();
        var reader = new ConversationHistory(store, SessionAuthorityContractTests.Snapshot("parent",
            SessionAuthorityContractTests.History(messages.ToArray()), messages.Max(ConversationMessage.Seq) + 1),
            ranges => ranges.Select(range => tools.Where(seq => seq >= range.First && seq <= range.Last).ToArray())
                .Select(found => found.Length == 0 ? null : new JsonObject { ["names"] = string.Join(',', found) }).ToArray());
        var page = reader.Page(query, new(), timing: new ConversationTimingContext
        {
            RuntimeState = new JsonObject { ["busy"] = busy }, Now = 1_000_000,
        })!;
        return page["rows"]!.AsArray().Where(row => row!["activity"]?["files"] is not null)
            .Select(row => $"{row!["lastSeq"]}: {row["activity"]!["files"]!["names"]}").ToArray();
    }

    [Fact]
    public async Task Changed_files_follow_the_last_activity_of_each_finished_turn()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        JsonObject[] messages =
        [
            Said("user", 1, Text("write the notes")),
            TimedReply(2, 1100, 1900, CallPart("a")),
            Said("tool", 3, ResultPart("a")),
            // Progress text and a notice during the turn don't end it.
            TimedReply(4, 3100, 3900, Text("half done"), CallPart("b")),
            Said("tool", 5, ResultPart("b")),
            Notice(6),
            TimedReply(7, 6100, 6900, CallPart("c")),
            Said("tool", 8, ResultPart("c")),
            TimedReply(9, 8100, 8900, Text("done")),
            // A notice after the reply wakes the Session: a turn of its own.
            Notice(10),
            TimedReply(11, 10100, 10900, CallPart("d")),
            Said("tool", 12, ResultPart("d")),
            TimedReply(13, 12100, 12900, Text("updated")),
            Said("user", 14, Text("one more")),
            TimedReply(15, 14100, 14900, CallPart("e")),
            Said("tool", 16, ResultPart("e")),
        ];
        string[] finished = ["9: 3,5,8", "13: 12"];
        Assert.Equal(finished, Changed(store, messages, new(), busy: true));
        Assert.Equal([.. finished, "16: 16"], Changed(store, messages, new()));
        // An interrupted turn keeps its files when the next input arrives.
        Assert.Equal([.. finished, "16: 16"], Changed(store, [.. messages, Said("user", 17, Text("continue"))], new(), busy: true));
    }

    [Fact]
    public async Task Changed_files_of_a_long_turn_reach_back_before_the_loaded_page()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        var messages = new List<JsonObject> { Said("user", 1, Text("first")), TimedReply(2, 1100, 1900, CallPart("x")),
            Said("tool", 3, ResultPart("x")), TimedReply(4, 3100, 3900, Text("answer")), Said("user", 5, Text("second")) };
        for (long seq = 6; seq < 206; seq += 2)
        {
            messages.Add(TimedReply(seq, seq * 1000 - 900, seq * 1000 - 100, Text("progress"), CallPart($"c{seq}")));
            messages.Add(Said("tool", seq + 1, ResultPart($"c{seq}")));
        }
        messages.Add(TimedReply(206, 206000, 206500, Text("done")));
        store.WriteMessages(messages.Select(message => ArchiveMessageRecord.Create("parent", "main",
            ConversationMessage.Seq(message), (long)ConversationMessage.Time(message)!.Value, message)).ToArray());
        var files = Assert.Single(Changed(store, messages, new(6)));
        Assert.Equal("206: " + string.Join(',', Enumerable.Range(3, 100).Select(i => i * 2 + 1)), files);
    }
}
