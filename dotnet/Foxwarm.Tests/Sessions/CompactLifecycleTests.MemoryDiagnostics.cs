using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class CompactLifecycleTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Failed_compaction_exposes_fixed_prefix_breakdown_through_runtime_diagnostics(
        bool background
    )
    {
        await using var fixture = await CompactFixture.CreateAsync(background);
        await fixture.SeedAsync();
        var observed = new ConcurrentQueue<string>();
        fixture.Owner.Changed += _ =>
            observed.Enqueue(fixture.Owner.RuntimeSnapshot().ToJsonString());
        fixture.Peer.FailPlan = true;
        fixture.Peer.ReleasePlan();
        await fixture.Owner.Compactor.StartManualAsync();
        await fixture.Owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(10));
        var diagnostic = observed.First(text => text.Contains("Estimated request tokens:"));
        Assert.Contains("base instructions 0", diagnostic);
        Assert.Contains(
            "memory snapshot " + CompactCandidateBuilder.Tokens(fixture.Peer.PlanInstructions!),
            diagnostic
        );
        Assert.Contains("tool declarations 0", diagnostic);
        Assert.Contains("history/request remainder ", diagnostic);
        Assert.Equal(1, fixture.Peer.PlannerRequests);
        Assert.Empty(fixture.Store.Archive.ReadBlocks());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Manual_plan_omits_only_the_kept_tail_when_full_input_does_not_fit(
        bool rejectedByProvider
    )
    {
        await using var fixture = await CompactFixture.CreateAsync(background: false);
        await fixture.SeedAsync();
        fixture.Peer.RejectFullHistory = rejectedByProvider;
        fixture.Peer.ReleasePlan();
        // In the 20k-token window, this guidance fits with the older sources but not all seven
        // 5k-character exchanges. In the other case the peer rejects the optimistic estimate.
        var guidance = rejectedByProvider ? "short instructions" : new string('g', 25000);
        await fixture.Owner.Compactor.StartManualAsync(guidance, keepPercent: .5);
        await fixture.Owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(10));
        var bodies = fixture.Peer.PlannerBodies;
        Assert.Equal(rejectedByProvider ? 2 : 1, bodies.Count);
        if (rejectedByProvider)
            Assert.Contains("seed 6 xxx", bodies[0]);
        Assert.DoesNotContain("seed 6 xxx", bodies[^1]);
        Assert.Contains("seed 0 xxx", bodies[^1]);
        Assert.Contains(guidance, bodies[^1]);
        Assert.Single(fixture.Store.Archive.ReadBlocks());
        Assert.Contains(fixture.Owner.History(), row => row["parts"]!.ToJsonString().Contains("seed 6 xxx"));
    }
}
