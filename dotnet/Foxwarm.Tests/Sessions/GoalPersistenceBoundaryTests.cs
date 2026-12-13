using System.Reflection;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class GoalPersistenceBoundaryTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    [Fact]
    public async Task Strict_owner_save_migrates_goal_once_and_identity_move_does_not_duplicate_task()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        await using var manager = new SessionManager(
            data,
            work,
            Options,
            HostModels.ForTest(Options)
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "goal-owner", null, null);
        owner.Entry.WithState(state => state.AuthorityEnvelope["goalState"] = Goal("ship it"));

        await manager.MoveIdentityAsync(
            owner,
            new JsonObject { ["newSessionId"] = "goal-owner-moved" }
        );
        var moved = await manager.RequiredAsync("goal-owner-moved");
        Assert.Null(moved.Entry.Snapshot().AuthorityEnvelope["goalState"]);
        Assert.Null(
            (await moved.AuthorityStore.LoadAsync(moved.Id))!.AuthorityEnvelope["goalState"]
        );
        Assert.Equal(1, CountTasks(data));

        await moved.Entry.SaveLane.SaveStrictAsync();
        Assert.Equal(1, CountTasks(data));
    }

    private static JsonObject Goal(string text) => new() { ["goal"] = text, ["anchorSeq"] = 0 };

    private static int CountTasks(string data)
    {
        using var db = new SqliteConnection(
            $"Data Source={Path.Combine(data, "state", "tasks.sqlite")}"
        );
        db.Open();
        using var command = db.CreateCommand();
        command.CommandText = "SELECT COUNT(*) FROM tasks";
        return Convert.ToInt32(command.ExecuteScalar());
    }

    private sealed class TempDirectory : IDisposable
    {
        internal string Path { get; } =
            System.IO.Path.Combine(
                System.IO.Path.GetTempPath(),
                "foxwarm-goal-boundary-tests-" + Guid.NewGuid().ToString("N")
            );

        public TempDirectory() => Directory.CreateDirectory(Path);

        public void Dispose() => Directory.Delete(Path, true);
    }
}
