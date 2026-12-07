using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class ClaudeRuntimeTests
{
    [Fact]
    public async Task Startup_recovery_does_not_replay_unknown_input_and_old_process_credentials_do_not_return()
    {
        await using var f = await ClaudeRuntimeFixture.CreateAsync(
            new JsonObject { ["hold"] = true }
        );
        var running = f.RunAsync("unknown before shutdown");
        await f.ReadyAsync();
        await f.Owner.Registry.Ingress.EnqueueAsync(
            f.Owner.Id,
            QueueItem.UserText("still in Main queue")
        );
        var token = f.Lines("inputs.jsonl")[0]["token"]!.GetValue<string>();
        await f.Main.Manager.ShutdownAsync();
        await running;
        Assert.True(f.Owner.Entry.Snapshot().Busy); // lifecycle interruption retains the existing busy checkpoint
        await using var reopened = new SessionManager(
            f.Main.Data,
            f.Main.Work,
            new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "", "", "", 100),
            new ModelConfiguration(f.Main.Data).Models
        );
        await reopened.LoadMainHostAsync();
        var owner = await reopened.RequiredAsync("external");
        Assert.False(owner.Metadata().Busy);
        Assert.Single(owner.Entry.Snapshot().Queue);
        Assert.Equal(
            "interrupted",
            owner.Entry.Snapshot().AuthorityEnvelope["externalRuntime"]![
                "status"
            ]!.GetValue<string>()
        );
        Assert.Null(reopened.RuntimeCredentials.Authenticate(token[7..]));
        Assert.Single(f.Lines("inputs.jsonl"));
    }
}
