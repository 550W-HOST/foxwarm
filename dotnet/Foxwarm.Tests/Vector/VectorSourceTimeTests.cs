using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Vector;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

[Collection("Vector native")]
public sealed class VectorSourceTimeTests
{
    private static JsonObject[] LegacyFacts(VectorFixture f, string session, int count)
    {
        var result = new List<JsonObject>();
        for (var id = 1; id <= count; id++)
        {
            var block = f.Block(session, block: id, first: id, last: id) with
            {
                CreatedAt = 900000,
                RawStartTimestamp = 1000,
                RawEndTimestamp = 2000,
                MemoryFacts = new JsonArray(
                    new JsonObject { ["kind"] = "fact", ["text"] = "violet fact A " + id },
                    new JsonObject { ["kind"] = "decision", ["text"] = "violet fact B " + id }
                ),
            };
            f.Archive(session).WriteBlocks([block]);
            foreach (var row in VectorRows.Facts(block))
            {
                // Existing versions used the creation time in both source columns.
                row["start_timestamp"] = 900000;
                row["end_timestamp"] = 900000;
                row["vector"] = new JsonArray(
                    VectorEmbeddingPeer
                        .Embedding("violet")
                        .Select(value => (JsonNode?)JsonValue.Create((double)value))
                        .ToArray()
                );
                result.Add(row);
            }
        }
        f.Archive(session).SetVectorCheckpoint(block: count);
        return result.ToArray();
    }

    private static async Task<JsonObject[]> ReadRows(string directory)
    {
        using var connection = new lancedb.Connection();
        await connection.Connect(directory);
        using var table = await connection.OpenTable("messages_v7");
        return (await table.Query().ToList())
            .Select(row => JsonSerializer.SerializeToNode(row)!.AsObject())
            .OrderBy(row => row["id"]!.GetValue<string>(), StringComparer.Ordinal)
            .ToArray();
    }

    [Fact]
    public async Task Startup_repairs_all_fact_rows_across_batches_without_changing_fact_content_or_vectors()
    {
        await using var f = await VectorFixture.CreateAsync();
        const string session = "main/fact's";
        var rows = LegacyFacts(f, session, 257);
        var missing = (JsonObject)rows[0].DeepClone();
        missing["id"] = "missing-block";
        missing["block_id"] = 999;
        var raw = (JsonObject)rows[0].DeepClone();
        raw["id"] = "raw-control";
        raw["memory_kind"] = "raw";
        raw["session_id"] = session;
        raw["start_timestamp"] = null;
        raw["end_timestamp"] = null;
        raw["timestamp"] = null;
        var legacy = (JsonObject)rows[0].DeepClone();
        legacy["id"] = "legacy-fact-control";
        legacy["block_id"] = null;
        legacy["session_id"] = "main/control";
        using (var table = new VectorTable())
        {
            await table.OpenAsync(f.Dense);
            await table.AddAsync(
                rows.Concat(new[] { missing, raw, legacy }).ToArray(),
                merge: false
            );
        }
        var before = await ReadRows(f.Dense);
        var diagnostics = new List<string>();
        var watch = Stopwatch.StartNew();
        await using (var service = new VectorService(f.Data, f.Configuration()))
        {
            service.Diagnostic = (code, _) => diagnostics.Add(code);
            await service.StartAsync();
            await service.WaitForStartupAsync();
            Console.WriteLine(
                $"Fact source-time repair: 515 candidate rows, 2 untouched controls, 258 locators, {watch.ElapsedMilliseconds} ms"
            );
            var dated = await service.SearchAsync(
                "violet",
                1024,
                new(SessionIds: [session], StartTime: 1500, EndTime: 2500)
            );
            Assert.Equal(257, dated.Hits.Count);
            Assert.All(
                dated.Hits,
                hit => Assert.Equal(2, hit["source_group_size"]!.GetValue<int>())
            );
            Assert.Empty(
                (
                    await service.SearchAsync(
                        "violet",
                        20,
                        new(SessionIds: [session], StartTime: 800000)
                    )
                ).Hits
            );
            Assert.Contains(
                (await service.SearchAsync("violet", 1024, new(SessionIds: [session]))).Hits,
                hit => hit["id"]!.GetValue<string>() == "missing-block"
            );
        }
        Assert.Contains("VECTOR_SOURCE_TIME_UNAVAILABLE", diagnostics);
        var after = await ReadRows(f.Dense);
        Assert.Equal(before.Length, after.Length);
        for (var index = 0; index < before.Length; index++)
        {
            var id = after[index]["id"]!.GetValue<string>();
            if (id is "raw-control" or "legacy-fact-control")
            {
                Assert.True(JsonNode.DeepEquals(before[index], after[index]));
                continue;
            }
            var unknown = id == "missing-block";
            if (unknown)
            {
                Assert.Null(after[index]["start_timestamp"]);
                Assert.Null(after[index]["end_timestamp"]);
            }
            else
            {
                Assert.Equal(1000, VectorRuntime.Number(after[index]["start_timestamp"]));
                Assert.Equal(2000, VectorRuntime.Number(after[index]["end_timestamp"]));
            }
            before[index].Remove("start_timestamp");
            before[index].Remove("end_timestamp");
            after[index].Remove("start_timestamp");
            after[index].Remove("end_timestamp");
            Assert.True(JsonNode.DeepEquals(before[index], after[index]));
        }
        using var reopened = new VectorTable();
        await reopened.OpenAsync(f.Dense);
        await reopened.RepairSourceTimesAsync(
            (_, _) =>
                throw new InvalidOperationException(
                    "Completed repair must not resolve sources again."
                )
        );
    }
}
