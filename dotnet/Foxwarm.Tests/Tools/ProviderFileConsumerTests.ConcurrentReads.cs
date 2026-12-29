using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using static Foxwarm.Tests.ActivityIndexTests;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{
    [Fact]
    public async Task Batch_issues_eight_concurrent_Provider_reads_and_returns_each_result_in_order()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        Success(await f.Manager.SelectNodeAsync(f.Owner, f.Node));
        var calls = Enumerable.Range(0, 8).Select(i =>
            Call("provider-read-" + i, "read", new() { ["filePath"] = "batch-" + i + ".txt" })).ToArray();
        for (var i = 0; i < calls.Length; i++)
            await f.Seed("batch-" + i + ".txt", Encoding.UTF8.GetBytes("provider-batch-content-" + i + "\n"));
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(), f.Tools);
        var parts = await host.ExecuteToolBatchAsync(ToolCallControls.Plan(calls), default)
            .WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(calls.Length, parts.Count);
        for (var index = 0; index < calls.Length; index++)
        {
            var response = parts[index]!["functionResponse"]!;
            Assert.Equal("provider-read-" + index, SessionWait.Text(response["tool_use_id"]));
            var result = response["response"]!.AsObject();
            Success(result);
            var output = SessionWait.Text(result["output"])!;
            Assert.StartsWith("provider-batch-content-" + index + "\n", output);
        }
        Assert.Equal(8, (await f.Requests()).Count(request => Operation(request) == "fs:read"));
    }
}
