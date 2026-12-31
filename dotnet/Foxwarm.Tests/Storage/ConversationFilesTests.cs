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

    private static JsonObject Receipt(long seq, string id, long? turn)
    {
        var part = ResultPart(id);
        if (turn is { } start) part["functionResponse"]!["__meta"] = new JsonObject { [ConversationFiles.Field] = start };
        return Said("tool", seq, part);
    }

    // The activity rows that carry files, as "row's last message: files", for a page over
    // messages whose tool rows each changed one file named after their sequence.
    private static string[] Changed(IArchiveSession store, IReadOnlyList<JsonObject> messages, ConversationQuery query,
        long? running = null, ConversationOptions? options = null)
    {
        var tools = messages.Where(message => (string?)message["role"] == "tool").Select(ConversationMessage.Seq).ToArray();
        var reader = new ConversationHistory(store, SessionAuthorityContractTests.Snapshot("parent",
            SessionAuthorityContractTests.History(messages.ToArray()), messages.Max(ConversationMessage.Seq) + 1),
            ranges => ranges.Select(range => tools.Where(seq => seq >= range.First && seq <= range.Last).ToArray())
                .Select(found => found.Length == 0 ? null : new JsonObject { ["names"] = string.Join(',', found) }).ToArray());
        var page = reader.Page(query, options ?? new(), timing: new ConversationTimingContext
        {
            RuntimeState = new JsonObject { ["busy"] = running is not null }, TurnStart = running, Now = 1_000_000,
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
            Receipt(3, "a", 3),
            // Progress text, a notice and another message during the turn don't end it.
            TimedReply(4, 3100, 3900, Text("half done"), CallPart("b")),
            Receipt(5, "b", 3),
            Notice(6),
            Said("user", 7, Text("and the guide")),
            TimedReply(8, 7100, 7900, CallPart("c")),
            Receipt(9, "c", 3),
            TimedReply(10, 9100, 9900, Text("done")),
            Notice(11),
            TimedReply(12, 11100, 11900, CallPart("d")),
            Receipt(13, "d", 13),
            TimedReply(14, 13100, 13900, Text("updated")),
            Said("user", 15, Text("one more")),
            TimedReply(16, 15100, 15900, CallPart("e")),
            Receipt(17, "e", 17),
        ];
        string[] finished = ["10: 3,5,9", "14: 13"];
        Assert.Equal(finished, Changed(store, messages, new(), running: 17));
        // An interrupted turn has no closing message.
        Assert.Equal([.. finished, "17: 17"], Changed(store, messages, new()));
        Assert.Equal([.. finished, "17: 17"], Changed(store, [.. messages, Said("user", 18, Text("continue"))], new()));
        // Turns recorded without their start have no files.
        Assert.Empty(Changed(store, [Said("user", 1, Text("old")), TimedReply(2, 1100, 1900, CallPart("a")), Receipt(3, "a", null), TimedReply(4, 3100, 3900, Text("done"))], new()));
    }

    [Fact]
    public async Task An_activity_joined_over_hidden_reports_lists_the_files_of_all_its_turns_once_they_end()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        var report = Said("user", 6, new JsonObject
        {
            ["system"] = "<foxwarm-message type=\"inter-agent\" sourceSessionId=\"parent/child\">\nready\n</foxwarm-message>",
        });
        JsonObject[] messages =
        [
            Said("user", 1, Text("write both")),
            TimedReply(2, 1100, 1900, CallPart("a")), Receipt(3, "a", 3),
            TimedReply(4, 3100, 3900, CallPart("wait")), Receipt(5, "wait", 3),
            report,
            TimedReply(7, 6100, 6900, CallPart("b")), Receipt(8, "b", 8),
            TimedReply(9, 8100, 8900, Text("done")),
        ];
        Assert.Equal(["5: 3,5", "9: 8"], Changed(store, messages, new()));
        var hidden = new ConversationOptions(Communications: false);
        Assert.Equal(["9: 3,5,8"], Changed(store, messages, new(), options: hidden));
        Assert.Empty(Changed(store, messages[..8], new(), running: 8, options: hidden));
    }

    [Fact]
    public async Task Changed_files_of_a_long_turn_come_once_without_reading_its_start()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        var messages = new List<JsonObject> { Said("user", 1, Text("first")), TimedReply(2, 1100, 1900, CallPart("x")),
            Receipt(3, "x", 3), TimedReply(4, 3100, 3900, Text("answer")), Said("user", 5, Text("second")) };
        for (long seq = 6; seq < 206; seq += 2)
        {
            messages.Add(TimedReply(seq, seq * 1000 - 900, seq * 1000 - 100, Text("progress"), CallPart($"c{seq}")));
            messages.Add(Receipt(seq + 1, $"c{seq}", 7));
            // Several messages from people in a row, then work again.
            if (seq == 150)
                for (var more = 0; more < 6; more++) messages.Add(Said("user", ++seq + 1, Text("more")));
        }
        var last = ConversationMessage.Seq(messages[^1]) + 1;
        messages.Add(TimedReply(last, last * 1000 - 900, last * 1000 - 100, Text("done")));
        store.WriteMessages(messages.Select(message => ArchiveMessageRecord.Create("parent", "main",
            ConversationMessage.Seq(message), (long)ConversationMessage.Time(message)!.Value, message)).ToArray());
        var expected = $"{last}: " + string.Join(',', messages.Where(message => (string?)message["role"] == "tool")
            .Select(ConversationMessage.Seq).Where(seq => seq > 5));
        Assert.Equal(expected, Assert.Single(Changed(store, messages, new(6))));
        // Pages inside the turn have none, wherever they are cut.
        for (long seq = 100; seq < 180; seq += 3)
            Assert.Empty(Changed(store, messages, new(6, Around: seq)));
    }

    [Fact]
    public async Task A_page_cut_before_an_early_fragment_or_a_retry_leaves_the_files_to_the_turns_last_activity()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        JsonObject Report(long seq) => Said("user", seq, new JsonObject
        {
            ["system"] = "<foxwarm-message type=\"inter-agent\" sourceSessionId=\"parent/child\">\nready\n</foxwarm-message>",
        });
        var early = TimedReply(10, 9100, 9900, Text("Now the second file."));
        early["__meta"]!["llmSegment"] = new JsonObject { ["outputStart"] = 0, ["complete"] = false };
        var call = TimedReply(11, 9100, 10900, CallPart("b"));
        call["__meta"]!["llmRequestId"] = "request-10";
        call["__meta"]!["llmSegment"] = new JsonObject { ["outputStart"] = 1, ["complete"] = true };
        var retry = Said("model", 9, Text("Request failed; retrying"));
        retry["__meta"]!["noticeType"] = "llm-retry";
        retry["__meta"]!["retry"] = new JsonObject { ["final"] = false };
        JsonObject[] messages =
        [
            Said("user", 1, Text("write both")),
            TimedReply(2, 1100, 1900, CallPart("a")), Receipt(3, "a", 3),
            Report(4), Report(5), Report(6), Report(7), Report(8), retry,
            early, call, Receipt(12, "b", 3),
            TimedReply(13, 12100, 12900, Text("done")),
        ];
        Assert.Equal("13: 3,12", Assert.Single(Changed(store, messages, new())));
        for (long seq = 1; seq < 9; seq++)
            for (var limit = 1; limit < 6; limit++)
                Assert.DoesNotContain(Changed(store, messages, new(limit, Around: seq)), line => line.StartsWith("3:", StringComparison.Ordinal));
        // Paging back from every row gives the files once.
        var full = new ConversationHistory(store, SessionAuthorityContractTests.Snapshot("parent",
            SessionAuthorityContractTests.History(messages), 14)).Page(new(), new())!["rows"]!.AsArray();
        foreach (var row in full)
            Assert.DoesNotContain(Changed(store, messages, new(2, Before: (string)row!["key"]!)), line => line.StartsWith("3:", StringComparison.Ordinal));
    }
}
