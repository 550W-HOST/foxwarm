using System.Text.Json.Nodes;
using Foxwarm.Models;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests.Models;

public sealed class LlmRequestJournalTests
{
    [Fact]
    public async Task Delta_registration_preserves_every_request_across_edits_failures_and_reopen()
    {
        using var temp = new TempDirectory();
        using var reference = new TempDirectory();
        using var full = new LlmRequestJournalStore(reference.Path);
        var requests = new List<(string Id, string Bytes)>();
        static JsonObject Text(string text) => new()
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
        };
        var first = Text("first 🦊");
        var tail = Text("tail");
        var tool = JsonNode.Parse("""
            {"role":"tool","parts":[{"functionResponse":{"name":"read","response":{"output":"original"}}}]}
            """)!.AsObject();
        var summary = Text("summary");
        var retry = Text("retry");
        async Task Save(LlmRequestJournalStore store, string session, params JsonObject[] rows)
        {
            var id = await store.BeginRequestAsync(session, "normal-turn", 0, "system", new(), rows, "model", "cache");
            requests.Add((id, string.Join(",", rows.Select(LlmRequestJournalStore.EncodeCli))));
            // A sessionless request always executes the original full registration path.
            await full.BeginRequestAsync(null, "normal-turn", 0, "system", new(), rows, "model", "cache");
        }
        using (var store = new LlmRequestJournalStore(temp.Path))
        {
            await Save(store, "s", first, tool, tail);
            tool["parts"]![0]!["functionResponse"]!["response"]!["output"] = "[pruned]";
            await Save(store, "s", first, tool, tail);
            await Save(store, "s", first, tail);
            await Save(store, "s", summary, tail);
            await Save(store, "fork", summary, tail, first);
        }
        using var reopened = new LlmRequestJournalStore(temp.Path);
        using var connection = new SqliteConnection($"Data Source={reopened.FilePath};Pooling=False");
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            CREATE TABLE registrations(payload TEXT);
            CREATE TRIGGER attempted BEFORE INSERT ON llm_journal_objects WHEN NEW.object_kind='message'
            BEGIN INSERT INTO registrations VALUES(NEW.payload); END;
            CREATE TRIGGER fail_request BEFORE INSERT ON llm_journal_requests WHEN NEW.iteration=99
            BEGIN SELECT RAISE(ABORT,'failed manifest'); END;
            """;
        command.ExecuteNonQuery();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        reopened.Writer.BeforeBatch = () => release.Task;
        JsonObject[] changed = [tail, retry, summary];
        var failed = await reopened.EnqueueRequestAsync("s", "normal-turn", 99, "system", new(), changed, "model", "cache");
        var saved = Save(reopened, "s", changed);
        release.SetResult();
        await Assert.ThrowsAsync<SqliteException>(() => failed.Completion);
        await saved;
        Assert.Equal(2, reopened.Writer.LargestBatch);
        command.CommandText = "SELECT group_concat(payload) FROM registrations";
        Assert.Equal(LlmRequestJournalStore.EncodeCli(retry), command.ExecuteScalar());
        // Cross the depth limit: the next checkpoint must re-register even unchanged IDs.
        for (var i = 0; i < 5; i++)
            await Save(reopened, "s", changed);
        command.CommandText = "SELECT count(*) FROM registrations";
        Assert.Equal(4L, command.ExecuteScalar());
        foreach (var (id, bytes) in requests)
        {
            var restored = await reopened.ReconstructAsync(id);
            Assert.Equal("[" + bytes + "]", LlmRequestJournalStore.EncodeCli(restored["messages"]!));
        }
        static List<(string Id, string Kind, string Payload)> Objects(string path)
        {
            using var db = new SqliteConnection($"Data Source={path};Pooling=False");
            db.Open();
            using var query = db.CreateCommand();
            query.CommandText = "SELECT object_id,object_kind,payload FROM llm_journal_objects ORDER BY rowid";
            using var reader = query.ExecuteReader();
            var rows = new List<(string, string, string)>();
            while (reader.Read())
                rows.Add((reader.GetString(0), reader.GetString(1), reader.GetString(2)));
            return rows;
        }
        Assert.Equal(Objects(full.FilePath), Objects(reopened.FilePath));
    }

    [Fact]
    public async Task Stores_delta_reconstructs_attempts_and_exports_imports()
    {
        var root = Path.Combine(
            Path.GetTempPath(),
            "foxwarm-journal-test-" + Guid.NewGuid().ToString("N")
        );
        var importedRoot = Path.Combine(
            Path.GetTempPath(),
            "foxwarm-journal-import-" + Guid.NewGuid().ToString("N")
        );
        var export = Path.Combine(root, "export.jsonl");
        try
        {
            using var store = new LlmRequestJournalStore(root);
            var messages = new[]
            {
                new JsonObject
                {
                    ["role"] = "user",
                    ["parts"] = new JsonArray(
                        new JsonObject { ["text"] = "Hello NBSP\u00a0😀\uD83D" }
                    ),
                },
            };
            var first = await store.BeginRequestAsync(
                "session-1",
                "normal-turn",
                0,
                "System",
                new JsonArray(),
                messages,
                "model-a",
                "cache-a"
            );
            await store.AppendAttemptStartAsync(
                first,
                1,
                "model-a",
                null,
                "responses",
                new JsonObject { ["input"] = messages[0] },
                "System"
            );
            await store.AppendAttemptResultAsync(
                first,
                1,
                "success",
                new JsonObject { ["text"] = "ok" },
                null
            );
            await store.AppendAttemptStartAsync(
                first,
                2,
                "model-b",
                "virtual-a",
                "responses",
                new JsonObject { ["input"] = messages[0].DeepClone(), ["model"] = "model-b" },
                "Prompt override"
            );
            var second = await store.BeginRequestAsync(
                "session-1",
                "normal-turn",
                0,
                "System",
                new JsonArray(),
                new[]
                {
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["parts"] = new JsonArray(
                            new JsonObject { ["text"] = "Hello NBSP\u00a0😀 again" }
                        ),
                    },
                },
                "model-a",
                "cache-b"
            );

            var observed = await store.EnqueueAttemptStartAsync(
                second,
                1,
                "model-a",
                null,
                "openai-ws",
                new JsonObject { ["model"] = "model-a" },
                "System",
                parentRequestId: first,
                parentAttempt: 1
            );
            await observed.Completion;
            var reconstructed = await store.ReconstructAsync(first);
            Assert.Equal("complete", reconstructed["completeness"]?.GetValue<string>());
            Assert.Equal(
                "Hello NBSP\u00a0😀\uD83D",
                reconstructed["messages"]![0]!["parts"]![0]!["text"]!.GetValue<string>()
            );
            Assert.Equal(2, reconstructed["attempts"]!.AsArray().Count);
            Assert.Equal(
                "Prompt override",
                reconstructed["attempts"]![1]!["systemPrompt"]!.GetValue<string>()
            );
            var page = await store.ListAsync("session-1", "normal-turn", null, null, 10);
            Assert.Equal(second, page[0]!["requestId"]!.GetValue<string>());
            Assert.Equal(first, page[1]!["requestId"]!.GetValue<string>());

            await store.ExportJsonlAsync(export);
            Assert.True(File.Exists(export));
            using var imported = new LlmRequestJournalStore(importedRoot);
            Assert.True(await imported.MigrateLegacyAsync(export));
            await imported.MarkSqliteAuthorityAsync(LlmRequestJournalStore.MigrationId);
            Assert.True(await imported.HasSqliteAuthorityAsync(LlmRequestJournalStore.MigrationId));
            var successor = await imported.ReconstructAsync(second);
            var observedStart = successor["attempts"]![0]!["start"]!;
            Assert.Equal("server-steer", (string?)observedStart["origin"]);
            Assert.Equal(first, (string?)observedStart["parentRequestId"]);
            Assert.Equal(1, (int?)observedStart["parentAttempt"]);
            var importedRequest = await imported.ReconstructAsync(first);
            Assert.Equal("complete", importedRequest["completeness"]?.GetValue<string>());
            Assert.Equal(
                "Hello NBSP\u00a0😀\uD83D",
                importedRequest["messages"]![0]!["parts"]![0]!["text"]!.GetValue<string>()
            );
        }
        finally
        {
            if (Directory.Exists(root))
                Directory.Delete(root, true);
            if (Directory.Exists(importedRoot))
                Directory.Delete(importedRoot, true);
        }
    }

    [Fact]
    public async Task Migration_rejects_duplicate_attempt_results_and_retains_source()
    {
        var root = Path.Combine(
            Path.GetTempPath(),
            "foxwarm-journal-duplicate-root-" + Guid.NewGuid().ToString("N")
        );
        var source = Path.Combine(root, "legacy.jsonl");
        var importedRoot = Path.Combine(
            Path.GetTempPath(),
            "foxwarm-journal-duplicate-import-" + Guid.NewGuid().ToString("N")
        );
        try
        {
            using (var store = new LlmRequestJournalStore(root))
            {
                var requestId = await store.BeginRequestAsync(
                    "session",
                    "normal-turn",
                    0,
                    "System",
                    new JsonArray(),
                    new[]
                    {
                        new JsonObject
                        {
                            ["role"] = "user",
                            ["parts"] = new JsonArray(new JsonObject { ["text"] = "hello" }),
                        },
                    },
                    "model",
                    "cache"
                );
                await store.AppendAttemptStartAsync(
                    requestId,
                    1,
                    "model",
                    null,
                    "responses",
                    new JsonObject { ["input"] = "hello" },
                    "System"
                );
                await store.AppendAttemptResultAsync(
                    requestId,
                    1,
                    "success",
                    new JsonObject { ["text"] = "done" },
                    null
                );
                await store.ExportJsonlAsync(source);
            }
            var lines = (await File.ReadAllLinesAsync(source)).ToList();
            var result = lines
                .Select(line => JsonNode.Parse(line)!.AsObject())
                .Single(record => record["kind"]?.GetValue<string>() == "attempt-result");
            result["eventId"] = "sha256:duplicate-event-id";
            lines.Add(result.ToJsonString());
            await File.WriteAllLinesAsync(source, lines);
            using var imported = new LlmRequestJournalStore(importedRoot);
            await Assert.ThrowsAsync<InvalidDataException>(() =>
                imported.MigrateLegacyAsync(source)
            );
            Assert.True(File.Exists(source));
            Assert.Empty(await imported.ListAsync(null, null, null, null, 10));
        }
        finally
        {
            if (Directory.Exists(root))
                Directory.Delete(root, true);
            if (Directory.Exists(importedRoot))
                Directory.Delete(importedRoot, true);
        }
    }
}
