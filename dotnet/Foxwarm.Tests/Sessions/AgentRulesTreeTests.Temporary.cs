using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Tests.ApprovalStagingSupport;

namespace Foxwarm.Tests;

public sealed partial class AgentRulesTreeTests
{
    private const string NewChild = """{"suffix":"reader","newAgent":{}}""";

    [Theory]
    [InlineData("tool: create_agent")]
    [InlineData("op: agent.create")]
    [InlineData("op: session.create, targetAgent: {id: reader}")]
    public async Task New_agent_honors_creation_denials_before_publication(string selector)
    {
        await using var f = await Fixture();
        await ListPolicy(f, $"version: 1\nrules:\n- {{{selector}, action: deny}}\n");
        Denied(await f.ToolAsync("create_child_session", Obj(NewChild)));
        Assert.DoesNotContain("reader", f.Manager.Agents());
    }

    [Fact]
    public async Task New_agent_and_its_child_have_separate_approvals_and_a_concrete_child_target()
    {
        await using var f = await Fixture();
        await f.Manager.CreateAgentAsync("reader", createMainSession: false);
        await ListPolicy(f, """
            version: 1
            rules:
            - {tool: create_agent, action: ask, approval: {approvers: [agents]}}
            - {op: session.create, targetAgent: {id: reader_2}, action: ask, approval: {approvers: [children]}}
            """);
        var call = f.ToolAsync("create_child_session", Obj(NewChild));
        var first = await PendingAsync(f.Owner);
        Assert.Equal(["agents"], Approvers(first));
        Assert.DoesNotContain("reader_2", f.Manager.Agents());
        await Approve(f.Manager, f.Owner, first);
        var second = await PendingAsync(f.Owner, Id(first));
        Assert.Equal(["children"], Approvers(second));
        Assert.True(f.Manager.AgentCatalog.Temporary("reader_2"));
        Assert.Null(await f.Manager.GetExistingAsync("reader_2/reader"));
        await Approve(f.Manager, f.Owner, second);
        var result = await call;
        Successful(result);
        Assert.Equal("reader_2/reader", (string?)result!["sessionId"]);
        Assert.Null(await f.Manager.GetExistingAsync("reader_2/main"));
        Assert.Equal(f.Owner.Agent, f.Manager.AgentCatalog.CreatedBy("reader_2"));
    }

    [Fact]
    public async Task New_agent_rejects_conflicting_destinations_and_denied_children_before_publication()
    {
        await using var f = await Fixture();
        foreach (var key in new[] { "agentName", "fork" })
        {
            var args = Obj(NewChild);
            args[key] = key == "fork" ? JsonValue.Create(true) : JsonValue.Create("main");
            Denied(await f.ToolAsync("create_child_session", args));
        }
        Assert.DoesNotContain("reader", f.Manager.Agents());
        await ListPolicy(f, "version: 1\nrules:\n- {tool: create_child_session, action: deny}\n");
        var result = await f.ToolAsync("create_child_session", Obj(NewChild));
        Denied(result);
        Assert.DoesNotContain("reader", f.Manager.Agents());
    }

    [Theory]
    [InlineData("newAgent", "deny")]
    [InlineData("agentName", "allow")]
    public async Task Child_argument_rules_match_explain_and_the_original_call(string field, string decision)
    {
        await using var f = await Fixture();
        await ListPolicy(f, $"version: 1\nrules:\n- {{tool: create_child_session, args: {{{field}: {{exists: true}}}}, action: deny}}\n");
        var args = Obj(NewChild);
        args["fork"] = false;
        var explained = await f.ToolAsync("explain_tool_authorization", new JsonObject
        {
            ["probes"] = new JsonArray(new JsonObject
            {
                ["sessionId"] = f.Owner.Id, ["source"] = "builtin", ["name"] = "create_child_session", ["args"] = args.DeepClone(),
            }),
        });
        Successful(explained);
        Assert.Equal(decision, (string?)explained!["probes"]![0]!["active"]!["decision"]);
        var result = await f.ToolAsync("create_child_session", args);
        if (decision == "deny")
        {
            Denied(result);
            Assert.DoesNotContain("reader", f.Manager.Agents());
        }
        else
        {
            Successful(result);
            Assert.Equal("reader/reader", (string?)result!["sessionId"]);
        }
    }

    [Fact]
    public async Task Invalid_children_leave_no_temporary_agent()
    {
        await using var f = await Fixture();
        var task = (await f.Manager.Tasks.ExecuteAsync(Obj("""{"action":"create","title":"done"}"""), f.Owner.Id)).Payload["task"]!;
        var id = (string)task["id"]!;
        await f.Manager.Tasks.ExecuteAsync(new() { ["action"] = "cancel", ["taskId"] = id }, f.Owner.Id);
        foreach (var invalid in new JsonObject[]
        {
            new() { ["taskId"] = id }, new() { ["taskId"] = "missing" }, new() { ["unknown"] = true },
            new() { ["runtime"] = "unknown" }, new() { ["currentSessionTurnAction"] = "wait" },
            new() { ["displayName"] = 1 }, new() { ["node"] = "@agent" }, new() { ["fork"] = "false" },
            Obj("""{"model":{"modelId":"absent"}}"""), Obj("""{"forceModel":{"modelId":"absent"}}"""),
        })
        {
            invalid["suffix"] = "reader";
            invalid["newAgent"] = new JsonObject();
            var result = await f.ToolAsync("create_child_session", invalid);
            Denied(result);
            Assert.False(f.Manager.AgentCatalog.Exists("reader"), $"{invalid}: {result}");
        }
    }

    [Fact]
    public async Task A_skill_copy_asks_for_load_and_obeys_local_placement_and_deletion_checks()
    {
        await using var f = await Fixture();
        var manager = f.Manager;
        var root = Path.Combine(manager.AgentDirectory(f.Owner.Agent), "skills", "notes");
        Directory.CreateDirectory(root);
        await File.WriteAllTextAsync(Path.Combine(root, "SKILL.md"), "Notes.\n");
        var script = Path.Combine(root, "run.sh");
        await File.WriteAllTextAsync(script, "#!/bin/sh\n");
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(script, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        await ListPolicy(f, "version: 1\nrules:\n- {tool: skill, args: {action: load}, action: ask}\n");
        var call = f.ToolAsync("create_child_session", Obj("""
            {"suffix":"job","newAgent":{"name":"reader","copySkills":["notes"],"defaultNode":"reserved"}}
            """));
        var approval = await PendingAsync(f.Owner);
        Assert.Contains("skill-load:notes", CheckIds(approval));
        Assert.DoesNotContain("reader", manager.Agents());
        await Approve(manager, f.Owner, approval);
        Successful(await call);
        var owner = await manager.RequiredAsync("reader/job");
        Assert.Equal("reserved", manager.CurrentNode(owner));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(File.GetUnixFileMode(script), File.GetUnixFileMode(Path.Combine(manager.AgentDirectory("reader"), "skills", "notes", "run.sh")));
        Assert.Equal("reader", (await manager.SkillCatalog.ResolveAsync("notes", "reader")).SourceAgent);
        await manager.CreateAgentAsync("consumer", createMainSession: false, inherit: "reader");
        await Assert.ThrowsAsync<InvalidOperationException>(() => manager.DeleteAgentAsync("reader"));
        await manager.DeleteAgentAsync("consumer");
        await ChildAgent(f, "nested", owner);
        await Assert.ThrowsAsync<InvalidDataException>(() => manager.DeleteAgentAsync("reader"));
    }

    [Fact]
    public async Task Cancelling_an_idle_workers_task_archives_even_with_the_passive_notice()
    {
        await using var f = await Fixture();
        var manager = f.Manager;
        Successful(await f.ToolAsync("create_child_session", Obj(NewChild)));
        var owner = await manager.RequiredAsync("reader/reader");
        var assigned = await manager.Tasks.ExecuteAsync(new()
        {
            ["action"] = "create", ["title"] = "Read", ["ownerSessionId"] = owner.Id,
        }, f.Owner.Id);
        await manager.Tasks.ExecuteAsync(new()
        {
            ["action"] = "cancel", ["taskId"] = assigned.Payload["task"]!["id"]!.DeepClone(),
        }, f.Owner.Id);
        Assert.False(Assert.Single(owner.Entry.Snapshot().Queue).Trigger);
        Assert.True(manager.AgentListEntries().Single(row => row.Id == "reader").Archived);
        manager.IdleReleaseDelay = TimeSpan.Zero;
        manager.ReleaseIdleOwners();
        Assert.DoesNotContain(owner, manager.Owners());
        Assert.True(manager.AgentListEntries().Single(row => row.Id == "reader").Archived);
    }

    [Fact]
    public async Task Failed_archive_does_not_fail_the_turn_or_suppress_its_state_event()
    {
        await using var f = await Fixture();
        var manager = f.Manager;
        Successful(await f.ToolAsync("create_child_session", Obj(NewChild)));
        var owner = await manager.RequiredAsync("reader/reader");
        var task = await manager.Tasks.ExecuteAsync(new()
        {
            ["action"] = "create", ["title"] = "Read", ["ownerSessionId"] = owner.Id,
        }, f.Owner.Id);
        owner.Entry.WithState(state => state.Busy = true);
        await manager.Tasks.ExecuteAsync(new()
        {
            ["action"] = "complete", ["taskId"] = task.Payload["task"]!["id"]!.DeepClone(), ["result"] = "done",
        }, owner.Id);
        owner.Entry.WithState(state => state.Busy = false);
        var attempted = false;
        var notified = false;
        manager.Changed += change =>
        {
            if (attempted && change.SessionId == owner.Id && change.Kind == SessionEventKind.StateChanged)
                notified = true;
        };
        var before = manager.Catalog.BeforePresentationMutation;
        manager.Catalog.BeforePresentationMutation = _ =>
        {
            attempted = true;
            throw new IOException("archive failed");
        };
        try
        {
            await owner.StartProcessing();
            Assert.True(attempted);
            Assert.True(notified);
        }
        finally
        {
            manager.Catalog.BeforePresentationMutation = before;
        }
    }

    [Fact]
    public async Task Temporary_agent_archives_idle_sessions_after_the_last_owned_task_and_can_be_reused()
    {
        await using var f = await Fixture();
        var manager = f.Manager;
        Successful(await f.ToolAsync("create_child_session", Obj(NewChild)));
        var owner = await manager.RequiredAsync("reader/reader");
        var peer = await manager.CreateNamedAsync("reader", "other", null, null);
        bool Archived() => manager.AgentListEntries().Single(row => row.Id == "reader").Archived;
        await owner.ProcessingEnded!();
        Assert.False(Archived());
        async Task<string> Assign(SessionOwner worker) => (await manager.Tasks.ExecuteAsync(new()
        {
            ["action"] = "create", ["title"] = "Read", ["ownerSessionId"] = worker.Id, ["notifySession"] = false,
        }, f.Owner.Id)).Payload["task"]!["id"]!.GetValue<string>();
        var a = await Assign(owner);
        var b = await Assign(peer);
        async Task Complete(SessionOwner worker, string id) => await manager.Tasks.ExecuteAsync(new()
        {
            ["action"] = "complete", ["taskId"] = id, ["result"] = "Read.",
        }, worker.Id);
        await Complete(owner, a);
        await owner.ProcessingEnded!();
        Assert.False(Archived());
        owner.Entry.WithState(state => state.Busy = true);
        await Complete(peer, b);
        await peer.ProcessingEnded!();
        Assert.False(Archived());
        owner.Entry.WithState(state => state.Busy = false);
        await owner.StartProcessing();
        Assert.True(Archived());
        var list = await f.ToolAsync("list_agents", new JsonObject());
        var row = list!["agents"]!.AsArray().Single(item => (string?)item!["id"] == "reader")!;
        Assert.True((bool)row["temporary"]! && (bool)row["archived"]!);
        var next = await Assign(owner);
        Assert.False(Archived());
        owner.Entry.WithState(state => state.Meta["wait"] = new JsonObject { ["waitForInput"] = true });
        await Complete(owner, next);
        await owner.ProcessingEnded!();
        Assert.False(Archived());
        owner.Entry.WithState(state => state.Meta.Remove("wait"));
        owner.Entry.WithState(state => state.Queue.Add(QueueItem.UserText("next")));
        Assert.False(Archived());
        owner.Entry.WithState(state => state.Queue.Clear());
        owner.Entry.WithState(state => state.Busy = true);
        Assert.False(Archived());
        owner.Entry.WithState(state => state.Busy = false);
        await owner.ProcessingEnded!();
        Assert.True(Archived());
        await manager.ChangePresentationAsync(catalog => catalog.ArchiveManyAsync([owner.Id], false));
        await owner.StartProcessing();
        Assert.False(Archived());
        var again = await manager.CreateNamedAsync("reader", "again", null, null);
        await again.StartProcessing();
        Assert.False(Archived());
        again.Entry.WithState(state => state.Meta["wait"] = new JsonObject { ["waitForInput"] = true });
        await Complete(owner, await Assign(owner));
        await again.ProcessingEnded!();
        Assert.False(manager.CatalogMetadata(again.Id)!.Archived);
        again.Entry.WithState(state => state.Meta.Remove("wait"));
        await again.ProcessingEnded!();
        Assert.True(Archived());
        var folder = manager.AgentDirectory("reader");
        Assert.Equal(3, (await manager.DeleteAgentAsync("reader")).Length);
        Assert.False(Directory.Exists(folder));
        Assert.False(manager.AgentMetadataSnapshot.ContainsKey("reader"));
        Assert.Null(await manager.GetExistingAsync("reader/reader"));
        Successful(await f.ToolAsync("create_child_session", Obj(NewChild)));
        Assert.NotNull(await manager.GetExistingAsync("reader/reader_2"));
    }
}
