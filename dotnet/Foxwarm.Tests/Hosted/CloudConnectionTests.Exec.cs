using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Runtime = Foxwarm.Tests.Hosted.HostedCapabilityProfileTests.Fixture;

namespace Foxwarm.Tests.Hosted;

public sealed partial class CloudConnectionTests
{
    private const string Node = "fixture/target";
    private static JsonObject Publish(Reply saved) => new()
    {
        ["summary"] = "Publish the site",
        ["command"] = "printf 'published:%s:%s' \"$CLOUDFLARE_ACCOUNT_ID\" \"$CLOUDFLARE_API_TOKEN\"",
        ["connection"] = new JsonObject { ["project"] = "field-notes", ["id"] = saved.Id.ToString() },
    };

    private static async Task<Runtime> Start(Fixture f, string target, Uri? endpoint = null, bool env = true, bool otherTenant = false)
    {
        if (env) await File.WriteAllTextAsync(Path.Combine(target, "exec-env"), "");
        var driver = new ExecutableNodeProvider("fixture", ExecutableNodeProviderTests.Configuration(target))
        {
            TenantId = f.Tenant.TenantId + (otherTenant ? 1 : 0),
        };
        await driver.DescribeAsync(default);
        var providers = new TenantProviders();
        providers.Drivers.Add("fixture", driver);
        var runtime = await Runtime.Create(RuntimeCapabilities.Hosted with
        {
            Providers = providers, Connections = f.Connections, Egress = RuntimeCapabilities.File.Egress,
        }, options: endpoint is null ? null : new ResponsesClientOptions(endpoint, "wire", "local/wire", "", "", 713));
        var selected = await runtime.Ctl("node select " + Node);
        Assert.True(selected.FailureMessage() is null, selected.ToJsonString());
        return runtime;
    }

    private static JsonObject[] Records(Runtime runtime) => runtime.Owner.Entry.WithState(state =>
        SessionApprovals.Records(state.Meta).Select(record => (JsonObject)record.DeepClone()).ToArray());

    private static async Task<JsonObject[]> Pending(Runtime runtime, Task running, int count = 1)
    {
        for (var i = 0; i < 400 && !running.IsCompleted; ++i)
        {
            var pending = Records(runtime).Where(r => SessionApprovals.Status(r) == "pending").ToArray();
            if (pending.Length >= count) return pending;
            await Task.Delay(25);
        }
        throw new TimeoutException(running is Task<JsonObject> { IsCompletedSuccessfully: true } result
            ? result.Result.ToJsonString() : string.Join('\n', runtime.Owner.Entry.Snapshot().History.Select(r => r.ToJson())));
    }

    private static Task Decide(Runtime runtime, JsonObject record, bool approve = true) =>
        runtime.Manager.DecideToolApprovalAsync(runtime.Owner, (string)record["id"]!, approve, null, new() { ["kind"] = "administrator" });

    [Fact]
    public async Task GitHubOnlyDiscoverySkipsStoredCloudflareGrants()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var target = new TempDirectory();
        await using var f = await Fixture.OpenAsync(github: true);
        await f.Confirm(await f.Candidate());
        await f.TakeOverAsync("github-only", cloudflare: false);
        await using var runtime = await Start(f, target.Path);
        var listed = await runtime.Ctl("connection list");
        Assert.Equal("github", (string?)listed["provider"]);
        Assert.Empty(listed["connections"]!.AsArray());
        Assert.NotNull((await runtime.Ctl("connection list --provider cloudflare")).FailureMessage());
    }

    [Fact]
    public async Task GitHubRulesRequireTheExactRepositoryAndAccessAndMaskAfterDisconnect()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var target = new TempDirectory();
        await using var f = await Fixture.OpenAsync(github: true);
        var choice = await GitHubChoice(f);
        f.GitHub!.ExtraRepositories = 1;
        choice["repositoryIds"]!.AsArray().Add("10001");
        var saved = await f.Call("confirm", choice, provider: "github");
        JsonObject Request(string access, string repository = "9201", string command = "echo $GIT_AUTHOR_NAME:$GH_TOKEN") => new()
        {
            ["summary"] = "Use the selected repository", ["command"] = command,
            ["connection"] = new JsonObject { ["id"] = saved.Id.ToString(), ["repositoryId"] = repository, ["access"] = access },
        };
        await using (var runtime = await Start(f, target.Path))
        {
            var listed = await runtime.Ctl("connection list --provider github");
            Assert.Contains("octo-org/notes", listed.ToJsonString());
            Assert.DoesNotContain("octo-org", (await runtime.Ctl("connection list")).ToJsonString());
            var mixed = Request("read");
            mixed["connection"]!["project"] = "other";
            Assert.NotNull((await runtime.Call("exec", mixed)).FailureMessage());
            foreach (var access in new[] { "read", "push_pr" })
            {
                var run = runtime.Call("exec", Request(access));
                var pending = Assert.Single(await Pending(runtime, run));
                Assert.Contains("octo-org/notes", pending.ToJsonString());
                var rule = new JsonObject { ["kind"] = "repository", ["scope"] = "agent", ["duration"] = "always" };
                var decision = await runtime.Manager.DecideToolApprovalAsync(runtime.Owner, (string)pending["id"]!, true,
                    null, new() { ["kind"] = "administrator" }, ruleChoice: rule);
                Assert.True((bool)decision["ruleSaved"]!);
                var result = (await run).ToJsonString();
                Assert.Contains("test-app[bot]", result);
                GitHubMock.Safe(result);
                var other = await runtime.Call("exec", Request(access, command: "echo $FOXWARM_GITHUB_REPOSITORY")).WaitAsync(TimeSpan.FromSeconds(10));
                Assert.Contains("octo-org/notes", other.ToJsonString());
            }
            foreach (var request in new[] { Request("read", "10001"), Request("push"), Request("pr") })
            {
                var run = runtime.Call("exec", request);
                await Decide(runtime, Assert.Single(await Pending(runtime, run)), false);
                await run;
            }
            Assert.Equal(8, f.GitHub.TokenRequests.Count);
            GitHubMock.Safe(new JsonArray(Records(runtime)).ToJsonString());
            await f.Call("disconnect", saved.Reference, provider: "github");
        }
        await f.TakeOverAsync("replacement");
        await using var next = await Start(f, target.Path);
        Assert.True(next.Manager.Secrets!.Redactor.IsKnownValue(GitHubMock.Access + "2"));
        Assert.False(next.Manager.Secrets.Redactor.IsKnownValue(GitHubMock.Access + "1"));
    }

    [Fact]
    public async Task Project_rule_allows_different_commands_only_for_the_same_live_authorization()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var target = new TempDirectory();
        await using var f = await Fixture.OpenAsync();
        f.Peer.Expires = 3600;
        var saved = await f.Confirm(await f.Candidate());
        await using var runtime = await Start(f, target.Path);
        var run = runtime.Call("exec", Publish(saved));
        var pending = Assert.Single(await Pending(runtime, run));
        var rule = new JsonObject { ["kind"] = "project", ["scope"] = "agent", ["duration"] = "always" };
        var decision = await runtime.Manager.DecideToolApprovalAsync(runtime.Owner, (string)pending["id"]!, true,
            null, new() { ["kind"] = "administrator" }, ruleChoice: rule);
        Assert.True((bool)decision["ruleSaved"]!);
        Assert.Contains("published:" + Target, (await run).ToJsonString());
        var next = Publish(saved);
        next["command"] = "echo next:$CLOUDFLARE_ACCOUNT_ID";
        Assert.Contains("next:" + Target, (await runtime.Call("exec", next).WaitAsync(TimeSpan.FromSeconds(10))).ToJsonString());
        var different = Publish(saved);
        different["connection"]!["project"] = "other";
        var asks = runtime.Call("exec", different);
        await Decide(runtime, Assert.Single(await Pending(runtime, asks)), false);
        await asks;
        var pause = saved.Reference;
        pause["paused"] = true;
        var paused = await f.Call("update", pause);
        var resume = paused.Reference;
        resume["paused"] = false;
        var resumed = await f.Call("update", resume);
        var asksAgain = runtime.Call("exec", Publish(resumed));
        await Decide(runtime, Assert.Single(await Pending(runtime, asksAgain)), false);
        await asksAgain;
        await f.Call("disconnect", resumed.Reference);
        var list = await runtime.Manager.ApprovalRuleListAsync(default);
        Assert.Equal("inactive", (string?)list["rules"]![0]!["status"]);
        Assert.Equal("connectionChanged", (string?)list["rules"]![0]!["inactiveReason"]);
        Assert.Equal("connection_unavailable", (string?)(await runtime.Call("exec", Publish(resumed)))["code"]);
    }

    [Fact]
    public async Task DiscoveryOnlyListsAuthorizedAccountsAndExplainsEmptyResults()
    {
        await using var f = await Fixture.OpenAsync();
        Assert.Equal("none", (string?)f.Connections.Available(Agent)["reason"]);
        var saved = await f.Confirm(await f.Candidate());
        Assert.Equal("not_allowed", (string?)f.Connections.Available("other")["reason"]);
        var list = f.Connections.Available(Agent);
        Cloudflare.Safe(list.ToJsonString());
        Assert.Equal(Target, (string?)Assert.Single(list["connections"]!.AsArray())!["accountId"]);
        var change = saved.Reference;
        change["paused"] = true;
        await f.Call("update", change);
        Assert.Equal("paused", (string?)f.Connections.Available(Agent)["reason"]);
        Assert.Equal("not_allowed", (string?)f.Connections.Available("other")["reason"]);
        f.Peer.IssueRefresh = false;
        await f.Confirm(await f.Candidate());
        Assert.Equal("reconnect", (string?)f.Connections.Available(Agent)["reason"]);
        Assert.Equal("insufficient_lifetime", (string?)f.Connections.Available(Agent)["reconnectReason"]);
    }

    [Fact]
    public async Task UnconfiguredRuntimesOmitTheCommandAndParameter()
    {
        await using var runtime = await Runtime.Create(RuntimeCapabilities.Hosted);
        Assert.False(runtime.Manager.ToolRegistry.HasBuiltin("list_connections"));
        Assert.DoesNotContain("connection list", (await runtime.Ctl("--help")).ToJsonString());
        var exec = runtime.Manager.ToolRegistry.Entries.Single(e => (string?)e.Definition["name"] == "exec");
        Assert.Null(exec.Definition["parameters"]!["properties"]!["connection"]);
    }

    [Fact]
    public async Task ADispatchedMaskSurvivesDisconnectionAndTakeoverUntilExpiry()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var target = new TempDirectory();
        await using var f = await Fixture.OpenAsync();
        f.Peer.Expires = 3600;
        var saved = await f.Confirm(await f.Candidate());
        await using (var runtime = await Start(f, target.Path))
        {
            var run = runtime.Call("exec", Publish(saved));
            await Decide(runtime, Assert.Single(await Pending(runtime, run)));
            var response = await run;
            Assert.Contains("published:" + Target, response.ToJsonString());
            Cloudflare.Safe(response.ToJsonString());
            await f.Call("disconnect", saved.Reference);
            Assert.Empty((await f.Call("list")).Data["connections"]!.AsArray());
            Assert.Equal("none", (string?)f.Connections.Available(Agent)["reason"]);
        }
        await f.TakeOverAsync("two");
        await using (var next = await Start(f, target.Path))
        {
            Assert.True(next.Manager.Secrets!.Redactor.IsKnownValue(Cloudflare.Access + "0"));
            Assert.False(next.Manager.Secrets.Redactor.IsKnownValue(Cloudflare.Refresh + "0"));
            var bytes = f.Tenant.Read(tx => (byte[])tx.Scalar("SELECT data FROM tenant_connections")!);
            Cloudflare.Safe(Encoding.UTF8.GetString(bytes));
            f.Tenant.Write(tx => tx.Execute("UPDATE tenant_connections SET pending_until=now()-interval '1 minute'"));
        }
        await f.TakeOverAsync("three");
        await using var last = await Start(f, target.Path);
        Assert.False(last.Manager.Secrets!.Redactor.IsKnownValue(Cloudflare.Access + "0"));
        Assert.Equal(0L, f.Tenant.Read(tx => tx.Scalar("SELECT count(*) FROM tenant_connections")));
    }

    [Theory]
    [InlineData("short")]
    [InlineData("network")]
    [InlineData("stop")]
    public async Task ApprovedPublishCancelledBeforeProviderDispatch(string failure)
    {
        if (!OperatingSystem.IsLinux()) return;
        using var target = new TempDirectory();
        await using var f = await Fixture.OpenAsync();
        var saved = await f.Confirm(await f.Candidate());
        f.Peer.Expires = failure == "short" ? 300 : 3600;
        f.Peer.DropResponse = failure == "network";
        if (failure == "stop") f.Peer.Block = new(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var runtime = await Start(f, target.Path);
        using var stop = new CancellationTokenSource();
        var run = runtime.Tools.ExecuteAttributedAsync(new()
        {
            ["id"] = "publish", ["name"] = "exec", ["args"] = Publish(saved),
        }, stop.Token);
        await Decide(runtime, Assert.Single(await Pending(runtime, run)));
        if (failure == "stop")
        {
            await f.Peer.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            stop.Cancel();
        }
        var result = await run.WaitAsync(TimeSpan.FromSeconds(10));
        if (f.Peer.Block is { } blocked)
        {
            blocked.SetResult();
            // Stop cancels the caller's wait, not an in-flight shared renewal.
            await f.Connections.AccessAsync(saved.Id, saved.Version, Agent, default);
        }
        Assert.False(Directory.Exists(Path.Combine(target.Path, "exec")));
        var record = Assert.Single(Records(runtime));
        Assert.Equal("cancelled", (string?)record["status"]);
        Assert.Equal("administrator", (string?)record["approvedBy"]!["kind"]);
        Assert.Equal("cancelled", (string?)result.Approval!["status"]);
        Assert.Equal(failure == "stop" ? "tool_call_cancelled" : "connection_unavailable", (string?)result.Response!["code"]);
        Assert.Contains("not started", (string?)result.Response["error"]);
    }

    [Theory]
    [InlineData("deny-rule")]
    [InlineData("cannot-wait")]
    [InlineData("no-env")]
    [InlineData("other-tenant")]
    public async Task UnavailableCallsDoNotRefreshOrRun(string scenario)
    {
        if (!OperatingSystem.IsLinux()) return;
        using var target = new TempDirectory();
        await using var f = await Fixture.OpenAsync();
        var saved = await f.Confirm(await f.Candidate());
        await using var runtime = await Start(f, target.Path, env: scenario != "no-env", otherTenant: scenario == "other-tenant");
        if (scenario == "deny-rule")
            await runtime.Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes("""
                version: 1
                rules:
                  - id: block-shell
                    action: deny
                    tool: {source: node, name: exec}
                """), default);
        if (scenario == "cannot-wait")
        {
            var call = new ResolvedTool("exec", "node", "exec", Publish(saved), ExecutionNode: Node);
            await Assert.ThrowsAsync<ToolApprovalRequiredException>(() => runtime.Manager.ToolRegistry.ExecuteAsync(call, runtime.Tools, default));
        }
        else
        {
            var result = await runtime.Call("exec", Publish(saved)).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.NotNull(result.FailureMessage());
        }
        Assert.Empty(Records(runtime));
        Assert.Equal(0, f.Peer.Renewals);
        Assert.False(Directory.Exists(Path.Combine(target.Path, "exec")));
    }

    [Theory]
    [InlineData("approve")]
    [InlineData("deny")]
    [InlineData("changed")]
    [InlineData("removed")]
    [InlineData("node-changed")]
    [InlineData("short")]
    [InlineData("script")]
    [InlineData("parallel")]
    [InlineData("background")]
    public async Task PublishThroughTheSessionGate(string scenario)
    {
        if (!OperatingSystem.IsLinux()) return;
        using var target = new TempDirectory();
        await using var f = await Fixture.OpenAsync();
        var saved = await f.Confirm(await f.Candidate());
        f.Peer.Expires = scenario == "short" ? 300 : 3600;
        var args = Publish(saved);
        if (scenario == "background")
        {
            args["command"] = "sleep 2; " + (string)args["command"]!;
            args["timeout"] = 1;
        }
        var turns = 0;
        List<string> requests = [];
        await using var model = new ScriptedResponsesSequenceServer(12, async (_, stream, request) =>
        {
            JsonObject Call(int i) => new()
            {
                ["type"] = "function_call", ["call_id"] = "publish-" + i,
                ["name"] = scenario == "script" ? "run_script" : "exec",
                ["arguments"] = scenario == "script" ? new JsonObject
                {
                    ["summary"] = "Run the publisher", ["code"] = "return call_tool('exec', args)", ["args"] = args.DeepClone(),
                }.ToJsonString() : args.ToJsonString(),
            };
            var output = new JsonArray();
            if (JsonNode.Parse(request.Body)!.AsObject().ContainsKey("tools"))
            {
                requests.Add(request.Body);
                if (turns++ == 0)
                {
                    output.Add(Call(1));
                    if (scenario == "parallel") output.Add(Call(2));
                }
            }
            if (output.Count == 0) output.Add(new JsonObject
            {
                ["type"] = "message", ["role"] = "assistant",
                ["content"] = new JsonArray(new JsonObject { ["type"] = "output_text", ["text"] = "Done" }),
            });
            var response = new JsonObject { ["type"] = "response.completed", ["response"] = new JsonObject { ["output"] = output } };
            await LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes("data: " + response.ToJsonString() + "\n\n"));
        });
        await using var runtime = await Start(f, target.Path, model.BaseUri);
        var listed = await runtime.Ctl("connection list");
        Assert.Contains(saved.Id.ToString(), listed.ToJsonString());
        Cloudflare.Safe(listed.ToJsonString());
        var owner = runtime.Owner;
        if (scenario == "approve")
            await runtime.Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes("""
                version: 1
                rules:
                  - id: allow-shell
                    action: allow
                    tool: {source: node, name: exec}
                """), default);
        await owner.Entry.SaveLane.AdmitAsync(new QueueItem(QueueItemType.User,
            SessionBoundary.ChannelInput([new JsonObject { ["text"] = "publish" }], "webui"),
            OpenFields: new JsonObject { ["userInput"] = true }), SaveKind.BestEffort);
        var turn = owner.Registry.Runner.ProcessQueueAsync(owner.Id);
        var pending = await Pending(runtime, turn, scenario == "parallel" ? 2 : 1);
        Assert.Equal(0, f.Peer.Renewals);
        Assert.False(Directory.Exists(Path.Combine(target.Path, "exec")));
        var first = pending[0];
        Assert.Equal(Node, (string?)first["tool"]!["executionNode"]);
        Assert.Equal("field-notes", (string?)first["facts"]!["connection"]!["project"]);
        Assert.Equal(Target, (string?)first["facts"]!["connection"]!["accountId"]);
        Assert.Equal(Agent, (string?)first["facts"]!["connection"]!["agent"]);
        Assert.Empty(first["approvers"]!.AsArray());
        await Assert.ThrowsAsync<ToolApprovalNotAllowedException>(() => runtime.Manager.DecideToolApprovalAsync(owner,
            (string)first["id"]!, true, null, new() { ["kind"] = "administrator", ["channel"] = new JsonObject() }));
        await Assert.ThrowsAsync<ToolApprovalNotAllowedException>(() => runtime.Manager.DecideToolApprovalAsync(owner,
            (string)first["id"]!, true, null, new() { ["kind"] = "identity", ["id"] = "ops" }));
        if (scenario == "changed")
        {
            var patch = saved.Reference;
            patch["agents"] = new JsonArray(Agent);
            await f.Call("update", patch);
        }
        if (scenario == "removed")
            f.Tenant.Write(tx => tx.Execute("DELETE FROM agent_files WHERE agent=$1", Agent));
        if (scenario == "node-changed") File.Delete(Path.Combine(target.Path, "exec-env"));
        foreach (var record in pending) await Decide(runtime, record, scenario != "deny" && record == first);
        await turn.WaitAsync(TimeSpan.FromSeconds(25));
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        var history = string.Join('\n', owner.Entry.Snapshot().History.Select(row => row.ToJson().ToJsonString()));
        var archive = string.Join('\n', owner.Archive.ReadMessages().Select(row => row.MessageJson));
        Assert.Contains("field-notes", archive);
        var declared = JsonNode.Parse(requests[0])!["tools"]!.AsArray();
        Assert.DoesNotContain(declared, tool => (string?)tool?["name"] == "list_connections");
        Assert.NotNull(declared.Single(tool => (string?)tool?["name"] == "exec")!["parameters"]!["properties"]!["connection"]);
        foreach (var value in requests.Concat([history, archive, await File.ReadAllTextAsync(Path.Combine(target.Path, "calls.jsonl"))]))
            Cloudflare.Safe(value);
        foreach (var record in Records(runtime)) Cloudflare.Safe(record.ToJsonString());
        if (scenario is "deny" or "changed" or "removed" or "short" or "node-changed")
        {
            Assert.False(Directory.Exists(Path.Combine(target.Path, "exec")), history);
            Assert.Equal(scenario == "short" ? 1 : 0, f.Peer.Renewals);
            if (scenario == "short")
            {
                Assert.Contains("connection_unavailable", history);
                Assert.Contains("insufficient_lifetime", history);
            }
            return;
        }
        Assert.Equal(1, f.Peer.Renewals);
        Assert.Single(Records(runtime), record => (string?)record["status"] == "approved");
        if (scenario == "background")
        {
            for (var i = 0; i < 50 && runtime.Manager.RunningExecs(owner).Any(); i++)
            {
                await Task.Delay(100);
                await owner.Executor.ReconcileNowAsync();
            }
            history = string.Join('\n', owner.Entry.Snapshot().Queue.SelectMany(item => item.Parts ?? []).Select(p => p.ToJsonString()));
            Cloudflare.Safe(history);
        }
        Assert.Contains("published:" + Target, history);
        var job = Assert.Single(Directory.GetDirectories(Path.Combine(target.Path, "exec")));
        Cloudflare.Safe(await File.ReadAllTextAsync(Path.Combine(job, "request.json")));
        var file = Path.GetFileName(job) + ".log";
        Assert.Contains(Cloudflare.Access + "1", await File.ReadAllTextAsync(Path.Combine(target.Path, "fs", "logs", file)));
        await f.Call("disconnect", saved.Reference);
        var read = await runtime.Call("read", new() { ["filePath"] = "opaque://logs/" + file });
        Assert.Contains("published:" + Target, read.ToJsonString());
        Cloudflare.Safe(read.ToJsonString());
    }
}
