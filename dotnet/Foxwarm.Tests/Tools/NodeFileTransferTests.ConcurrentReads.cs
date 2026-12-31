using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using static Foxwarm.Tests.ActivityIndexTests;

namespace Foxwarm.Tests;

public sealed partial class NodeFileTransferTests
{
    [Fact]
    public async Task Batch_issues_eight_concurrent_remote_reads_and_returns_each_result_in_order()
    {
        await using var f = new Fixture();
        await f.Start();
        var peer = await f.Connect("one");
        await f.Manager.SelectNodeAsync(f.Owner, "one");
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new ControlledChat(),
            f.Owner.Registry.HostFor(f.Owner.Id).RuntimeTools);
        var calls = Enumerable.Range(0, 8).Select(i =>
            Call("remote-read-" + i, "read", new() { ["filePath"] = "remote-" + i + ".txt" })).ToArray();
        var work = host.ExecuteToolBatchAsync(ToolCallControls.Plan(calls), default);

        // All eight calls must be in flight before any Node result is sent: a serialized Node
        // dispatch would wait forever for the next call here.
        var requests = new JsonObject[8];
        for (var index = 0; index < requests.Length; index++)
            requests[index] = await Fixture.Read(peer);
        // Reply out of request order; each call must settle from its own callId.
        foreach (var index in new[] { 5, 2, 7, 0, 6, 1, 4, 3 })
        {
            var request = requests[index];
            var path = SessionWait.Text(request["args"]!["filePath"])!;
            await Fixture.Send(
                peer,
                new JsonObject
                {
                    ["type"] = "tool_call_response",
                    ["callId"] = request["callId"]!.DeepClone(),
                    ["result"] = new JsonObject { ["output"] = "content of " + path },
                }
            );
        }

        var parts = await work.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(calls.Length, parts.Count);
        for (var index = 0; index < calls.Length; index++)
        {
            var response = parts[index]!["functionResponse"]!;
            Assert.Equal("remote-read-" + index, SessionWait.Text(response["tool_use_id"]));
            Assert.Null(response["response"]!["error"]);
            Assert.Equal(
                "content of remote-" + index + ".txt",
                SessionWait.Text(response["response"]!["output"])
            );
        }
    }
}
