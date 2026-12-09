using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedAgentStoreTests
{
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
