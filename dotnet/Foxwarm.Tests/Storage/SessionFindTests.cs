using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

/// <summary>Find in Chat over a whole Session, on every Archive.</summary>
public abstract partial class ArchiveStoreContractTests
{
    private static JsonObject Said(string role, long seq, params JsonObject[] parts) =>
        new()
        {
            ["role"] = role,
            ["parts"] = new JsonArray(parts.Cast<JsonNode>().ToArray()),
            ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq * 1000 },
        };

    private static JsonObject Text(string text) => new() { ["text"] = text };

    private static ArchiveMessageRecord Row(string owner, JsonObject message)
    {
        var seq = message["__meta"]!["seq"]!.GetValue<long>();
        return ArchiveMessageRecord.Create(owner, "main", seq, seq * 1000, message);
    }

    private static JsonObject Card(long id, string kind, long first, long last) =>
        new()
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(Text("[CTX-BLOCK] needle in a summary")),
            ["__meta"] = new JsonObject
            {
                ["contextBlock"] = new JsonObject
                {
                    ["id"] = id,
                    ["sourceKind"] = kind,
                    ["rawStartSeq"] = first,
                    ["rawEndSeq"] = last,
                },
            },
        };

    private static (long[] Matches, long? Next, int Examined) Found(JsonObject result) =>
        (
            result["matches"]!.AsArray().Select(seq => seq!.GetValue<long>()).ToArray(),
            result["nextBeforeSeq"]?.GetValue<long>(),
            result["examined"]!.GetValue<int>()
        );

    private static long[] Find(IArchiveSession archive, SessionSnapshot snapshot, string query, bool conversation = true) =>
        Found(WebUiSessionFind.Find(archive, snapshot, query, conversation, null, default)).Matches;

    [Fact]
    public async Task Find_reads_the_context_and_the_originals_under_its_blocks_only()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        // 1-2 were cleared; 3-4 and 7-8 are compacted below B#3, whose span also covers the
        // deleted 5-6; 9 was pruned in the context, which still holds 10.
        store.WriteMessages(Enumerable.Range(1, 10).Select(seq => Raw("parent", seq, "Needle " + seq)).ToArray());
        store.WriteBlocks([Block("parent", 1, 1, "message", 3, 4), Block("parent", 2, 1, "message", 7, 8)]);
        store.WriteBlocks([Block("parent", 3, 2, "block", 1, 2, new JsonArray(1, 2))]);
        var snapshot = SessionAuthorityContractTests.Snapshot(
            "parent",
            SessionAuthorityContractTests.History(
                Card(3, "block", 3, 8),
                Said("user", 9, Text("[pruned]")),
                Said("user", 10, Text("Needle 10"))
            ),
            11
        );
        Assert.Equal([10L, 8, 7, 4, 3], Find(store, snapshot, "nEEDLE"));
        Assert.Empty(Find(store, snapshot, "needle 1x"));

        // 5-6 deleted, then not compacted: not found. One block compacted across them stands for
        // its whole range, which Conversation shows, so Find agrees.
        JsonObject[] Around(params long[] seqs) => seqs.Select(seq => Said("user", seq, Text("Needle " + seq))).ToArray();
        var deleted = SessionAuthorityContractTests.Snapshot("parent", SessionAuthorityContractTests.History(Around(3, 4, 7, 8)), 11);
        Assert.Equal([8L, 7, 4, 3], Find(store, deleted, "needle"));
        store.WriteBlocks([Block("parent", 4, 1, "message", 3, 8)]);
        var across = SessionAuthorityContractTests.Snapshot("parent", SessionAuthorityContractTests.History(Card(4, "message", 3, 8)), 11);
        Assert.Equal([8L, 7, 6, 5, 4, 3], Find(store, across, "needle"));

        // A cleared Session finds nothing it said before, though the Archive keeps it.
        var cleared = SessionAuthorityContractTests.Snapshot("parent", SessionAuthorityContractTests.History(), 11);
        Assert.Empty(Find(store, cleared, "needle"));

        // A fork finds the inherited originals up to its fork point.
        var child = archive.Session("child");
        child.EnsureBranch("parent", 8, 3);
        var forked = SessionAuthorityContractTests.Snapshot(
            "child",
            SessionAuthorityContractTests.History(Card(3, "block", 3, 8), Said("user", 9, Text("needle of the child"))),
            10
        );
        Assert.Equal([9L, 8, 7, 4, 3], Find(child, forked, "needle"));
    }

    [Fact]
    public async Task Find_continues_in_bounded_steps_and_stops_when_cancelled()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        store.WriteMessages(Enumerable.Range(1, 250).Select(seq => Raw("parent", seq, seq % 50 == 0 ? "needle" : "hay")).ToArray());
        store.WriteBlocks([Block("parent", 1, 1, "message", 1, 240)]);
        var snapshot = SessionAuthorityContractTests.Snapshot(
            "parent",
            SessionAuthorityContractTests.History(
                [Card(1, "message", 1, 240), .. Enumerable.Range(241, 10).Select(seq => Raw("parent", seq, seq == 250 ? "needle" : "hay").Message)]
            ),
            251
        );
        (long[] Matches, long? Next, int Examined) Step(long? before, int scan, int matches) =>
            Found(WebUiSessionFind.Find(store, snapshot, "needle", true, before, default, scan, matches));

        var first = Step(null, 120, 500);
        Assert.Equal([250L, 200, 150], first.Matches);
        Assert.Equal((131L, 120), (first.Next!.Value, first.Examined));
        var second = Step(first.Next, 130, 500);
        Assert.Equal([100L, 50], second.Matches);
        Assert.Null(second.Next);
        Assert.Equal(130, second.Examined);

        var full = Step(null, 2000, 2);
        Assert.Equal([250L, 200], full.Matches);
        Assert.Equal(200, full.Next);

        using var cancelled = new CancellationTokenSource();
        cancelled.Cancel();
        Assert.Throws<OperationCanceledException>(() => WebUiSessionFind.Find(store, snapshot, "needle", true, null, cancelled.Token));
    }

    [Fact]
    public async Task Find_searches_what_the_view_shows_and_never_metadata()
    {
        await using var archive = await CreateAsync();
        var store = archive.Session("parent");
        JsonObject System(string text) => new() { ["system"] = text };
        var asked = Said("user", 1, System("<foxwarm-message type=\"channel\" channelType=\"webui\">\nwhere is the zebra?\n</foxwarm-message>"));
        asked["__meta"]!["sender"] = new JsonObject { ["kind"] = "identity", ["id"] = "hidden-sender" };
        var reasoned = Said(
            "model",
            2,
            new JsonObject
            {
                ["thinking"] = "a zebra thought",
                ["providerMeta"] = new JsonObject { ["encryptedThinking"] = "hidden-cipher" },
            },
            new JsonObject
            {
                ["functionCall"] = new JsonObject
                {
                    ["id"] = "c1",
                    ["name"] = "exec",
                    ["args"] = new JsonObject { ["command"] = "grep zebra" },
                    ["rawArgsText"] = "hidden-raw",
                },
            }
        );
        var result = Said(
            "tool",
            3,
            new JsonObject
            {
                ["functionResponse"] = new JsonObject
                {
                    ["tool_use_id"] = "c1",
                    ["name"] = "exec",
                    ["response"] = new JsonObject { ["output"] = "zebra.txt" },
                },
            }
        );
        var timer = Said("user", 4, System("<foxwarm-message type=\"timer\" timerId=\"t1\">\nzebra timer\n</foxwarm-message>"));
        var sent = Said(
            "model",
            5,
            new JsonObject
            {
                ["functionCall"] = new JsonObject
                {
                    ["id"] = "c2",
                    ["name"] = "send_to_session",
                    ["args"] = new JsonObject { ["sessionId"] = "other", ["message"] = "zebra for you" },
                },
            }
        );
        var reply = Said("model", 6, Text("The **zebra** is `here`."));
        var rows = new[] { asked, reasoned, result, timer, sent, reply };
        store.WriteMessages(rows.Select(row => Row("parent", row)).ToArray());
        store.WriteBlocks([Block("parent", 1, 1, "message", 1, 4)]);
        var snapshot = SessionAuthorityContractTests.Snapshot(
            "parent",
            SessionAuthorityContractTests.History(Card(1, "message", 1, 4), (JsonObject)sent.DeepClone(), (JsonObject)reply.DeepClone()),
            7
        );
        Assert.Equal([6L, 5, 1], Find(store, snapshot, "zebra"));
        Assert.Equal([6L, 5, 4, 3, 2, 1], Find(store, snapshot, "zebra", conversation: false));
        Assert.Equal([6L], Find(store, snapshot, "the zebra is here"));
        foreach (var hidden in new[] { "hidden", "identity", "channelType", "foxwarm-message", "encryptedThinking" })
        {
            Assert.Empty(Find(store, snapshot, hidden));
            Assert.Empty(Find(store, snapshot, hidden, conversation: false));
        }
    }
}
