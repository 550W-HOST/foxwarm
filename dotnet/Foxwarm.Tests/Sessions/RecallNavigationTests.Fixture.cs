using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// A synthetic multi-level CTX-BLOCK tree for recall navigation:
//
//   B#8 L3 (json [3,5], raw 1-25)  frontier, in active context
//     B#3 L2 (legacy range form 1..2, raw 1-10)
//       B#1 L1 msg 1-5, B#2 L1 msg 6-10
//     B#5 L1 msg 21-25
//   B#4 L1 msg 11-15  frontier inside B#8's span (B#8 skips ID 4)
//   B#7 L2 (json [6], raw 16-20) frontier inside B#8's span
//     B#6 L1 msg 16-20
//   B#9 L1 msg 26-30  frontier
//   msg 31-40 raw in active context; msg 12 also kept verbatim (preserved)
public sealed partial class RecallNavigationTests
{
    internal const long Start = 1796090400000; // 2026-12-01T02:00:00Z

    internal static long Stamp(long seq) => Start + seq * 300_000;

    internal static JsonObject Message(long seq) =>
        new()
        {
            ["role"] = seq % 2 == 1 ? "user" : "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["text"] = seq is 23 or 35 or 38
                        ? $"Message {seq}: the needle lives here with the build flag --strict-sync."
                        : $"Message {seq}: routine progress on the synthetic recall fixture, step {seq}.",
                }
            ),
            ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = Stamp(seq) },
        };

    internal static string Summary(long id, int level, string topic) =>
        $"B#{id} summary ({topic}). "
        + string.Concat(
            Enumerable
                .Range(1, level == 1 ? 6 : 4)
                .Select(index =>
                    $"Point {index}: the work on {topic} settled detail {index} and recorded the decision with its reason. "
                )
        )
        + $"End of B#{id}.";

    internal static ArchiveBlockRecord Block(
        string owner,
        long id,
        int level,
        long first,
        long last,
        long rawFirst,
        long rawLast,
        string topic,
        JsonArray? children = null
    ) =>
        new(
            owner,
            "main",
            id,
            level,
            level == 1 ? "message" : "block",
            first,
            last,
            children,
            rawFirst,
            rawLast,
            Stamp(rawFirst),
            Stamp(rawLast),
            Summary(id, level, topic),
            null,
            Stamp(rawLast) + 60_000
        );

    internal static IReadOnlyList<ArchiveBlockRecord> Tree(string owner) =>
        [
            Block(owner, 1, 1, 1, 5, 1, 5, "setup"),
            Block(owner, 2, 1, 6, 10, 6, 10, "schema"),
            Block(owner, 3, 2, 1, 2, 1, 10, "foundation"),
            Block(owner, 4, 1, 11, 15, 11, 15, "side review"),
            Block(owner, 5, 1, 21, 25, 21, 25, "needle fix"),
            Block(owner, 6, 1, 16, 20, 16, 20, "late branch"),
            Block(owner, 7, 2, 6, 6, 16, 20, "late branch rollup", new JsonArray(6)),
            Block(owner, 8, 3, 3, 5, 1, 25, "first week", new JsonArray(3, 5)),
            Block(owner, 9, 1, 26, 30, 26, 30, "release prep"),
        ];

    /// <summary>Writes msg 1-40 and the block tree, then sets the active history to
    /// the frontier summaries, preserved msg 12 and the raw tail msg 31-40.</summary>
    internal static async Task SeedAsync(SessionOwner owner)
    {
        var messages = Enumerable.Range(1, 40).Select(seq => Message(seq)).ToArray();
        await owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
        {
            var snapshot = state.Snapshot();
            var meta = (JsonObject)snapshot.Meta.DeepClone();
            meta["messageCount"] = messages.Length;
            return new CanonicalAppendPreparation(
                snapshot with
                {
                    History = snapshot.History.AppendJson(messages),
                    NextMessageSeq = 41,
                    Meta = meta,
                },
                messages,
                live =>
                {
                    live.History.AddRange(messages);
                    live.NextMessageSeq = 41;
                    live.Meta["messageCount"] = live.History.Count;
                }
            );
        });
        var blocks = Tree(owner.Id);
        owner.Archive.WriteBlocks(blocks);
        var byId = blocks.ToDictionary(block => block.Id);
        var active = new[] { byId[8].ToMessage(), byId[4].ToMessage(), Message(12) }
            .Concat([byId[7].ToMessage(), byId[9].ToMessage()])
            .Concat(Enumerable.Range(31, 10).Select(seq => Message(seq)))
            .ToArray();
        await owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
        {
            var snapshot = state.Snapshot();
            var meta = (JsonObject)snapshot.Meta.DeepClone();
            meta["messageCount"] = active.Length;
            var history = SessionHistory.FromJson(active);
            return new CanonicalAppendPreparation(
                snapshot with
                {
                    History = history,
                    Meta = meta,
                },
                [],
                live =>
                {
                    live.History.Reset(history);
                    live.Meta["messageCount"] = live.History.Count;
                }
            );
        });
    }

    /// <summary>Empties the active history, as if compaction dropped every row, so
    /// archived rows are no longer in the Session's own context.</summary>
    internal static Task ClearActiveAsync(SessionOwner owner) =>
        owner.Entry.SaveLane.CommitCanonicalAppendAsync(state => new CanonicalAppendPreparation(
            state.Snapshot() with
            {
                History = SessionHistory.Empty,
            },
            [],
            live => live.History.Clear()
        ));

    internal static async Task<string> Recall(
        SessionManager manager,
        SessionOwner caller,
        JsonObject args
    )
    {
        var result = await ArchiveRecallTool.ExecuteAsync(manager, caller, args);
        return result["output"]?.GetValue<string>() ?? result.ToJsonString();
    }

    private static readonly (string Name, string Description, JsonObject Args)[] Steps =
    [
        ("a1", "Path (a): literal hit", new() { ["text_query"] = "needle" }),
        ("a2", "Path (a): exact read around the hit", new() { ["target"] = "msg#22-24" }),
        ("a3", "Path (a): the covering L1 block", new() { ["target"] = "B#5" }),
        ("b1", "Path (b): frontier blocks", new() { ["target"] = "blocks" }),
        ("b2", "Path (b): open the L3 frontier block", new() { ["target"] = "B#8" }),
        ("b3", "Path (b): open its L2 child (legacy range form)", new() { ["target"] = "B#3" }),
        ("b4", "Path (b): a range spanning several L1 blocks", new() { ["target"] = "msg#9-17" }),
        ("c1", "Path (c): from an L1 block", new() { ["target"] = "B#1" }),
        ("c2", "Path (c): up to its parent", new() { ["target"] = "B#3" }),
        ("c3", "Path (c): up to the frontier", new() { ["target"] = "B#8" }),
    ];

    // Writes the navigation transcripts when FOXWARM_RECALL_TRANSCRIPTS names a directory.
    // Kept free of new APIs so the same file runs on the base commit for comparison.
    [Fact]
    public async Task Navigation_transcripts()
    {
        var directory = Environment.GetEnvironmentVariable("FOXWARM_RECALL_TRANSCRIPTS");
        await using var f = await MainToolScriptTests.Fixture.Create();
        await SeedAsync(f.Owner);
        var transcript = new System.Text.StringBuilder();
        foreach (var (name, description, args) in Steps)
        {
            var output = await Recall(f.Manager, f.Owner, (JsonObject)args.DeepClone());
            Assert.False(string.IsNullOrWhiteSpace(output));
            transcript.Append(
                $"===== {name}: {description}\n$ ctl history recall {args.ToJsonString()}\n\n{output}\n\n"
            );
        }
        if (!string.IsNullOrEmpty(directory))
        {
            Directory.CreateDirectory(directory);
            File.WriteAllText(
                Path.Combine(directory, "transcript.txt"),
                transcript.ToString().Replace(f.Temp.Path, "<fixture>")
            );
        }
    }
}
