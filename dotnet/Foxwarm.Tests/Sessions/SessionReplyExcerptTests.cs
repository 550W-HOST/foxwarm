using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class SessionReplyExcerptTests
{
    [Fact]
    public void Extract_returns_first_non_empty_plain_text_line_with_markdown_stripped_and_200_char_cap()
    {
        Assert.Null(SessionReplyExcerpt.Extract(null));
        Assert.Null(SessionReplyExcerpt.Extract("   \n\t\n  "));
        Assert.Null(SessionReplyExcerpt.Extract("```ts\n```"));
        Assert.Null(SessionReplyExcerpt.Extract("---\n***\n___"));

        Assert.Equal(
            "Summary of SessionCatalog changes",
            SessionReplyExcerpt.Extract("\n  ## **Summary** of `SessionCatalog` changes ##\n\nMore details here.")
        );
        Assert.Equal(
            "Updated SessionRowContent.tsx and fixed snake_case_name handling.",
            SessionReplyExcerpt.Extract(
                "> - [x] Updated [SessionRowContent.tsx](packages/webui/src/components/SessionRowContent.tsx) and **fixed** `snake_case_name` handling.\nSecond line."
            )
        );
        Assert.Equal(
            "Image preview and emphasis kept clean",
            SessionReplyExcerpt.Extract(
                "---\n\n![Image preview](https://example.com/a.png) and _emphasis_   ~~kept~~ *clean*\nSecond line."
            )
        );
        Assert.Equal(
            "const answer = 42;",
            SessionReplyExcerpt.Extract("```ts\nconst answer = 42;\n```")
        );

        var longLine = new string('a', 260);
        var capped = SessionReplyExcerpt.Extract(longLine)!;
        Assert.Equal(SessionReplyExcerpt.MaxLength, capped.Length);
        Assert.EndsWith("…", capped, StringComparison.Ordinal);

        // Surrogate pair right at the truncation boundary is not split.
        var emojiLine = new string('x', 198) + "🦊tail";
        var cappedEmoji = SessionReplyExcerpt.Extract(emojiLine)!;
        Assert.True(cappedEmoji.Length <= SessionReplyExcerpt.MaxLength);
        Assert.False(char.IsHighSurrogate(cappedEmoji[^2]));
    }

    [Fact]
    public void FromHistory_ignores_thinking_tool_calls_system_rows_and_notices_and_takes_latest_model_text()
    {
        var history = SessionHistory.FromJson(
            [
                new JsonObject
                {
                    ["role"] = "user",
                    ["parts"] = new JsonArray(new JsonObject { ["text"] = "Check the status" }),
                    ["__meta"] = new JsonObject { ["seq"] = 1, ["timestamp"] = 100 },
                },
                new JsonObject
                {
                    ["role"] = "model",
                    ["parts"] = new JsonArray(
                        new JsonObject { ["thinking"] = "Internal reasoning" },
                        new JsonObject { ["text"] = "Earlier **reply** line\nSecond line" }
                    ),
                    ["__meta"] = new JsonObject { ["seq"] = 2, ["timestamp"] = 200 },
                },
                new JsonObject
                {
                    ["role"] = "model",
                    ["parts"] = new JsonArray(
                        new JsonObject { ["text"] = "Claude thinking", ["thinking"] = true },
                        new JsonObject
                        {
                            ["functionCall"] = new JsonObject
                            {
                                ["id"] = "c1",
                                ["name"] = "exec",
                                ["args"] = new JsonObject(),
                            },
                        }
                    ),
                    ["__meta"] = new JsonObject { ["seq"] = 3, ["timestamp"] = 300 },
                },
                new JsonObject
                {
                    ["role"] = "model",
                    ["modelVisible"] = false,
                    ["parts"] = new JsonArray(new JsonObject { ["text"] = "Hidden notice" }),
                    ["__meta"] = new JsonObject
                    {
                        ["seq"] = 4,
                        ["timestamp"] = 400,
                        ["noticeType"] = "system-event",
                    },
                },
                new JsonObject
                {
                    ["role"] = "model",
                    ["parts"] = new JsonArray(new JsonObject { ["text"] = "Context summary" }),
                    ["__meta"] = new JsonObject
                    {
                        ["contextBlock"] = new JsonObject
                        {
                            ["id"] = 1,
                            ["level"] = 1,
                            ["sourceKind"] = "message",
                            ["sourceStart"] = 1,
                            ["sourceEnd"] = 2,
                            ["rawStartSeq"] = 1,
                            ["rawEndSeq"] = 2,
                        },
                    },
                },
            ]
        );
        Assert.Equal("Earlier reply line", SessionReplyExcerpt.FromHistory(history));
        Assert.True(SessionReplyExcerpt.HasContextBlock(history));
    }

    [Fact]
    public void Schema_v3_upgrades_to_v4_with_null_excerpts_for_existing_rows_and_inspection_accepts_both()
    {
        using var temp = new TempDirectory();
        var file = Path.Combine(temp.Path, "state", "catalog.sqlite");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);

        // Seed a v1 catalog with one row.
        var v1Sql = File.ReadAllText(
            Path.Combine(
                VectorFixture.Repository(),
                "dotnet",
                "Foxwarm.Tests",
                "Fixtures",
                "catalog-v1-fixture.sql"
            )
        );
        const string insertV1Row = """
            INSERT INTO session_catalog(
              session_id, agent, parent_reference, parent_session_id, display_name,
              archived, pinned, sidebar_order, last_message_time, message_count,
              busy, queue_length, managed_pending_count, current_node, cwd,
              vector_index_position, metadata_json
            ) VALUES (
              'legacy', 'main', NULL, NULL, 'Legacy session',
              0, 0, NULL, 1000, 1,
              0, 0, 0, 'master', NULL,
              NULL, '{"id":"legacy","agent":"main","aliases":[],"busy":false,"queueLength":0,"managedPendingCount":0,"currentNode":"master","displayName":"Legacy session","meta":{"lastMessageTime":1000,"messageCount":1}}'
            );
            """;
        using (var db = new SqliteConnection($"Data Source={file};Pooling=False"))
        {
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText = v1Sql + "\n" + insertV1Row;
            command.ExecuteNonQuery();
        }

        // Read-only inspection succeeds on pre-v4 databases (no last_reply_excerpt column).
        using (var inspector = new SessionCatalog(temp.Path))
        {
            var inspected = inspector.ReadForInspection();
            Assert.NotEmpty(inspected);
            Assert.All(inspected, entry => Assert.Null(entry.Main["lastReplyExcerpt"]));
        }

        // Open migrates v1 -> v2 -> v3 -> v4; existing rows start with NULL last_reply_excerpt.
        using (var catalog = new SessionCatalog(temp.Path))
        {
            catalog.Initialize();
            var rows = catalog.List();
            Assert.NotEmpty(rows);
            Assert.All(rows, row => Assert.Null(row["lastReplyExcerpt"]));
        }

        using (var db = new SqliteConnection($"Data Source={file};Mode=ReadOnly;Pooling=False"))
        {
            db.Open();
            Assert.Equal(4L, Scalar(db, "PRAGMA user_version"));
            Assert.Equal("4", Scalar(db, "SELECT value FROM catalog_metadata WHERE key='schema_version'"));
            Assert.Equal(
                1L,
                Scalar(
                    db,
                    "SELECT count(*) FROM pragma_table_info('session_catalog') WHERE name='last_reply_excerpt'"
                )
            );
            Assert.Equal(
                0L,
                Scalar(
                    db,
                    "SELECT count(*) FROM session_catalog WHERE last_reply_excerpt IS NOT NULL"
                )
            );
        }

        // Now test a direct v3 -> v4 upgrade (table without last_reply_excerpt and user_version = 3).
        using var v3Dir = new TempDirectory();
        var v3File = Path.Combine(v3Dir.Path, "state", "catalog.sqlite");
        Directory.CreateDirectory(Path.GetDirectoryName(v3File)!);
        using (var db = new SqliteConnection($"Data Source={v3File};Pooling=False"))
        {
            db.Open();
            using var init = db.CreateCommand();
            init.CommandText = v1Sql + "\n" + insertV1Row;
            init.ExecuteNonQuery();
        }
        // Upgrade once to v4, then recreate a real v3 table without last_reply_excerpt.
        using (var seed = new SessionCatalog(v3Dir.Path))
            seed.Initialize();
        using (var db = new SqliteConnection($"Data Source={v3File};Pooling=False"))
        {
            db.Open();
            using var downgrade = db.CreateCommand();
            downgrade.CommandText = """
                ALTER TABLE session_catalog DROP COLUMN last_reply_excerpt;
                UPDATE catalog_metadata SET value='3' WHERE key='schema_version';
                PRAGMA user_version=3;
                """;
            downgrade.ExecuteNonQuery();
        }
        using (var inspector = new SessionCatalog(v3Dir.Path))
            Assert.NotEmpty(inspector.ReadForInspection());
        using (var upgraded = new SessionCatalog(v3Dir.Path))
        {
            upgraded.Initialize();
            Assert.All(upgraded.List(), row => Assert.Null(row["lastReplyExcerpt"]));
        }
        using (var db = new SqliteConnection($"Data Source={v3File};Mode=ReadOnly;Pooling=False"))
        {
            db.Open();
            Assert.Equal(4L, Scalar(db, "PRAGMA user_version"));
            Assert.Equal("4", Scalar(db, "SELECT value FROM catalog_metadata WHERE key='schema_version'"));
        }
    }

    [Fact]
    public async Task Committed_reply_updates_catalog_column_and_DTO_without_writing_to_authority_JSON()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        var models = HostModels.ForTest(options);
        await using var manager = new SessionManager(data, work, options, models);
        await manager.LoadAsync();
        var parent = await manager.CreateNamedAsync("main", "parent", null, null);
        var child = await manager.CreateNamedAsync(
            "main",
            "child",
            null,
            null,
            parentSessionId: parent.Id
        );
        var runtime = new SessionRuntime(manager);

        Assert.Null(new SessionListQueries(runtime).Projection(child.Id)!["lastReplyExcerpt"]);

        // Commit a user message and a model reply with markdown.
        await child.Entry.SaveLane.CommitCanonicalAppendAsync(
            state =>
                LocalSessionTurnHost.PrepareCanonicalAppend(
                    state,
                    [
                        new JsonObject
                        {
                            ["role"] = "user",
                            ["parts"] = new JsonArray(new JsonObject { ["text"] = "Status?" }),
                        },
                        new JsonObject
                        {
                            ["role"] = "model",
                            ["parts"] = new JsonArray(
                                new JsonObject { ["thinking"] = "Let me check" },
                                new JsonObject
                                {
                                    ["text"] = "## **All green** on `catalog.sqlite`\nDetails below.",
                                }
                            ),
                        },
                    ],
                    [],
                    updateLastMessageTime: true,
                    finalizing: false,
                    () => 1_700_000_000_000
                )
        );

        const string expected = "All green on catalog.sqlite";
        Assert.Equal(expected, manager.Catalog.Get(child.Id)!["lastReplyExcerpt"]!.GetValue<string>());
        Assert.Equal(
            expected,
            new SessionListQueries(runtime).Projection(child.Id)!["lastReplyExcerpt"]!.GetValue<string>()
        );
        var childRows = manager.Catalog.Children([(parent.Id, null)], "time", 10, null)[0].Rows;
        Assert.Equal(expected, childRows.Single()["lastReplyExcerpt"]!.GetValue<string>());

        // Column holds the excerpt; metadata_json does not duplicate it; authority JSON never stores it.
        using (
            var db = new SqliteConnection(
                $"Data Source={((SessionCatalog)manager.Catalog).FilePath};Mode=ReadOnly;Pooling=False"
            )
        )
        {
            db.Open();
            Assert.Equal(
                expected,
                Scalar(
                    db,
                    "SELECT last_reply_excerpt FROM session_catalog WHERE session_id='child'"
                )
            );
            var metadataJson = (string)
                Scalar(db, "SELECT metadata_json FROM session_catalog WHERE session_id='child'")!;
            Assert.DoesNotContain("lastReplyExcerpt", metadataJson, StringComparison.Ordinal);
        }
        var authorityJson = await File.ReadAllTextAsync(
            Path.Combine(data, "state", "sessions", "child.json")
        );
        Assert.DoesNotContain("lastReplyExcerpt", authorityJson, StringComparison.Ordinal);

        // Presentation updates (rename) preserve the excerpt.
        await manager.RenameAsync(child.Id, "Renamed child");
        Assert.Equal(expected, manager.Catalog.Get(child.Id)!["lastReplyExcerpt"]!.GetValue<string>());

        // Clearing history resets the excerpt to null.
        await child.Entry.SaveLane.DeleteMessagesAsync(2);
        Assert.Null(manager.Catalog.Get(child.Id)!["lastReplyExcerpt"]);
        Assert.Null(new SessionListQueries(runtime).Projection(child.Id)!["lastReplyExcerpt"]);
    }

    [Fact]
    public async Task Existing_rows_stay_null_at_startup_and_backfill_lazily_on_owner_load()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        var models = HostModels.ForTest(options);

        string catalogPath;
        await using (var first = new SessionManager(data, work, options, models))
        {
            await first.LoadAsync();
            catalogPath = ((SessionCatalog)first.Catalog).FilePath;
            var owner = await first.CreateNamedAsync("main", "legacy-row", null, null);
            await owner.Entry.SaveLane.CommitCanonicalAppendAsync(
                state =>
                    LocalSessionTurnHost.PrepareCanonicalAppend(
                        state,
                        [
                            new JsonObject
                            {
                                ["role"] = "model",
                                ["parts"] = new JsonArray(
                                    new JsonObject { ["text"] = "Recovered on demand." }
                                ),
                            },
                        ],
                        [],
                        updateLastMessageTime: true,
                        finalizing: false,
                        () => 1_700_000_000_000
                    )
            );
        }

        // Simulate a v3 -> v4 upgraded row whose last_reply_excerpt is NULL.
        using (var db = new SqliteConnection($"Data Source={catalogPath};Pooling=False"))
        {
            db.Open();
            using var clear = db.CreateCommand();
            clear.CommandText = "UPDATE session_catalog SET last_reply_excerpt = NULL";
            clear.ExecuteNonQuery();
        }

        await using var cold = new SessionManager(data, work, options, models);
        var admissions = new List<string>();
        cold.AdmissionReadObserved = admissions.Add;
        await cold.LoadAsync();

        // Startup and list queries must not hydrate Sessions or scan history.
        Assert.Empty(admissions);
        var runtime = new SessionRuntime(cold);
        Assert.Null(new SessionListQueries(runtime).Projection("legacy-row")!["lastReplyExcerpt"]);
        Assert.Empty(admissions);

        // Once the owner actually loads the Session, the already-read history fills the column.
        await cold.RequiredAsync("legacy-row");
        Assert.Equal(["legacy-row"], admissions);
        Assert.Equal(
            "Recovered on demand.",
            cold.Catalog.Get("legacy-row")!["lastReplyExcerpt"]!.GetValue<string>()
        );
        Assert.Equal(
            "Recovered on demand.",
            new SessionListQueries(runtime).Projection("legacy-row")!["lastReplyExcerpt"]!.GetValue<string>()
        );
    }

    private static object? Scalar(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }
}
