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

    private static JsonObject TimedReply(long seq, long start, long end, params JsonObject[] parts)
    {
        var message = Said("model", seq, parts);
        var meta = message["__meta"]!;
        meta["timestamp"] = end;
        meta["llmRequestId"] = $"request-{seq}";
        meta["llmRequestTiming"] = new JsonObject
        {
            ["startedAt"] = start, ["completedAt"] = end, ["durationMs"] = end - start,
        };
        meta["usage"] = new JsonObject { ["inputTokens"] = 1 };
        return message;
    }

    [Fact]
    public async Task Conversation_around_edges_and_cursors_match_full_history()
    {
        await using var archive = await CreateAsync();
        var reader = Conversation(archive.Session("parent"), Enumerable.Range(1, 90).Select(i => i % 2 == 1
            ? Said("user", i, Text("question"))
            : TimedReply(i, i * 1000 - 500, i * 1000, Text("answer"))).ToArray());
        foreach (var usage in new[] { true, false })
        {
            var options = new ConversationOptions(Usage: usage);
            var all = reader.Page(new(200), options)!["rows"]!.AsArray();
            foreach (var limit in new[] { 1, 10, 40 })
            for (var seq = 1; seq <= 90; seq++)
            {
                var page = reader.Page(new(limit, Around: seq), options)!;
                var rows = page["rows"]!.AsArray();
                Assert.Contains(rows, row => JsonNode.DeepEquals(row!["key"], page["target"]));
                var earlier = !JsonNode.DeepEquals(rows[0]!["key"], all[0]!["key"]);
                var later = !JsonNode.DeepEquals(rows[^1]!["key"], all[^1]!["key"]);
                Assert.Equal(earlier, (bool)page["hasEarlier"]!);
                Assert.Equal(later, (bool)page["hasLater"]!);
                Assert.Equal(earlier ? (string?)rows[0]!["key"] : null, (string?)page["prev"]);
                Assert.Equal(later ? (string?)rows[^1]!["key"] : null, (string?)page["next"]);
            }
        }
    }

    [Fact]
    public async Task Conversation_around_keeps_an_oversized_target_and_stops_there()
    {
        await using var archive = await CreateAsync();
        var reader = Conversation(archive.Session("parent"), Said("user", 1, Text("earlier")),
            Said("user", 2, Text(new string('a', 270000))), Said("user", 3, Text("later")));
        var page = reader.Page(new(Around: 2), new())!;
        Assert.Equal((string?)page["target"], (string?)Assert.Single(page["rows"]!.AsArray())!["key"]);
        Assert.NotNull(page["prev"]);
        Assert.NotNull(page["next"]);
    }

    [Fact]
    public async Task Conversation_stops_near_visible_mixed_replies_and_deliveries()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        var mixed = Enumerable.Range(1, 300).SelectMany(i => new[]
        {
            TimedReply(2 * i - 1, i * 1000, i * 1000 + 500, Text("progress"), CallPart($"c{i}")),
            Said("tool", i * 2, ResultPart($"c{i}")),
        }).ToArray();
        var reader = Conversation(store, mixed);
        Assert.InRange(reader.Read(1, 600, true, 43, new(), default).Messages.Count, 40, 50);
        Assert.InRange(reader.Read(1, 600, true, 3, new(), default).Messages.Count, 3, 6);
        var deliveries = Enumerable.Range(1, 100).Select(i => Said("user", i, new JsonObject
        {
            ["system"] = "<foxwarm-message type=\"inter-agent\" sourceSessionId=\"agent/peer\">\nnote\n</foxwarm-message>",
        })).ToArray();
        reader = Conversation(store, deliveries);
        Assert.Equal(43, reader.Read(1, 100, true, 43, new(), default).Messages.Count);
        Assert.Equal(100, reader.Read(1, 100, true, 43, new(Communications: false), default).Messages.Count);
    }

    [Fact]
    public async Task Conversation_skips_hidden_reminders_when_marking_idle_gaps()
    {
        await using var archive = await CreateAsync();
        var reminder = Said("user", 3, new JsonObject { ["system"] = "<foxwarm-system kind=\"task-reminder\" seq=\"3\">Continue</foxwarm-system>" });
        reminder["__meta"]!["taskReminder"] = true;
        reminder["__meta"]!["timestamp"] = 3600000;
        var reader = Conversation(archive.Session("parent"), Said("user", 1, Text("start")), TimedReply(2, 100, 5000, Text("reply")),
            reminder, TimedReply(4, 3600100, 3609000, CallPart("c")), TimedReply(5, 3609500, 3610000, Text("done")));
        var row = reader.Page(new(), new())!["rows"]![3]!;
        Assert.Equal(3600100, SessionWait.Number(row["marker"]));
        Assert.True((SessionWait.Number(row["activity"]!["waitedMs"]) ?? 0) < 1000);
        Assert.Null(row["activity"]!["usage"]!["attribution"]!["models"]![0]);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Conversation_question_card_gets_its_result_without_expanding_a_sibling_activity(bool failed)
    {
        await using var archive = await CreateAsync();
        var call = CallPart("ask");
        call["functionCall"]!["name"] = "ask_user";
        var result = ResultPart("ask");
        result["functionResponse"]!["name"] = "ask_user";
        result["functionResponse"]!["response"]![failed ? "error" : "questionId"] = failed ? "hidden-error" : "question-1";
        var page = Conversation(archive.Session("parent"), Said("model", 1, call), Said("tool", 2, result))
            .Page(new(), new())!;
        var status = page["rows"]![0]!["questionResult"]!;
        if (failed) Assert.True(status["error"]!.GetValue<bool>());
        else Assert.Equal("question-1", SessionWait.Text(status["questionId"]));
        Assert.DoesNotContain("hidden-error", page.ToJsonString());
        Assert.DoesNotContain("hidden-output", page.ToJsonString());
    }

    [Fact]
    public async Task Conversation_activity_names_its_images_without_their_tool_output()
    {
        await using var archive = await CreateAsync();
        static JsonObject Picture(int index) => new()
        {
            ["toolUseId"] = "look",
            ["inlineDataRef"] = new JsonObject
            {
                ["imageId"] = "look#" + index, ["blobId"] = new string((char)('a' + index), 64) + ".png", ["format"] = "png", ["mimeType"] = "image/png",
                ["byteLength"] = 5000, ["sha256"] = new string((char)('a' + index), 64), ["width"] = 1280, ["height"] = 800,
            },
            ["imageMeta"] = new JsonObject { ["imageId"] = "look#" + index },
        };
        var page = Conversation(archive.Session("parent"), Said("model", 1, CallPart("look")), Said("tool", 2, ResultPart("look"), Picture(0), Picture(1)))
            .Page(new(), new())!;
        var parts = page["rows"]![0]!["attachments"]![0]!["parts"]!.AsArray();
        Assert.Equal(2, parts.Count);
        Assert.Equal(["blobId", "height", "mimeType", "width"], parts[0]!["inlineDataRef"]!.AsObject().Select(field => field.Key).Order());
        Assert.DoesNotContain("hidden-output", page.ToJsonString());
    }

    [Theory]
    [InlineData("exec", false)]
    [InlineData("ctl", false)]
    [InlineData("ctl", true)]
    public async Task Conversation_projects_hosted_connection_receipts_without_their_credentials(string name, bool usable)
    {
        await using var archive = await CreateAsync();
        var part = ResultPart("lookup");
        var response = part["functionResponse"]!;
        response["name"] = name;
        var body = new JsonObject { ["provider"] = "cloudflare", ["reason"] = "none", ["private"] = "hidden-value" };
        if (name == "ctl") body["connections"] = usable ? new JsonArray("hidden-account") : new JsonArray();
        else body["code"] = "connection_unavailable";
        response["response"] = body;
        var page = Conversation(archive.Session("parent"), Said("model", 1, CallPart("lookup")), Said("tool", 2, part))
            .Page(new(), new())!;
        var receipt = page["rows"]![0]!["attachments"]![0]!["parts"]![0]!["functionResponse"]!;
        Assert.Equal(name, SessionWait.Text(receipt["name"]));
        Assert.Equal("cloudflare", SessionWait.Text(receipt["response"]!["provider"]));
        Assert.Equal("none", SessionWait.Text(receipt["response"]!["reason"]));
        if (name == "ctl") Assert.Equal(usable, receipt["response"]!["connections"]!.AsArray().Count > 0);
        else Assert.Equal("connection_unavailable", SessionWait.Text(receipt["response"]!["code"]));
        Assert.DoesNotContain("hidden-", page.ToJsonString());
    }

    [Fact]
    public async Task Conversation_simple_step_after_a_live_call_updates_its_result_in_the_increment()
    {
        await using var archive = await CreateAsync();
        var reader = Conversation(archive.Session("parent"), Said("model", 1, CallPart("one")), Said("tool", 2, ResultPart("one")),
            Said("model", 3, CallPart("two")), Said("tool", 4, ResultPart("two")));
        var key = SessionWait.Text(reader.Page(new(), new())!["rows"]![0]!["key"]);
        var page = reader.Page(new(Row: key, After: "3:0:detail:0", Plain: true), new())!;
        var step = Assert.Single(page["steps"]!.AsArray())!;
        Assert.Equal("two", SessionWait.Text(step["id"]));
        Assert.Equal("done", SessionWait.Text(step["state"]));
        Assert.Equal("4:0:detail:0", SessionWait.Text(page["through"]));
        Assert.Null(page["messages"]);
    }

    [Fact]
    public async Task Conversation_retry_and_its_answer_share_the_retry_clock()
    {
        await using var archive = await CreateAsync();
        var retry = Said("model", 2, Text("retry"));
        retry["__meta"]!["noticeType"] = "llm-retry";
        retry["__meta"]!["timestamp"] = 120000;
        var rows = Conversation(archive.Session("parent"), TimedReply(1, 100, 500, Text("first")), retry,
            TimedReply(3, 120100, 120500, Text("done"))).Page(new(), new(Usage: false))!["rows"]!.AsArray();
        Assert.Equal(120000, SessionWait.Number(rows[^2]!["marker"]));
        Assert.Null(rows[^1]!["marker"]);
    }

    [Fact]
    public async Task Conversation_shows_no_clock_for_a_request_that_started_before_the_row_above_ended()
    {
        await using var archive = await CreateAsync();
        var ask = Said("user", 1, Text("start"));
        ask["__meta"]!["timestamp"] = 121000;
        // The second request started right after the question although the row before it is three minutes later.
        var rows = Conversation(archive.Session("parent"), ask, TimedReply(2, 122000, 300000, Text("first")),
            TimedReply(3, 123000, 301000, Text("done"))).Page(new(), new(Usage: false))!["rows"]!.AsArray();
        Assert.Equal([121000], rows.Select(row => SessionWait.Number(row!["marker"])).OfType<double>());
    }

    [Fact]
    public async Task Conversation_projects_the_same_clocks_when_the_window_moves_on()
    {
        await using var archive = await CreateAsync();
        const long noon = 720 * 60_000;
        JsonObject At(int seq, int seconds)
        {
            var said = Said("user", seq, Text("note " + seq));
            said["__meta"]!["timestamp"] = noon + seconds * 1000;
            return said;
        }
        // Two slow replies follow rows of the minute they started in; then the window moves by one row.
        JsonObject[] Rows(int count) => [At(1, -5), At(2, 1), At(3, 2), At(4, 3), TimedReply(5, noon + 4000, noon + 180_000, Text("slow")),
            TimedReply(6, noon + 5000, noon + 181_000, Text("slow too")), .. Enumerable.Range(7, count - 6).Select(i => At(i, 180 + i))];
        Dictionary<string, double?> Clocks(string session, int count) => Conversation(archive.Session(session), Rows(count))
            .Page(new(), new(Usage: false))!["rows"]!.AsArray().ToDictionary(row => SessionWait.Text(row!["key"])!, row => SessionWait.Number(row!["marker"]));
        var before = Clocks("before", 43);
        var after = Clocks("after", 44);
        var shared = before.Keys.Intersect(after.Keys).ToArray();
        Assert.Contains(shared, key => key.StartsWith("6:"));
        Assert.Equal(shared.Select(key => before[key]), shared.Select(key => after[key]));
    }

    [Fact]
    public async Task Conversation_new_request_ends_orphan_batch_and_visible_reply_supersedes_cut()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        var start = TimedReply(1, 100, 200, CallPart("lost"));
        var next = TimedReply(2, 601000, 631000, CallPart("next"));
        var cut = Conversation(store, start, next).Page(new(), new())!["rows"]!.AsArray();
        Assert.Equal(2, cut.Count);
        Assert.All(cut, row => Assert.NotNull(row!["inlineTime"]));
        var mixed = TimedReply(3, 601000, 631000, Text("progress"), CallPart("next"));
        foreach (var usage in new[] { true, false })
        {
            var rows = Conversation(store, start, Said("tool", 2, ResultPart("lost")), mixed).Page(new(), new(Usage: usage))!["rows"]!.AsArray();
            Assert.Equal(3, rows.Count);
            Assert.All(rows, row => Assert.Null(row!["inlineTime"]));
        }
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(true, true)]
    [InlineData(false, true)]
    public async Task Conversation_reasoning_before_a_reply_stays_with_the_previous_activity(bool reply, bool call)
    {
        await using var archive = await CreateAsync();
        var parts = new List<JsonObject> { new() { ["thinking"] = "still working" } };
        if (reply) parts.Add(Text("progress"));
        if (call) parts.Add(CallPart("next"));
        var reader = Conversation(archive.Session("parent"), TimedReply(1, 100, 200, CallPart("first")),
            Said("tool", 2, ResultPart("first")), TimedReply(3, 601000, 631000, parts.ToArray()));
        var rows = reader.Page(new(), new())!["rows"]!.AsArray();
        Assert.Equal(reply && call ? 3 : 2, rows.Count);
        Assert.Equal(reply ? "text" : "activity", SessionWait.Text(rows[1]!["kind"]));
        Assert.Equal(!reply, rows[0]!["inlineTime"] is not null);
        var owner = rows[reply ? 0 : 1]!;
        Assert.Equal(reply ? 2 : 1, SessionWait.Number(owner["activity"]!["usage"]!["usage"]!["inputTokens"]));
        var details = reader.Page(new(Row: SessionWait.Text(owner["key"])), new())!;
        Assert.Contains("still working", details["messages"]!.ToJsonString());
        Assert.DoesNotContain("progress", details["messages"]!.ToJsonString());
    }

    [Fact]
    public async Task Conversation_does_not_repeat_the_start_of_a_segmented_request_after_its_text()
    {
        await using var archive = await CreateAsync();
        var text = Said("model", 2, Text("progress"));
        text["__meta"]!["timestamp"] = 91000;
        text["__meta"]!["llmRequestId"] = "request-3";
        text["__meta"]!["llmSegment"] = new JsonObject { ["outputStart"] = 0, ["complete"] = false };
        var call = TimedReply(3, 1000, 91000, CallPart("b"));
        call["__meta"]!["llmSegment"] = new JsonObject { ["outputStart"] = 1, ["complete"] = true };
        var rows = Conversation(archive.Session("parent"), TimedReply(1, 100, 900, CallPart("a")), text, call)
            .Page(new(), new())!["rows"]!.AsArray();
        Assert.Equal(3, rows.Count);
        Assert.Null(rows[^1]!["marker"]);
    }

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
