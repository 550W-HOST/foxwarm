using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class CompactRetentionTests
{
    // Block i covers raw messages 10i+1..10i+10; raw messages after the region start at 500.
    private static JsonObject Ctx(long id, int level, int summaryChars)
    {
        var raw = id * 10;
        return new ArchiveBlockRecord(
            "retention",
            "main",
            id,
            level,
            level == 1 ? "message" : "block",
            level == 1 ? raw + 1 : 1000 + id,
            level == 1 ? raw + 10 : 1000 + id,
            level == 1 ? null : new JsonArray(1000 + id),
            raw + 1,
            raw + 10,
            null,
            null,
            new string('s', summaryChars),
            null,
            1
        ).ToMessage();
    }

    private static List<JsonObject> RegionRows(
        int[] levels,
        bool raw = true,
        int summaryChars = 600
    )
    {
        var rows = levels.Select((level, index) => Ctx(index + 1, level, summaryChars)).ToList();
        if (raw)
        {
            rows.Add(Row("user", 500, Text()));
            rows.Add(Row("model", 501, Text()));
        }
        return rows;
    }

    private static CompactCandidates Region(
        int[] levels,
        bool raw = true,
        int summaryChars = 600
    ) => CompactCandidateBuilder.Build(RegionRows(levels, raw, summaryChars), keepTokens: 0);

    private static string Ops(CompactCandidates candidates) =>
        string.Join(
            " ",
            candidates.Retention.Select(op =>
                op.Kind == "message"
                    ? $"M{op.SourceStart}-{op.SourceEnd}:L{op.Level}"
                    : $"B{op.SourceStart}-{op.SourceEnd}:L{op.Level}"
            )
        );

    [Theory]
    // A new level-1 block overflows level 1; the merged level-2 block overflows level 2.
    [InlineData(new[] { 3, 3, 2, 2, 2, 1, 1, 1 }, true, "B3-4:L3 B6-7:L2 M500-501:L1")]
    [InlineData(new[] { 3, 2, 1, 1 }, true, "M500-501:L1")]
    [InlineData(new[] { 1, 1, 1 }, false, "")]
    [InlineData(new[] { 1, 1, 1, 1 }, false, "B1-2:L2")]
    // An older block below a younger, higher block joins it without raising its level.
    [InlineData(new[] { 1, 3, 2 }, true, "B1-2:L3 M500-501:L1")]
    [InlineData(new[] { 2, 1, 1, 3, 1 }, true, "B1-4:L3 M500-501:L1")]
    // Normalization is applied oldest first, at most three block operations per run.
    [InlineData(
        new[] { 1, 2, 1, 2, 1, 2, 1, 2, 1, 2 },
        true,
        "B1-4:L3 B5-6:L2 B7-8:L2 M500-501:L1"
    )]
    public void Retention_requires_log_compressed_operations(
        int[] levels,
        bool raw,
        string expected
    )
    {
        var candidates = Region(levels, raw);
        Assert.Equal(expected, Ops(candidates));
        Assert.Equal(expected.Length > 0, candidates.HasWork);
    }
}
