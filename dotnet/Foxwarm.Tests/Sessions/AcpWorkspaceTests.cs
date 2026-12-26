using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class AcpAgentTests
{
    [Fact]
    public async Task Editor_enrollment_starts_the_listener_independently_of_WebUI()
    {
        using var temp = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "state", "config.yaml"),
            "bot: {enableWebUI: false, enableTrigger: false}\naccess: " + Access().ToJsonString() + "\n");
        var settings = await HttpServerSettings.CaptureAsync(new Foxwarm.Models.ModelConfiguration(temp.Path), temp.Path);
        Assert.True(settings.HttpEnabled);
        Assert.False(settings.WebUiEnabled);
    }

    [Fact]
    public async Task Losing_a_project_while_waiting_for_a_tenant_slot_does_not_dispatch()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        f.Manager.Nodes.AdmitCall = slots.EnterAsync;
        var access = new AccessConfiguration(new JsonObject { ["access"] = Access() });
        using var socket = new ClientWebSocket();
        using var stop = new CancellationTokenSource();
        var connection = new AcpEditorConnection(f.Manager, access, "editor", access.Snapshot["editor"], socket, stop);
        using var first = new CancellationTokenSource();
        using var second = new CancellationTokenSource();
        var active = connection.RequestAsync(new("one", () => true), new(), first.Token);
        Assert.Equal(1, slots.InUse);
        var waiting = connection.RequestAsync(new("two", () => true), new(), second.Token);
        second.Cancel();
        Assert.Contains("not started", (string)(await waiting.WaitAsync(TimeSpan.FromSeconds(5)))["error"]!);
        Assert.Equal(1, slots.InUse);
        var timeout = await Assert.ThrowsAsync<Foxwarm.Limits.TenantLimitException>(() =>
            connection.RequestAsync(new("prepare", () => true), new() { ["kind"] = "prepare" }, second.Token));
        Assert.Equal("nodeExecs", timeout.Limit);
        first.Cancel();
        await active;
        Assert.Equal(0, slots.InUse);
    }

    [Fact]
    public async Task Attachment_uses_real_ancestry_and_the_exact_generation_for_every_target()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var manager = f.Manager;
        var binding = AcpBinding.Create("device-one", "/project");
        var node = binding.NodeId;
        var owner = await manager.CreateNamedAsync("main", null, null, null, initialNode: node, acpBinding: binding);
        var fork = await manager.ForkAsync(owner);
        var child = await manager.CreateNamedAsync("main", null, null, null, parentSessionId: fork.Id, initialNode: node);
        var access = new AccessConfiguration(new JsonObject { ["access"] = Access() });
        using var socket = new ClientWebSocket();
        using var stop = new CancellationTokenSource();
        var connection = new AcpEditorConnection(manager, access, "editor", access.Snapshot["editor"], socket, stop);
        AcpAttachment Install(string generation)
        {
            var capabilities = JsonNode.Parse("""{"tools":{"local":[{"name":"echo"}]},"failed":[]}""")!.AsObject();
            var attachment = new AcpAttachment(connection, manager.TryUseOwner(owner)!, binding, generation, capabilities, true, false);
            Assert.True(manager.AcpProjects.TryAdd(node, attachment));
            return attachment;
        }
        var registry = manager.ToolRegistry;
        Task<ResolvedTool> Resolve(SessionOwner caller, string name, JsonObject args) =>
            registry.ResolveAsync(name, args, node, CancellationToken.None, caller);
        var read = new JsonObject { ["filePath"] = "file" };
        var explicitNode = new JsonObject { ["toolId"] = $"node:{node}/read", ["args"] = read.DeepClone() };
        var mcp = new JsonObject { ["toolId"] = "mcp:editor-local/echo", ["args"] = new JsonObject() };
        using var first = Install("first");
        await manager.SelectNodeAsync(owner, "master");
        Assert.True(first.Current());
        await Assert.ThrowsAsync<InvalidOperationException>(() => manager.SelectNodeAsync(f.Owner, node));
        Assert.DoesNotContain((await manager.NodeSummariesAsync(session: f.Owner.Id)).OfType<JsonObject>(),
            row => SessionWait.Text(row["id"]) == node);
        var choices = await manager.ExecuteNodeToolAsync(owner, new() { ["action"] = "list" }, default);
        var project = Assert.Single(choices["nodes"]!.AsArray().OfType<JsonObject>(), row => SessionWait.Text(row["id"]) == node);
        Assert.True(project["select"]!.GetValue<bool>());
        Assert.False(project["transfer"]!.GetValue<bool>());
        Assert.Equal(5, project["tools"]!.AsArray().Count);
        Assert.Empty(project["manage"]!.AsArray());
        foreach (var caller in new[] { owner, child })
        {
            await manager.SelectNodeAsync(caller, "master");
            await manager.ExecuteNodeToolAsync(caller, new() { ["action"] = "select", ["nodeId"] = node }, default);
            var status = await manager.ExecuteNodeToolAsync(caller, new() { ["action"] = "status" }, default);
            Assert.Equal(node, SessionWait.Text(status["currentNode"]));
            Assert.Equal(binding.Cwd, SessionWait.Text(status["defaultCwd"]));
            Assert.True(status["connected"]!.GetValue<bool>());
        }
        foreach (var caller in new[] { owner, fork, child })
        {
            Assert.Same(first, (await Resolve(caller, "read", read)).Project);
            Assert.Same(first, (await Resolve(caller, "call_tool", explicitNode)).Project);
            Assert.Same(first, (await Resolve(caller, "call_tool", mcp)).Project);
            Assert.Single(await registry.SessionMcpToolsAsync("editor-local", caller, default));
        }
        Assert.Equal(new[] { "edit", "exec", "get_default_cwd", "read", "write" },
            registry.NodeDefinitions(node, child).Select(tool => SessionWait.Text(tool?["name"])).Order());
        Assert.Empty(registry.EditorProjects(f.Owner));
        await manager.ChangePresentationAsync(catalog => catalog.SetParentAsync(fork.Id, f.Owner.Id));
        Assert.False(first.Includes(child));
        await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(child, "call_tool", explicitNode));
        await manager.ChangePresentationAsync(catalog => catalog.SetParentAsync(fork.Id, owner.Id));
        Assert.True(first.Includes(child));
        Assert.Throws<InvalidDataException>(() => registry.NodeDefinitions(node, f.Owner));
        await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(f.Owner, "read", read));
        await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(f.Owner, "call_tool", explicitNode));
        await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(child, "run_script", new() { ["filePath"] = "script" }));
        await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(child, "send_file", read));
        foreach (var endpoint in new[] { "sourceNode", "targetNode" })
            await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(child, "call_tool", new()
            {
                ["toolId"] = "builtin:copy_between_nodes",
                ["args"] = new JsonObject { [endpoint] = node },
            }));
        await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(child, "exec", new() { ["secretEnv"] = new JsonObject() }));
        var old = await Resolve(child, "write", read);
        first.Dispose();
        await Assert.ThrowsAsync<InvalidOperationException>(() => manager.SelectNodeAsync(child, node));
        await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(child, "write", read));
        using var second = Install("second");
        Assert.Throws<InvalidDataException>(() => old.Project!.Require(child, old));
        Assert.Same(second, (await Resolve(child, "write", read)).Project);
        await access.ApplyAsync(AccessConfiguration.Normalize(Access(grant: "recreated")));
        Assert.False(second.Includes(owner));
        await Assert.ThrowsAsync<InvalidDataException>(() => Resolve(child, "read", read));
    }

    [Fact]
    public async Task Rename_preserves_binding_but_moving_to_another_Agent_removes_it()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var binding = AcpBinding.Create("device-one", "/project");
        var owner = await f.Manager.CreateNamedAsync("main", null, null, null, initialNode: binding.NodeId, acpBinding: binding);
        var catalog = Assert.IsType<SessionCatalog>(f.Manager.Catalog);
        await f.Manager.MoveIdentityAsync(owner, new JsonObject { ["newSessionId"] = "renamed" });
        Assert.Equal(binding, AcpBinding.Read(Assert.Single(catalog.AcpRows("main", "device-one", null, null, null))));
        await f.Manager.MoveIdentityAsync(owner, new JsonObject { ["newAgentName"] = "destination", ["createAgent"] = true });
        Assert.Null(AcpBinding.Read(owner.Entry.Snapshot().AuthorityEnvelope));
        Assert.Empty(catalog.AcpRows("main", "device-one", null, null, null));
        Assert.Empty(catalog.AcpRows("destination", "device-one", null, null, null));
    }

    [Fact]
    public async Task Replay_expands_only_active_nested_members_across_pages_and_fails_on_missing_originals()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var owner = f.Owner;
        var archive = owner.Archive;
        JsonObject Row(long seq, string text) => new()
        {
            ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
            ["__meta"] = new JsonObject { ["seq"] = seq, ["timestamp"] = seq },
        };
        archive.WriteMessages(Enumerable.Range(1, 250).Select(i =>
            ArchiveMessageRecord.Create(owner.Id, owner.Agent, i, i, Row(i, "raw-" + i))).ToArray());
        ArchiveBlockRecord Leaf(long id, long start, long end) => new(owner.Id, owner.Agent, id, 1, "message",
            start, end, null, start, end, null, null, "internal summary", null, 5000);
        var nested = new ArchiveBlockRecord(owner.Id, owner.Agent, 4, 2, "block", 1, 3, new JsonArray(1L, 3L),
            1, 245, null, null, "nested summary", null, 5000);
        var missing = Leaf(5, 249, 251);
        var rewritten = new ArchiveBlockRecord(owner.Id, owner.Agent, 6, 2, "block", 4, 4, new JsonArray(4L),
            1, 245, null, null, "shortened summary", null, 6000);
        archive.WriteBlocks([Leaf(1, 1, 110), Leaf(2, 111, 139), Leaf(3, 140, 245), nested, missing, rewritten]);
        JsonObject[] Replay(params JsonObject[] history) => AcpConversation.Effective(
            owner.Entry.Snapshot() with { History = SessionHistory.FromJson(history) }, archive).ToArray();
        var rows = Replay(rewritten.ToMessage(), Row(102, "active"), Row(125, "retained"), Row(250, "latest"));
        Assert.Equal(Enumerable.Range(1, 250).Where(i => i is <= 110 or 125 or >= 140 and <= 245 or 250).Select(i => (long)i),
            rows.Select(AcpConversation.Sequence));
        Assert.Equal("active", SessionWait.Text(rows[101]["parts"]?[0]?["text"]));
        Assert.Equal(250, AcpConversation.Sequence(Assert.Single(Replay(Row(250, "latest")))));
        Assert.Empty(Replay());
        Assert.Throws<InvalidDataException>(() => Replay(missing.ToMessage()));
    }
}
