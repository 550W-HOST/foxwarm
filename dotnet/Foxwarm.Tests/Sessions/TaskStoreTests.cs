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
        store.Execute(new JsonObject { ["action"] = "claim", ["taskId"] = "task_old" }, "old");
        using var sourceShape = new SqliteConnection($"Data Source={path}");
        sourceShape.Open();
        using var read = sourceShape.CreateCommand();
        read.CommandText =
            "SELECT createdBySessionId,ownerSessionId,assignmentRevision FROM tasks WHERE id='task_old'";
        using var row = read.ExecuteReader();
        Assert.True(row.Read());
        Assert.Equal("main", row.GetString(0));
        Assert.Equal("main", row.GetString(1));
        Assert.Equal(0L, row.GetInt64(2));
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
