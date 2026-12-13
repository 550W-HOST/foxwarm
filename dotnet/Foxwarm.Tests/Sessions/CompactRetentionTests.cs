using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class CompactRetentionTests
{
    private static JsonObject Row(string role, long seq, JsonObject part, long? preserved = null) =>
        new()
        {
            ["role"] = role,
            ["__meta"] = new JsonObject
            {
                ["seq"] = seq,
                ["timestamp"] = seq,
                ["preservedFromBlockId"] = preserved,
            },
            ["parts"] = new JsonArray(part),
        };

    private static JsonObject Call(string id) =>
        new()
        {
            ["functionCall"] = new JsonObject
            {
                ["id"] = id,
                ["name"] = "read",
                ["args"] = new JsonObject { ["filePath"] = "fixture" },
            },
        };

    private static JsonObject Response(string id) =>
        new()
        {
            ["functionResponse"] = new JsonObject
            {
                ["tool_use_id"] = id,
                ["name"] = "read",
                ["response"] = new JsonObject { ["output"] = "paired response" },
            },
        };

    private static JsonObject Text() => new() { ["text"] = new string('x', 8000) };

    private static JsonObject Block(long start, long end) =>
        new()
        {
            ["level"] = 1,
            ["sourceKind"] = "message",
            ["sourceStart"] = start,
            ["sourceEnd"] = end,
            ["summary"] = "Prior work.",
        };

    private static JsonObject Display(long seq, long? preserved = null)
    {
        var row = Row(
            "model",
            seq,
            new JsonObject { ["text"] = "truncated response notice" },
            preserved
        );
        row["modelVisible"] = false;
        return row;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Display_interruption_keeps_raw_call_and_response_atomic_in_both_selection_modes(
        bool deliberate
    )
    {
        JsonObject[] history =
        [
            Row("user", 1, Text()),
            Row("model", 2, Call("real")),
            Display(3),
            Row("tool", 4, Response("real")),
            Display(5),
            Row("user", 6, Text()),
        ];
        var candidates = CompactCandidateBuilder.Build(
            history,
            keepTokens: 0,
            inContext: deliberate
        );
        var exchange = Assert.Single(candidates.Items, item => item.Start == 2);
        Assert.Equal(4, exchange.End);
        Assert.Equal(3, exchange.HistoryEnd);
        Assert.DoesNotContain(candidates.Items, item => item.Start is 3 or 4 or 5);
        foreach (var half in new[] { Block(2, 2), Block(4, 4) })
            Assert.Throws<CompactPlanInvalidException>(() =>
                CompactPlanValidator.Validate(
                    new JsonObject { ["replaceAsBlocks"] = new JsonArray(half) },
                    candidates
                )
            );
        var args = new JsonObject
        {
            ["replaceAsBlocks"] = new JsonArray(deliberate ? Block(1, 4) : Block(1, 6)),
            ["preserveMessages"] = new JsonArray(4),
        };
        Assert.Equal(
            new long[] { 2, 3, 4 },
            CompactPlanValidator.Validate(args, candidates).Preserve.Order()
        );
    }
}
