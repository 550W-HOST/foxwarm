using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tests.Hosted;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class TaskStoreTests
{
    [Fact]
    public async Task IndependentConnectionsAllowOnlyOneSuccessfulClaim()
    {
        using var temp = new TempDirectory();
        using var first = OpenStore(temp.Path, id => id, _ => []);
        using var second = OpenStore(temp.Path, id => id, _ => []);
        var created = first.Execute(
            new JsonObject { ["action"] = "create", ["title"] = "race" },
            "creator"
        );
        var id = created.Payload["task"]!["id"]!.GetValue<string>();
        var results = await Task.WhenAll(
            Task.Run(() => TryClaim(first, id, "one")),
            Task.Run(() => TryClaim(second, id, "two"))
        );
        Assert.Equal(1, results.Count(value => value));
        Assert.Equal(
            "active",
            first.Execute(new JsonObject { ["action"] = "get", ["taskId"] = id }, null).Payload[
                "task"
            ]!["status"]!.GetValue<string>()
        );
    }

    private static bool TryClaim(TaskStore store, string id, string actor)
    {
        try
        {
            store.Execute(new JsonObject { ["action"] = "claim", ["taskId"] = id }, actor);
            return true;
        }
        catch (TaskError)
        {
            return false;
        }
    }

    [Fact]
    public void OpensOldSchemaAndWritesCanonicalReferencesReadableBySourceShape()
    {
        using var temp = new TempDirectory();
        var path = System.IO.Path.Combine(temp.Path, "state", "tasks.sqlite");
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
        using (var db = new SqliteConnection($"Data Source={path}"))
        {
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText =
                "CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL,description TEXT,status TEXT NOT NULL,parentTaskId TEXT,createdBySessionId TEXT NOT NULL,ownerSessionId TEXT,result TEXT,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,completedAt INTEGER,cancelledAt INTEGER); INSERT INTO tasks VALUES('task_old','legacy',NULL,'open',NULL,'old',NULL,NULL,1,1,NULL,NULL); CREATE TABLE task_notes(id INTEGER PRIMARY KEY,taskId TEXT NOT NULL,sessionId TEXT NOT NULL,text TEXT NOT NULL,createdAt INTEGER NOT NULL);";
            command.ExecuteNonQuery();
        }
        using var store = new TaskStore(
            temp.Path,
            id => id == "old" ? "main" : id,
            id => id == "main" ? ["old"] : []
        );
        var before = store.Execute(
            new JsonObject { ["action"] = "get", ["taskId"] = "task_old" },
            null
        );
        Assert.Equal("main", before.Payload["task"]!["createdBySessionId"]!.GetValue<string>());
        Assert.Null(before.Payload["task"]!["planStep"]);
        store.Execute(new JsonObject { ["action"] = "claim", ["taskId"] = "task_old" }, "old");
        var updated = store.Execute(
            new JsonObject { ["action"] = "update", ["taskId"] = "task_old", ["planStep"] = "draft" },
            "old"
        );
        Assert.Equal("draft", updated.Payload["task"]!["planStep"]!.GetValue<string>());
        using var sourceShape = new SqliteConnection($"Data Source={path}");
        sourceShape.Open();
        using var read = sourceShape.CreateCommand();
        read.CommandText =
            "SELECT createdBySessionId,ownerSessionId,assignmentRevision,planStep FROM tasks WHERE id='task_old'";
        using var row = read.ExecuteReader();
        Assert.True(row.Read());
        Assert.Equal("main", row.GetString(0));
        Assert.Equal("main", row.GetString(1));
        Assert.Equal(0L, row.GetInt64(2));
        Assert.Equal("draft", row.GetString(3));
    }

    [Fact]
    public void Plan_step_is_attached_changed_by_the_creator_and_cleared()
    {
        using var temp = new TempDirectory();
        using var store = OpenStore(temp.Path, id => id, _ => []);
        var created = store.Execute(
            new JsonObject
            {
                ["action"] = "create",
                ["title"] = "Draft",
                ["planStep"] = " draft ",
                ["ownerSessionId"] = "worker",
            },
            "creator"
        );
        var id = created.Payload["task"]!["id"]!.GetValue<string>();
        Assert.Equal("draft", created.Payload["task"]!["planStep"]!.GetValue<string>());
        Assert.Equal(
            "draft",
            store.Execute(new JsonObject { ["action"] = "get", ["taskId"] = id }, null).Payload["task"]!["planStep"]!.GetValue<string>()
        );
        var listed = store.Execute(
            new JsonObject { ["action"] = "list", ["scope"] = "current-session" },
            "creator"
        ).Payload["tasks"]!.AsArray();
        Assert.Equal("draft", Assert.Single(listed)!["planStep"]!.GetValue<string>());

        var forbidden = Assert.Throws<TaskError>(() =>
            store.Execute(
                new JsonObject { ["action"] = "update", ["taskId"] = id, ["planStep"] = "build" },
                "worker"
            )
        );
        Assert.Equal("TASK_FORBIDDEN", forbidden.Code);
        Assert.Equal(
            "draft",
            store.Execute(new JsonObject { ["action"] = "get", ["taskId"] = id }, null).Payload["task"]!["planStep"]!.GetValue<string>()
        );

        var changed = store.Execute(
            new JsonObject { ["action"] = "update", ["taskId"] = id, ["planStep"] = "build" },
            "creator"
        );
        Assert.Equal("build", changed.Payload["task"]!["planStep"]!.GetValue<string>());
        var details = store.Execute(new JsonObject { ["action"] = "get", ["taskId"] = id }, null).Payload;
        Assert.Contains(
            details["notes"]!.AsArray(),
            note => note!["text"]!.GetValue<string>() == "Plan step changed from draft to build."
        );

        var cleared = store.Execute(
            new JsonObject { ["action"] = "update", ["taskId"] = id, ["planStep"] = null },
            "creator"
        );
        Assert.Null(cleared.Payload["task"]!["planStep"]);
        details = store.Execute(new JsonObject { ["action"] = "get", ["taskId"] = id }, null).Payload;
        Assert.Contains(
            details["notes"]!.AsArray(),
            note => note!["text"]!.GetValue<string>() == "Plan step changed from build to none."
        );

        store.Execute(
            new JsonObject { ["action"] = "update", ["taskId"] = id, ["title"] = "Renamed" },
            "worker"
        );
    }

    [Fact]
    public void Plan_step_validation_rejects_bad_values_and_user_creates()
    {
        using var temp = new TempDirectory();
        using var store = OpenStore(temp.Path, id => id, _ => []);
        var bad = new JsonNode?[]
        {
            JsonValue.Create(""),
            JsonValue.Create("   "),
            JsonValue.Create("a\nb"),
            JsonValue.Create("a\tb"),
            JsonValue.Create(new string('x', 129)),
            JsonValue.Create(5),
            null,
        };
        foreach (var value in bad)
        {
            var args = new JsonObject { ["action"] = "create", ["title"] = "Bad", ["planStep"] = value?.DeepClone() };
            var error = Assert.Throws<TaskError>(() => store.Execute(args, "creator"));
            Assert.Equal("TASK_INVALID_ARGS", error.Code);
        }
        var id = store.Execute(
            new JsonObject { ["action"] = "create", ["title"] = "Good", ["planStep"] = new string('x', 128) },
            "creator"
        ).Payload["task"]!["id"]!.GetValue<string>();
        foreach (var value in bad.Where(value => value is not null))
        {
            var args = new JsonObject { ["action"] = "update", ["taskId"] = id, ["planStep"] = value!.DeepClone() };
            var error = Assert.Throws<TaskError>(() => store.Execute(args, "creator"));
            Assert.Equal("TASK_INVALID_ARGS", error.Code);
        }
        var user = Assert.Throws<TaskError>(() =>
            store.ExecuteAsUserAsync(
                new JsonObject { ["action"] = "create", ["title"] = "User", ["planStep"] = "draft" }
            ).GetAwaiter().GetResult()
        );
        Assert.Equal("TASK_INVALID_ARGS", user.Code);
    }

    private static TaskStore OpenStore(
        string root,
        Func<string, string?> resolve,
        Func<string, IReadOnlyList<string>> aliases
    ) => new(
        HostedTestBackend.Active ? HostedTestBackend.Create(root).Tasks : new SqliteTaskRowStore(root),
        resolve,
        aliases
    );

    private sealed class TempDirectory : IDisposable
    {
        internal string Path { get; } =
            System.IO.Path.Combine(
                System.IO.Path.GetTempPath(),
                "foxwarm-task-tests-" + Guid.NewGuid().ToString("N")
            );

        public TempDirectory() => Directory.CreateDirectory(Path);

        public void Dispose() => Directory.Delete(Path, true);
    }
}
