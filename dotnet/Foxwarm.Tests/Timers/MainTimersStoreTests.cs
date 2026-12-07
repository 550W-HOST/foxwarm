using System.Text.Json.Nodes;
using Foxwarm.Timers;

namespace Foxwarm.Tests;

public sealed class MainTimersStoreTests
{
    private static string Store(string root) => Path.Combine(root, "state", "timers.json");

    [Theory]
    [InlineData("{broken")]
    [InlineData("{\"timers\":{}}")]
    public async Task Malformed_store_refuses_changes_and_preserves_the_file(string payload)
    {
        using var temp = new TempDirectory();
        var path = Store(temp.Path);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        await File.WriteAllTextAsync(path, payload);
        await using var timers = new MainTimers(temp.Path, _ => Task.CompletedTask);
        await timers.LoadAsync();
        timers.Start();
        Assert.Throws<TimerStoreUnavailableException>(() => timers.List("owner"));
        await Assert.ThrowsAsync<TimerStoreUnavailableException>(() =>
            timers.CreateAsync(new JsonObject { ["sessionId"] = "owner" }, default)
        );
        Assert.Equal(payload, await File.ReadAllTextAsync(path));
    }

    [Fact]
    public async Task Completion_of_an_old_one_shot_preserves_a_durable_replacement()
    {
        using var temp = new TempDirectory();
        var entered = new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using (var timers = new MainTimers(temp.Path, async row =>
        {
            entered.TrySetResult(row);
            await release.Task;
        }))
        {
            await timers.LoadAsync();
            var first = await timers.CreateAsync(new JsonObject
            {
                ["sessionId"] = "owner",
                ["createdAt"] = 1,
                ["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 40,
                ["message"] = "original",
            }, default);
            var id = first["id"]!.GetValue<string>();
            timers.Start();
            try
            {
                var delivered = await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
                Assert.Equal("original", delivered["message"]!.GetValue<string>());
                var replacement = timers.Get(id, "owner");
                replacement["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 60_000;
                replacement["message"] = "replacement";
                await timers.UpdateAsync(id, replacement, default);
            }
            finally
            {
                release.TrySetResult();
            }
        }
        var rows = JsonNode.Parse(await File.ReadAllTextAsync(Store(temp.Path)))!["timers"]!.AsArray();
        Assert.Equal("replacement", Assert.Single(rows)!["message"]!.GetValue<string>());
    }

    [Fact]
    public async Task An_old_message_timer_can_be_updated_without_rewriting_unknown_records()
    {
        using var temp = new TempDirectory();
        var path = Store(temp.Path);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var old = new JsonObject
        {
            ["id"] = "legacy",
            ["sessionId"] = "owner",
            ["message"] = "original",
            ["createdAt"] = 1,
            ["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 60_000,
            ["extension"] = "preserve this",
        };
        var unknown = new JsonObject { ["id"] = "future", ["action"] = "future action" };
        var original = new JsonObject { ["timers"] = new JsonArray(unknown, old) };
        await File.WriteAllTextAsync(path, original.ToJsonString());
        await using var timers = new MainTimers(temp.Path, _ => Task.CompletedTask);
        await timers.LoadAsync();
        var existing = timers.Get("legacy", "owner");
        var update = MainTimers.UpdateRow(existing, new JsonObject { ["message"] = "updated" }, new());
        await timers.UpdateAsync("legacy", update, default);

        var rows = JsonNode.Parse(await File.ReadAllTextAsync(path))!["timers"]!.AsArray();
        Assert.True(JsonNode.DeepEquals(unknown, rows[0]));
        Assert.Equal("preserve this", rows[1]!["extension"]!.GetValue<string>());
        Assert.Equal("updated", rows[1]!["message"]!.GetValue<string>());
    }
}
