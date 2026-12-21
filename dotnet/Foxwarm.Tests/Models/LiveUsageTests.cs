using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class LiveUsageTests
{
    private static LiveUsage Usage(string root = "https://api.openai.com/v1") =>
        new(new LiveConnection(new Uri(root), "key", "gpt-live-1.2", null));

    [Fact]
    public async Task One_closed_snapshot_replaces_updates_and_survives_ledger_backfill()
    {
        using var temp = new TempDirectory();
        await using var store = new LlmRequestJournalStore(temp.Path);
        var usage = Usage();
        usage.Observe(new JsonObject { ["seconds"] = 14d }, false);
        usage.Video(true, 1000);
        usage.Video(true, 2000); // A change of source does not start a second interval.
        usage.Video(false, 4000);
        usage.Video(true, 6000);
        usage.Video(false, 7000);
        usage.Observe(new JsonObject { ["seconds"] = 16d, ["active_seconds"] = 15d, ["paused_seconds"] = 1d }, true);
        await usage.RecordAsync(store, "chat");
        var row = Assert.Single(store.QueryUsage([0, long.MaxValue], "purpose"));
        Assert.Equal(("live", 1L, 1L), (row.Key, row.Requests, row.PricedRequests));
        Assert.Equal((15 * .05 + 4 * .02 + 1 * .02) / 60, row.Cost, 12);
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(temp.Path, "state", "llm-request-journal.sqlite"), Pooling = false,
        }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT r.result_json FROM llm_usage u JOIN llm_journal_attempt_results r USING(request_id, attempt)
            WHERE u.provider_type='openai-live' AND u.session_id='chat' AND u.model_key='openai/gpt-live-1.2'
            AND u.cached_tokens IS NULL AND u.input_tokens IS NULL AND u.output_tokens IS NULL
            """;
        var kept = JsonNode.Parse(Assert.IsType<string>(command.ExecuteScalar()))!["usage"]!;
        Assert.True((bool)kept["costEstimated"]!);
        Assert.True((bool)kept["complete"]!);
        Assert.Equal(16d, (double)kept["seconds"]!);
        Assert.Equal(4d, (double)kept["videoSeconds"]!);
        command.CommandText = "DROP TABLE llm_usage";
        command.ExecuteNonQuery();
        await store.BackfillUsageAsync(CancellationToken.None);
        Assert.Equal(row, Assert.Single(store.QueryUsage([0, long.MaxValue], "purpose")));
    }

    [Fact]
    public void Unknown_rate_or_missing_final_snapshot_stays_unpriced()
    {
        var incomplete = Usage();
        incomplete.Observe(new JsonObject { ["seconds"] = 14d }, false);
        Assert.False((bool)incomplete.Result()["complete"]!);
        Assert.Null(incomplete.Result()["cost"]);
        var custom = Usage("https://live.example.test/v1");
        custom.Video(true, 0);
        custom.Video(false, 120000);
        custom.Observe(new JsonObject { ["seconds"] = 16d }, true);
        Assert.Equal(16d, (double)custom.Result()["videoSeconds"]!);
        Assert.Null(custom.Result()["cost"]);
    }
}
