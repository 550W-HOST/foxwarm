using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Tests.Hosted;

public sealed partial class TenantRuntimeConstructionTests
{
    [Theory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(true, true)]
    public async Task RestoredProviderExecKeepsItsOriginalDestination(bool scoped, bool historical)
    {
        if (!OperatingSystem.IsLinux()) return;
        using var source = new TempDirectory();
        using var replacement = new TempDirectory();
        await using var harness = await CreateAsync();
        const string slug = "control", provider = "pool", node = "pool/job";
        var lease = await harness.AddTenantAsync(slug);
        await harness.Database.ExecuteOwnerAsync("UPDATE tenants SET profile='operator',pinned_role='master-host' WHERE name='control'");
        DeploymentConfiguration Configure(string root, bool extended) => ProviderTenancyTests.Deployment(root,
            (provider, extended ? "extended" : "legacy", extended));
        async Task<MainHostRuntime> Start(DeploymentConfiguration deployment)
        {
            var runtime = (MainHostRuntime)await harness.BuildAsync(slug, lease, deployment, TenantProfile.Operator);
            await runtime.StartAsync();
            return runtime;
        }
        static JsonObject[] Requests(string root) => File.ReadAllLines(Path.Combine(root, "calls.jsonl"))
            .Select(line => JsonNode.Parse(line)!.AsObject()).ToArray();
        var original = Configure(source.Path, scoped);
        string session, exec;
        await using (var first = await Start(original))
        {
            var sessions = first.Host.Sessions;
            await sessions.CreateAgentAsync("ops", false);
            var owner = await sessions.CreateNamedAsync("ops", "command", null, null);
            session = owner.Id;
            await sessions.NodeProviders.LifecycleAsync("create", provider, node, new(), session, "ops", default);
            await owner.Executor.ExecuteAsync(session, new() { ["command"] = "held", ["timeout"] = 1 }, default,
                backend: await sessions.NodeProviders.AdmitExecAsync(node, default));
            exec = Assert.Single(sessions.RunningExecs(owner)).Id;
        }
        var document = new PgStateDocuments(new TenantDb(harness.App, lease.Id, lease.Epoch)).Open(StateDocumentName.RunningExec);
        var data = JsonNode.Parse((await document.ReadTextAsync())!)!;
        var backend = data["execs"]![0]!["backend"]!.AsObject();
        Assert.True(backend.ContainsKey("resourceNamespace"));
        Assert.Equal(scoped ? File.ReadAllText(Path.Combine(source.Path,"resource-namespace")) : null,
            (string?)backend["resourceNamespace"]);
        if (historical)
        {
            backend.Remove("resourceNamespace");
            document.ReplaceText(data.ToJsonString(), default);
        }

        // Keep the same qualified Node and stop capability at each replacement. No
        // original reference or output path may be sent there during recovery or stop.
        foreach (bool extended in scoped ? new[] { true, false } : [true])
        {
            var config = Configure(replacement.Path, extended);
            var folder = Directory.CreateDirectory(Path.Combine(replacement.Path, extended ? lease.Id.ToString() : "legacy"));
            File.WriteAllText(Path.Combine(folder.FullName, "job.node"), "");
            await using var changed = await Start(config);
            var sessions = changed.Host.Sessions;
            var owner = await sessions.RequiredAsync(session);
            Assert.Equal(exec, Assert.Single(sessions.RunningExecs(owner)).Id);
            Assert.Equal(SessionManager.ExecStopResult.Unsupported, (await sessions.StopExecAsync(owner, exec, default)).Result);
            Assert.DoesNotContain(Requests(replacement.Path), row => (string?)row["operation"] is "exec-poll" or "exec-stop" or "filesystem");
        }

        if (historical) return;
        int prior = Requests(source.Path).Length;
        await using var resumed = await Start(original);
        var restored = resumed.Host.Sessions;
        var sameOwner = await restored.RequiredAsync(session);
        Assert.Equal(SessionManager.ExecStopResult.Stopped, (await restored.StopExecAsync(sameOwner, exec, default)).Result);
        await sameOwner.Executor.ReconcileNowAsync();
        var observed = Requests(source.Path).Skip(prior).ToArray();
        Assert.Contains(observed, row => (string?)row["operation"] == "exec-poll" && (string?)row["request"]?["ref"] == "opaque-job");
        Assert.Contains(observed, row => (string?)row["operation"] == "exec-stop" && (string?)row["request"]?["ref"] == "opaque-job");
        Assert.Contains(observed, row => (string?)row["operation"] == "filesystem" && (string?)row["request"]?["path"] == "/log");
        Assert.Empty(restored.RunningExecs(sameOwner));
    }
}
