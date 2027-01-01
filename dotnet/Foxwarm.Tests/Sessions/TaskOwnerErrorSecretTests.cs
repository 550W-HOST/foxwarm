using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class TaskOwnerErrorSecretTests
{
    [Fact]
    public async Task A_secret_in_an_owners_error_is_masked_before_the_error_is_cut()
    {
        const string secret = "synthetic-error-value-0123456789";
        await using var f = await InboundMcpFixture.CreateAsync();
        f.Configuration.Secrets.Store.Set("live-key", secret);
        var creator = await f.Manager.CreateNamedAsync("main", "creator", null, null);
        creator.Registry.TriggerOverride = _ => Task.CompletedTask;
        await f.Manager.Tasks.ExecuteForToolAsync(
            creator,
            new JsonObject { ["action"] = "create", ["title"] = "Summary", ["ownerSessionId"] = f.Target.Id }
        );
        await f.Manager.Tasks.NotifyOwnerInterruptedAsync(
            f.Target.Id,
            failed: true,
            new string('y', TaskService.OwnerErrorSummaryLength - 20) + secret
        );
        var notice = Assert.Single(
            creator.Entry.Snapshot().Queue.Select(item => new JsonArray(item.Parts!.Select(part => part.DeepClone()).ToArray()).ToJsonString()),
            text => text.Contains("Task owner failed")
        );
        Assert.Contains("y[[FW_SECRET:", notice);
        for (var start = 0; start + 6 <= secret.Length; start++)
            Assert.DoesNotContain(secret.Substring(start, 6), notice);
    }
}
