using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;
using Foxwarm.Tests.Hosted;
using Foxwarm.Tools;
using BriefFixture = Foxwarm.Tests.Hosted.HostedCapabilityProfileTests.Fixture;

namespace Foxwarm.Tests;

public sealed class SessionBriefTests
{
    [Fact]
    public async Task Binding_is_relative_and_only_for_the_current_Session_or_a_descendant()
    {
        Assert.IsType<CtlUser>(CtlParser.ParseUser("/session", "brief"));
        Assert.IsType<CtlUser>(CtlParser.ParseUser("/session", "brief --clear"));
        Assert.IsType<CtlError>(CtlParser.ParseUser("/session", "brief file.md"));
        await using var f = await BriefFixture.Create(RuntimeCapabilities.File);
        Directory.CreateDirectory(Path.Combine(f.Manager.AgentDirectory("main"), "dir.md"));
        foreach (var bad in new[] { "../a.md", "~/a.md", "/a.md", "memory/a.md", "docs/../memory/a.md", "dir.md", "file.txt" })
            Assert.NotNull((await f.Ctl("session brief " + bad)).FailureMessage());
        var bound = await f.Ctl("session brief $fw_agentdir/docs/../status.md");
        Assert.Null(bound.FailureMessage());
        Assert.Equal("status.md", f.Manager.Catalog.Get(f.Owner.Id)!["briefPath"]!.GetValue<string>());
        Assert.Contains("status.md", (await f.Ctl("session status")).ToJsonString());
        Assert.Contains("missing", (await f.Ctl("session brief")).ToJsonString());
        var child = await f.Manager.CreateNamedAsync("main", "child", null, null, parentSessionId: f.Owner.Id);
        Assert.Null(child.Metadata().Brief);
        Assert.Null((await f.Ctl("session brief docs/child.md --session-id child")).FailureMessage());
        Assert.Equal("docs/child.md", f.Manager.Catalog.Get(child.Id)!["briefPath"]!.GetValue<string>());
        await f.Manager.CreateNamedAsync("main", "other", null, null);
        Assert.NotNull((await f.Ctl("session brief docs/child.md --session-id other")).FailureMessage());
        Assert.Null((await f.Ctl("session brief --clear")).FailureMessage());
        Assert.Null(f.Manager.Catalog.Get(f.Owner.Id)!["briefPath"]);
        Assert.Null(f.Owner.Metadata().Brief);
    }

    [Fact]
    public async Task The_binding_survives_restart_and_moves_but_a_fork_starts_without_it()
    {
        await using var f = await BriefFixture.Create(RuntimeCapabilities.File);
        await f.Ctl("session brief status.md");
        await f.Call("write", new() { ["filePath"] = "$fw_agentdir/status.md", ["content"] = "first" });
        var generation = f.Owner.Metadata().Brief!["generation"]!.GetValue<string>();
        var fork = await f.Manager.ForkAsync(f.Owner, "branch");
        Assert.Null(fork.Entry.Snapshot().AuthorityEnvelope["briefPath"]);
        var options = new Foxwarm.Models.ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "local/wire", "", "", 713);
        await using (var cold = new SessionManager(f.Data, f.Work, options, f.Manager.Models))
        {
            await cold.LoadAsync();
            var row = new SessionListQueries(new SessionRuntime(cold)).Projection(f.Owner.Id)!;
            Assert.Equal(generation, row["brief"]!["generation"]!.GetValue<string>());
            var restored = await cold.RequiredAsync(f.Owner.Id);
            Assert.Equal("status.md", restored.Entry.Snapshot().AuthorityEnvelope["briefPath"]!.GetValue<string>());
        }
        var move = await f.Manager.MoveIdentityAsync(f.Owner, new() { ["newAgentName"] = "destination", ["createAgent"] = true });
        Assert.Contains("status.md", move["brief"]!.GetValue<string>());
        Assert.Equal("missing", f.Owner.Metadata().Brief!["state"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_denied_read_cannot_publish_a_file()
    {
        await using var f = await BriefFixture.Create(RuntimeCapabilities.File);
        var rules = JsonNode.Parse("""[{"id":"no-reads","tool":{"source":"node","name":"read"},"action":"deny"}]""")!.AsArray();
        await f.Manager.CreateAgentAsync("limited", createMainSession: false, rules: rules);
        var owner = await f.Manager.CreateNamedAsync("limited", "work", null, null);
        var result = await f.Call("ctl", new() { ["command"] = "session brief docs/private.md" }, f.Executor(owner));
        Assert.NotNull(result.FailureMessage());
        Assert.Null(f.Manager.Catalog.Get(owner.Id)!["briefPath"]);
    }

    [Fact]
    public async Task Writes_by_another_session_and_script_edits_update_every_matching_binding()
    {
        await using var f = await BriefFixture.Create(RuntimeCapabilities.File);
        var writer = await f.Manager.CreateNamedAsync("main", "writer", null, null);
        var tools = f.Executor(writer);
        await f.Ctl("session brief shared.md");
        var path = Path.Combine(f.Manager.AgentDirectory("main"), "shared.md");
        await f.Call("write", new() { ["filePath"] = path, ["content"] = "first" }, tools);
        string? Generation() => f.Owner.Metadata().Brief?["generation"]?.GetValue<string>();
        var first = Generation();
        Assert.NotNull(first);
        await f.Call("write", new() { ["filePath"] = "other.md", ["content"] = "other" }, tools);
        Assert.Equal(first, Generation());
        var script = await f.Call("run_script", new()
        {
            ["summary"] = "Update brief",
            ["code"] = "return call_tool('node:@agent/edit', {'filePath':'shared.md', 'oldText':'first', 'newText':'second'})",
        }, tools);
        Assert.Null(script.FailureMessage());
        Assert.NotEqual(first, Generation());
        Assert.Equal("second", await File.ReadAllTextAsync(path));
        if (!OperatingSystem.IsWindows())
        {
            File.Delete(path);
            File.CreateSymbolicLink(path, Path.Combine(f.Manager.AgentDirectory("main"), "other.md"));
            Assert.Null((await f.Manager.ReadBriefAsync(f.Owner.Id, default))["text"]);
        }
    }

    [Fact]
    public Task Brief_route_in_file_mode() => Route(false);

    [Fact, Trait("Backend", "postgres")]
    public Task Brief_route_in_a_tenant() => Route(true);

    private static async Task Route(bool hosted)
    {
        var app = ConfigurationYaml.Parse("""
            access:
              identities:
                guest: {token: synthetic-guest, surfaces: {webui: {sessions: [profile]}}}
                member: {token: synthetic-member, surfaces: {webui: {role: member, agents: [main]}}}
                other: {token: synthetic-other, surfaces: {webui: {sessions: [outside]}}}
            """, "app config");
        await using var store = hosted ? await Foxwarm.Tests.Hosted.HostedAgentStoreTests.StoreFixture.Create(true, extraApp: app) : null;
        await using var folders = hosted ? null : await BriefFixture.Create(RuntimeCapabilities.File, extraApp: app);
        var f = store?.Inner ?? folders!;
        var m = f.Manager;
        await m.CreateNamedAsync("main", "outside", null, null);
        await using var terminals = new Foxwarm.Terminal.TerminalRegistry(f.Data, default);
        var server = new HttpServer([], 0, "synthetic-admin", null, m, terminals, webUiEnabled: true);
        var runtime = new SessionRuntime(m);
        new WebUIChannel(m, runtime, new MessageRouter(runtime), terminals, server.Downloads).Register(server.App);
        await server.App.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        const string route = "/api/sessions/profile/brief?path=other.md";
        async Task<JsonObject> Read(string role)
        {
            http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-" + role);
            return (await http.GetFromJsonAsync<JsonObject>(route))!;
        }
        try
        {
            http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
            const string history = "/api/sessions/profile/history";
            var unbound = await http.GetFromJsonAsync<JsonObject>(history);
            Assert.False(unbound!["session"]!.AsObject().ContainsKey("brief"));
            Assert.Null((await f.Ctl("session brief public.md")).FailureMessage());
            Assert.Equal("missing", (await Read("admin"))["state"]!.GetValue<string>());
            await m.FolderFiles.WriteAsync("main", "other.md", "private"u8.ToArray(), null, default);
            var write = await f.Call("ctl", new()
            {
                ["command"] = "tool call node:@agent/write --args @a",
                ["values"] = new JsonObject { ["a"] = new JsonObject { ["filePath"] = "public.md", ["content"] = "public" } },
            });
            Assert.Null(write.FailureMessage());
            Assert.Equal("ok", f.Owner.Metadata().Brief?["state"]?.GetValue<string>());
            foreach (var role in new[] { "admin", "member", "guest" })
            {
                var result = await Read(role);
                var page = await http.GetFromJsonAsync<JsonObject>(history);
                Assert.True(JsonNode.DeepEquals(f.Owner.BuildDto()["brief"], page!["session"]!["brief"]));
                Assert.Equal("public", result["text"]!.GetValue<string>());
                Assert.Equal(role == "admin", result.ContainsKey("path"));
                Assert.Equal(role == "admin", result.ContainsKey("codeTarget"));
                Assert.Equal(role == "admin" && !hosted, result.ContainsKey("masterCwd"));
                if (role == "admin")
                    Assert.Equal(hosted ? "@agent" : "master", result["codeTarget"]!["nodeId"]!.GetValue<string>());
            }
            http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-other");
            using var refused = await http.GetAsync(route);
            Assert.Equal(HttpStatusCode.Forbidden, refused.StatusCode);
            foreach (var (bytes, state) in new (byte[], string)[]
                     { (new byte[SessionManager.BriefLimit + 1], "too-large"), ([0xff], "not-text"), ([0], "not-text") })
            {
                await m.FolderFiles.WriteAsync("main", "public.md", bytes, null, default);
                var result = await Read("guest");
                Assert.Equal(state, result["state"]!.GetValue<string>());
                Assert.Null(result["text"]);
            }
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
        }
    }
}
