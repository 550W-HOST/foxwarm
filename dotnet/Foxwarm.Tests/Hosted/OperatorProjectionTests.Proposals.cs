using Foxwarm.Hosted.Postgres;
using Foxwarm.Proposals;

namespace Foxwarm.Tests.Hosted;

public sealed partial class OperatorProjectionTests
{
    [Fact]
    public async Task Hosted_import_keeps_the_review_state_selected_by_Agent_export()
    {
        using var root = new TempDirectory();
        var fixture = await ExportAgentAsync(root.Path, (manager, writer) =>
        {
            var proposals = manager.Proposals.Store;
            foreach (var (agent, session) in new[] { (writer.Agent, writer.Id), ("main", "operator") })
            {
                var run = proposals.StartRun("review", agent, session);
                proposals.File(new("note", new(agent, About: "manual"), "Update the guide", "Review", [], null, null, ["msg#1"]),
                    "review", agent, session, run.Id);
                proposals.FinishRun(run.Id, "done", "Guide", 1);
                proposals.SetReviewedThrough(session, 1);
                proposals.Ledger([new(session, agent, 1, "build", "fact", "Build first", null, "both", 1)]);
            }
        });
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var imported = await HostedImportTests.RunAsync(db, fixture.DataRoot, "selected", root.Path);
        Assert.True(imported.Exit == 0, imported.Report.ToJsonString());
        using var proposals = new ProposalStore(new PgProposalDatabase(new(db.OpenApp(), await db.TenantIdAsync("selected"), 0)));
        var proposal = Assert.Single(proposals.List(null, null));
        Assert.Equal("writer", proposal.TargetAgent);
        Assert.Equal(proposal.RunId, Assert.Single(proposals.Runs(null, null, null, 10)).Id);
        Assert.Equal(1L, proposals.ReviewedThrough(fixture.SessionId));
        Assert.Null(proposals.ReviewedThrough("operator"));
        Assert.Equal(fixture.SessionId, Assert.Single(proposals.FactSources("build")).SessionId);
    }
}
