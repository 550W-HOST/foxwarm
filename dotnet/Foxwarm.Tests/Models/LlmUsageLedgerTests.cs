using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests.Models;

public sealed class LlmUsageLedgerTests : IDisposable
{
    private readonly string root = Path.Combine(
        Path.GetTempPath(),
        "foxwarm-usage-ledger-" + Guid.NewGuid().ToString("N")
    );

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        if (Directory.Exists(root))
            Directory.Delete(root, recursive: true);
    }

    private static readonly long[] Everything = [0, long.MaxValue];

    private static JsonObject Usage(long cached, long input, long output, double? cost)
    {
        var usage = new JsonObject
        {
            ["cachedTokens"] = cached,
            ["inputTokens"] = input,
            ["outputTokens"] = output,
        };
        if (cost is not null)
            usage["cost"] = cost;
        return usage;
    }

    private static async Task<string> StartAsync(
        LlmRequestJournalStore store,
        string? session,
        string purpose,
        string model,
        string? virtualKey = null
    )
    {
        var id = await store.BeginRequestAsync(
            session,
            purpose,
            0,
            "System",
            new JsonArray(),
            [
                new JsonObject
                {
                    ["role"] = "user",
                    ["parts"] = new JsonArray(new JsonObject { ["text"] = "hi" }),
                },
            ],
            virtualKey ?? model,
            "cache"
        );
        await store.AppendAttemptStartAsync(
            id,
            1,
            model,
            virtualKey,
            "openai-responses",
            new JsonObject { ["input"] = "hi" },
            "System"
        );
        return id;
    }

    private static ChatResult Result(JsonObject? usage) =>
        new(
            new JsonObject
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = "ok" }),
            },
            usage
        );

    // What a version without the ledger leaves behind: the result row only.
    private static Task LegacySuccessAsync(
        LlmRequestJournalStore store,
        string id,
        JsonObject? usage
    ) =>
        store.AppendAttemptResultAsync(
            id,
            1,
            "success",
            new JsonObject { ["text"] = "ok", ["usage"] = usage },
            null
        );

    private static long Count(string root, string sql = "SELECT count(*) FROM llm_usage")
    {
        using var connection = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = Path.Combine(root, "state", "llm-request-journal.sqlite"),
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false,
            }.ToString()
        );
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return Convert.ToInt64(command.ExecuteScalar());
    }

    private static string Metadata(string root, string key) =>
        Count(root, $"SELECT CAST(value AS INTEGER) FROM llm_journal_metadata WHERE key='{key}'").ToString();

    private static long MaxResult(string root) =>
        Count(root, "SELECT max(rowid) FROM llm_journal_attempt_results");

    [Fact]
    public async Task Redaction_and_usage_sessions_come_from_separate_persisted_ledgers()
    {
        await using (var store = new LlmRequestJournalStore(root))
        {
            var plain = await StartAsync(store, "plain", "normal-turn", "p/m");
            await store.AppendChatResultAsync(plain, 1, Result(Usage(0, 2, 3, null)));
            var masked = await StartAsync(store, "masked", "normal-turn", "p/m");
            var record = new LlmRedactionRecord(
                "masked", "normal-turn", "p/m", "p", "openai-responses", null, null,
                1, 0, new JsonObject { ["PERSON"] = 1 }, new JsonObject(),
                1, 1, 0, 1, 5, false
            );
            await store.AppendChatResultAsync(masked, 1, Result(Usage(0, 2, 3, null)), redaction: record);
        }

        await using var reopened = new LlmRequestJournalStore(root);
        Assert.Equal(new[] { "masked", "plain" }, reopened.UsageSessions(0, long.MaxValue).Order());
        Assert.Equal("masked", Assert.Single(reopened.RedactionSessions(0, long.MaxValue)));
        var cell = Assert.Single(reopened.QueryRedaction(Everything, "provider_key", bySession: true));
        Assert.Equal(("p", "masked", 1L), (cell.Key, cell.SessionId, cell.Attempts));
        Assert.Equal(1, cell.Labels["PERSON"]);
    }

    [Fact]
    public async Task Backfill_rebuilds_history_newest_first_resumes_and_catches_up_after_a_downgrade()
    {
        var ids = new List<string>();
        await using (var store = new LlmRequestJournalStore(root))
        {
            for (var index = 0; index < 5; index++)
            {
                var id = await StartAsync(store, index % 2 == 0 ? "even" : null, "btw", "p/m");
                await LegacySuccessAsync(store, id, Usage(1, 2, 3, index == 4 ? null : 0.5));
                ids.Add(id);
            }
            var failed = await StartAsync(store, "even", "btw", "p/m");
            await store.AppendAttemptResultAsync(failed, 1, "abort", null, new JsonObject());
            // A legacy result without usage still counts as a request with unknown usage.
            var odd = await StartAsync(store, "odd", "btw", "x/y");
            await store.AppendAttemptResultAsync(odd, 1, "success", new JsonObject { ["text"] = "legacy" }, null);
            Assert.Equal(0, Count(root));
            Assert.False(store.UsageCoverage().Complete);

            using var stop = new CancellationTokenSource();
            var batches = 0;
            store.UsageRecorded += () =>
            {
                if (++batches == 1)
                    stop.Cancel();
            };
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                store.BackfillUsageAsync(stop.Token, batchSize: 2)
            );
            // The newest batch (the usage-less result and the newest legacy one) committed first.
            Assert.Equal(2, Count(root));
            Assert.Equal(1, Count(root, "SELECT count(*) FROM llm_usage WHERE model_key='x/y' AND input_tokens IS NULL AND cost IS NULL"));
            Assert.False(store.UsageCoverage().Complete);
        }

        await using (var store = new LlmRequestJournalStore(root))
        {
            await store.BackfillUsageAsync(CancellationToken.None, batchSize: 2);
            Assert.Equal(6, Count(root));
            Assert.True(store.UsageCoverage().Complete);
            var total = Assert.Single(store.QueryUsage(Everything, null));
            Assert.Equal((6L, 5L, 10L, 15L, 4L), (total.Requests, total.CachedTokens, total.InputTokens, total.OutputTokens, total.PricedRequests));
            Assert.Equal(2, total.Cost, 10);
            Assert.Equal(3, Count(root, "SELECT count(*) FROM llm_usage WHERE session_id='even'"));
            Assert.Equal(1, Count(root, "SELECT count(*) FROM llm_usage WHERE provider_key='x'"));

            // A version without the ledger writes more results; the next start covers them.
            var late = await StartAsync(store, "even", "btw", "p/m");
            await LegacySuccessAsync(store, late, Usage(0, 1, 0, 0.1));
            var live = await StartAsync(store, "even", "btw", "p/m");
            await store.AppendChatResultAsync(live, 1, Result(Usage(0, 1, 0, 0.1)));
            Assert.Equal(7, Count(root));
            await store.BackfillUsageAsync(CancellationToken.None);
            Assert.Equal(8, Count(root));
            Assert.Equal(MaxResult(root).ToString(), Metadata(root, "usage-ledger-high"));
            // Reruns are idempotent.
            await store.BackfillUsageAsync(CancellationToken.None);
            Assert.Equal(8, Count(root));
        }
    }
}
