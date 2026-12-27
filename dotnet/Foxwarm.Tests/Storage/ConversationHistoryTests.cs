using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public abstract partial class ArchiveStoreContractTests
{
    private static JsonObject CallPart(string id) => new()
    {
        ["functionCall"] = new JsonObject
        {
            ["id"] = id, ["name"] = "exec", ["args"] = new JsonObject { ["command"] = "hidden-command" },
        },
    };

    private static JsonObject ResultPart(string id) => new()
    {
        ["functionResponse"] = new JsonObject
        {
            ["name"] = "exec", ["tool_use_id"] = id, ["response"] = new JsonObject { ["output"] = "hidden-output" },
        },
    };

    private static ConversationHistory Conversation(IArchiveSession store, params JsonObject[] messages) =>
        new(store, SessionAuthorityContractTests.Snapshot("parent", SessionAuthorityContractTests.History(messages),
            messages.Max(ConversationMessage.Seq) + 1));

    [Fact]
    public async Task Conversation_pages_disclose_complete_activities_and_preserve_mixed_part_positions()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        var history = new List<JsonObject>();
        for (var turn = 0; turn < 20; turn++)
        {
            var seq = 4L * turn + 1;
            var call = Said("model", seq + 1, CallPart($"c{turn}"));
            call["__meta"]!["llmRequestId"] = $"r{turn}";
            var mixed = Text($"answer {turn}");
            mixed["thinking"] = "hidden-thinking";
            history.AddRange([Said("user", seq, Text($"input {turn}")), call,
                Said("tool", seq + 2, ResultPart($"c{turn}")), Said("model", seq + 3, mixed, Text("more"))]);
        }
        store.WriteMessages(history.Select(message => Row("parent", message)).ToArray());
        store.WriteBlocks([Block("parent", 1, 1, "message", 1, 60)]);
        var reader = Conversation(store, [Card(1, "message", 1, 60), .. history.Skip(60)]);
        JsonObject Page(ConversationQuery query) => reader.Page(query, new())!;
        var full = Page(new(100))["rows"]!.AsArray();
        Assert.Equal(80, full.Count);
        Assert.DoesNotContain("hidden-", full.ToJsonString());
        var paged = new List<JsonNode?>();
        string? cursor = null;
        do
        {
            var page = Page(new(5, Before: cursor));
            paged.InsertRange(0, page["rows"]!.AsArray());
            cursor = SessionWait.Text(page["prev"]);
        } while (cursor is not null);
        Assert.Equal(full.Count, paged.Count);
        for (var i = 0; i < paged.Count; i++) Assert.True(JsonNode.DeepEquals(full[i], paged[i]), $"Backward row {i}: {full[i]} vs {paged[i]}");
        var forward = Page(new(3, Around: 1));
        paged.Clear();
        while (true)
        {
            paged.AddRange(forward["rows"]!.AsArray());
            if (SessionWait.Text(forward["next"]) is not { } next) break;
            forward = Page(new(3, After: next));
        }
        Assert.Equal(full.Count, paged.Count);
        for (var i = 0; i < paged.Count; i++) Assert.True(JsonNode.DeepEquals(full[i], paged[i]), $"Forward row {i}");
        for (var seq = 1; seq <= 80; seq++)
        {
            var page = Page(new(3, Around: seq));
            Assert.Contains(page["rows"]!.AsArray(), row => JsonNode.DeepEquals(row!["key"], page["target"]));
        }
        var details = Page(new(Row: SessionWait.Text(full[1]!["key"])))["messages"]!;
        Assert.Contains("hidden-output", details.ToJsonString());
        Assert.Contains("hidden-thinking", details.ToJsonString());
        Assert.DoesNotContain("answer 0", details.ToJsonString());
    }

    [Fact]
    public async Task Conversation_splits_at_the_next_request_and_never_at_a_raw_page_edge()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        var messages = new List<JsonObject>();
        for (var i = 0; i < 219; i++)
        {
            var id = $"c{i}";
            var message = Said("model", 2 * i + 1, CallPart(id));
            message["__meta"]!["llmRequestId"] = $"request-{i}";
            messages.Add(message);
            messages.Add(Said("tool", 2 * i + 2, ResultPart(id)));
        }
        var reader = Conversation(store, messages.ToArray());
        var first = reader.Page(new(), new())!;
        var single = Assert.Single(first["rows"]!.AsArray())!;
        Assert.Equal(219, SessionWait.Number(single["activity"]!["called"]));
        Assert.Null(single["inlineTime"]);
        Assert.False(first["hasEarlier"]!.GetValue<bool>());
        string? after = null;
        var disclosed = new List<long>();
        do
        {
            var page = reader.Page(new(39, After: after, Row: SessionWait.Text(single["key"])), new())!;
            var batch = page["messages"]!.AsArray().OfType<JsonObject>().ToArray();
            Assert.Equal("model", SessionWait.Text(batch[0]["role"]));
            Assert.Equal("tool", SessionWait.Text(batch[^1]["role"]));
            disclosed.AddRange(batch.Select(ConversationMessage.Seq));
            after = SessionWait.Text(page["next"]);
        } while (after is not null);
        Assert.Equal(Enumerable.Range(1, 438).Select(n => (long)n), disclosed);
        foreach (var message in messages) message["__meta"]!["timestamp"] = ConversationMessage.Seq(message) * 6000;
        reader = Conversation(store, messages.ToArray());
        var rows = reader.Page(new(), new())!["rows"]!.AsArray();
        Assert.Equal([50d, 50, 50, 50, 19], rows.Select(row => SessionWait.Number(row!["activity"]!["called"])!.Value));
        Assert.Equal([6000d, 606000, 1206000, 1806000, 2406000], rows.Select(row => SessionWait.Number(row!["inlineTime"])!.Value));
        var preceding = reader.Page(new(1, Before: SessionWait.Text(rows[^1]!["key"])), new())!;
        Assert.True(JsonNode.DeepEquals(rows[^2], Assert.Single(preceding["rows"]!.AsArray())));
    }

    [Fact]
    public async Task Conversation_attributes_split_usage_and_reused_call_ids_to_their_requests()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        var first = Said("model", 2, CallPart("same"));
        first["__meta"]!["llmRequestId"] = "a";
        first["__meta"]!["llmSegment"] = new JsonObject { ["complete"] = false, ["outputStart"] = 0 };
        var final = Said("model", 3, Text("answer"));
        final["__meta"]!["llmRequestId"] = "a";
        final["__meta"]!["llmSegment"] = new JsonObject { ["complete"] = true, ["outputStart"] = 1 };
        final["__meta"]!["usage"] = new JsonObject { ["outputTokens"] = 14, ["inputTokens"] = 30 };
        var result = ResultPart("same");
        result["functionResponse"]!["__meta"] = new JsonObject
        {
            ["approval"] = new JsonObject { ["status"] = "approved" },
            ["sessionMessages"] = new JsonArray(
                new JsonObject { ["id"] = "a1", ["targetSessionId"] = "other", ["message"] = "one" },
                new JsonObject { ["id"] = "a2", ["targetSessionId"] = "other", ["message"] = "two" }),
        };
        var second = Said("model", 5, CallPart("same"));
        second["__meta"]!["llmRequestId"] = "b";
        var reader = Conversation(store, Said("user", 1, Text("go")), first, final,
            Said("tool", 4, result), second, Said("tool", 6, ResultPart("same")));
        var all = reader.Page(new(), new())!["rows"]!.AsArray();
        Assert.Equal(["user", "activity", "text", "activity", "communication", "communication", "activity"],
            all.Select(item => SessionWait.Text(item!["kind"])));
        Assert.Equal(14, SessionWait.Number(all[1]!["activity"]!["usage"]!["usage"]!["outputTokens"]));
        Assert.Equal(1, SessionWait.Number(all[3]!["activity"]!["approvals"]!["approved"]));
        Assert.Equal([1d, 0, 1], all.Where(item => item!["activity"] is not null)
            .Select(item => SessionWait.Number(item!["activity"]!["called"])!.Value));
        Assert.Equal(["one", "two"], all.Where(item => item!["communication"] is not null)
            .Select(item => SessionWait.Text(item!["communication"]!["message"])));
        var last = reader.Page(new(1), new())!;
        var previous = reader.Page(new(1, Before: SessionWait.Text(last["prev"])), new())!;
        Assert.True(JsonNode.DeepEquals(all[^2], Assert.Single(previous["rows"]!.AsArray())));
        Assert.Throws<OperationCanceledException>(() => reader.Page(new(), new(), new CancellationToken(true)));
    }

    [Fact]
    public async Task Conversation_follows_the_visible_lineage_and_active_rewrites()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        store.WriteMessages(Enumerable.Range(1, 10).Select(seq => Row("parent", Said("user", seq, Text("raw " + seq)))).ToArray());
        store.WriteBlocks([Block("parent", 1, 1, "message", 3, 4), Block("parent", 2, 1, "message", 7, 8)]);
        store.WriteBlocks([Block("parent", 3, 2, "block", 1, 2, new JsonArray(1, 2))]);
        var child = archive.Session("child");
        child.EnsureBranch("parent", 8, 3);
        var snapshot = SessionAuthorityContractTests.Snapshot("child", SessionAuthorityContractTests.History(
            Card(3, "block", 3, 8), Said("user", 8, Text("edited")), Said("user", 9, Text("child"))), 10);
        var page = new ConversationHistory(child, snapshot).Page(new(Around: 5), new())!;
        Assert.Null(page["target"]);
        Assert.Equal([3d, 4, 7, 8, 9], page["rows"]!.AsArray().Select(row => SessionWait.Number(row!["seq"])!.Value));
        Assert.Contains("edited", page.ToJsonString());
        Assert.DoesNotContain("raw 8", page.ToJsonString());
        var cleared = snapshot with { History = SessionAuthorityContractTests.History() };
        Assert.Empty(new ConversationHistory(child, cleared).Page(new(), new())!["rows"]!.AsArray());
    }
}
