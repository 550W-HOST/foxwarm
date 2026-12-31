using System.Text.Json.Nodes;
using Foxwarm.Proposals;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedAgentStoreTests
{
    [Fact]
    public async Task Direct_shared_skill_proposals_are_owned_by_the_installation_and_rechecked_on_accept()
    {
        await using var f = await StoreFixture.Create(true);
        var service = f.Manager.Proposals;
        var admin = ProposalDecider.Administrator(f.Manager, "tester");
        const string key = "@skills/guide/SKILL.md";
        var filed = await f.Call("ctl", new() { ["command"] = "skill propose guide SKILL.md --content guide --reason Share" });
        Assert.True((bool?)filed["created"], filed.ToJsonString());
        var id = (string)filed["proposalId"]!;
        Assert.Null(f.Store.Stat(null, key));
        var self = ProposalTools.Decider(f.Manager, f.Inner.Owner);
        await Assert.ThrowsAsync<InvalidDataException>(() => service.AcceptAsync(id, self, false, null, null));
        await Assert.ThrowsAsync<InvalidDataException>(() => service.RejectAsync(id, self, null));
        Assert.Equal(AcceptOutcome.Applied, (await service.AcceptAsync(id, admin, false, null, null)).Outcome);
        Assert.Equal("guide", await f.Store.ReadTextAsync(null, key, default));
        Task<JsonObject> Edit(string replacement, string reason) => f.Call("ctl", new()
        {
            ["command"] = $"skill propose guide SKILL.md --edits @e --reason {reason}",
            ["values"] = new JsonObject { ["e"] = new JsonArray(new ProposalEdit("guide", replacement).ToJson()) },
        });
        var edit = await Edit("steps", "Update");
        Assert.True((bool?)edit["created"], edit.ToJsonString());
        var revised = await Edit("instructions", "Update");
        Assert.True((bool?)revised["created"], revised.ToJsonString());
        var duplicate = await Edit("steps", "Another");
        Assert.False((bool?)duplicate["created"], duplicate.ToJsonString());
        Assert.Equal((string?)edit["proposalId"], (string?)duplicate["proposalId"]);
        await f.Store.WriteAsync(null, key, "changed"u8.ToArray(), null, default);
        var result = await service.AcceptAsync((string)edit["proposalId"]!, admin, true, null, null);
        Assert.Equal(AcceptOutcome.Stale, result.Outcome);
        Assert.Equal("changed", await f.Store.ReadTextAsync(null, key, default));
        await f.Store.WriteAsync(null, key, "guide"u8.ToArray(), null, default);
        Assert.True((bool?)(await Edit("steps", "Update"))["created"]);
    }

    [Fact]
    public async Task New_shared_skills_need_no_load_but_resources_of_an_existing_skill_do()
    {
        await using var f = await StoreFixture.Create(true);
        await f.Store.WriteAsync(null, "@skills/guide/SKILL.md", "Steps"u8.ToArray(), null, default);
        await f.Manager.Authorization.InstallAsync("""
            version: 1
            rules:
              - id: deny-load
                action: deny
                tool: {source: builtin, name: skill}
                args: {action: load}
            """u8.ToArray(), default);
        foreach (var path in new[] { "SKILL.md", "refs/notes.md" })
        {
            var result = await f.Call("ctl", new() { ["command"] = $"skill propose guide {path} --content New --reason Share" });
            Assert.Equal("tool_authorization_denied", result.FailureCode());
        }
        Assert.Empty(f.Manager.Proposals.Store.List(null, null));
        var created = await f.Call("ctl", new() { ["command"] = "skill propose another SKILL.md --content New --reason Share" });
        Assert.True((bool?)created["created"], created.ToJsonString());
    }

    [Fact]
    public async Task Memory_proposals_reach_subdirectories_of_the_Agent_store()
    {
        await using var f = await StoreFixture.Create(true);
        var service = f.Manager.Proposals;
        var owner = f.Inner.Owner;
        await f.Store.WriteAsync(owner.Agent, "memory/projects/site.md", "one\n"u8.ToArray(), null, default);
        Assert.Equal($"- {owner.Agent}: projects/site.md", service.Targets.NestedMemoryFiles([owner.Agent]));
        var draft = new ProposalDraft("memory", new(owner.Agent, File: "projects/site.md"), "Rule", "Why", [new("one\n", "one\ntwo\n")],
            null, null, ["msg#1"], ProposalText.Sha256("one\n"));
        var id = service.Store.File(draft, "review", owner.Agent, owner.Id, null).Proposal.Id;
        Assert.Equal(AcceptOutcome.Applied, (await service.AcceptAsync(id, ProposalTools.Decider(f.Manager, owner), false, null, null)).Outcome);
        Assert.Equal("one\ntwo\n", await f.Store.ReadTextAsync(owner.Agent, "memory/projects/site.md", default));
    }

    [Fact]
    public async Task Skill_decisions_keep_folder_authority_generations_and_quotas()
    {
        await using var f = await StoreFixture.Create(true);
        var service = f.Manager.Proposals;
        var owner = f.Inner.Owner;
        var self = ProposalTools.Decider(f.Manager, owner);
        var admin = ProposalDecider.Administrator(f.Manager, "tester");
        Proposal CreateSkill(string agent) => service.Store.File(
            new("skill", new(agent, Skill: "build", Path: "SKILL.md"), "Create the guide", "Build steps", [], "initial", null, ["msg#1"]),
            "review", owner.Agent, owner.Id, null).Proposal;
        var own = CreateSkill(owner.Agent);
        f.Postgres!.AgentStoreLimits = () => AgentStoreLimits.Default with { FileBytes = 2 };
        await Assert.ThrowsAsync<AgentStoreQuotaException>(() => service.AcceptAsync(own.Id, admin, false, null, null));
        Assert.Equal("open", service.Store.Get(own.Id)!.Status);
        f.Postgres.AgentStoreLimits = () => AgentStoreLimits.Default;
        Assert.Equal(AcceptOutcome.Applied, (await service.AcceptAsync(own.Id, self, false, null, null)).Outcome);
        var file = service.Targets.Resolve(own.Draft.Kind, own.Draft.Target);
        var (text, observed) = await file.ReadAsync(default);
        Assert.Equal("initial", text);
        await f.Store.WriteAsync(owner.Agent, "skills/build/SKILL.md", "concurrent"u8.ToArray(), observed, default);
        await Assert.ThrowsAsync<AgentFileConflictException>(() => file.WriteAsync("proposal", observed, default));
        Assert.Equal("concurrent", await f.Store.ReadTextAsync(owner.Agent, "skills/build/SKILL.md", default));
        await f.Manager.CreateAgentAsync("other", createMainSession: false);
        var other = CreateSkill("other");
        await Assert.ThrowsAsync<InvalidDataException>(() => service.AcceptAsync(other.Id, self, false, null, null));
        Assert.Equal("open", service.Store.Get(other.Id)!.Status);
        Assert.Equal(AcceptOutcome.Applied, (await service.AcceptAsync(other.Id, admin, false, null, null)).Outcome);
    }
}
