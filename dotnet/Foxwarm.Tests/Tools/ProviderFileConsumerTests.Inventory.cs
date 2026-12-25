using System.Text.Json.Nodes;
using Foxwarm.Nodes;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{
    private static async Task<int> Lists(Fixture f, Func<Task> call)
    {
        var (_, requests) = await Counted(
            f,
            async () =>
            {
                await call();
                return new JsonObject();
            },
            cold: false
        );
        return requests.Count(value => value == "list");
    }

    [Fact]
    public async Task Provider_invalid_list_answer_drops_the_earlier_inventory()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var providers = f.Manager.NodeProviders;
        await providers.ListAsync(default);
        var forged = Path.Combine(f.Target, "forged-parent");
        await File.WriteAllTextAsync(forged, "");
        await Assert.ThrowsAsync<NodeProviderException>(
            () => providers.ListAsync(default, fresh: true)
        );
        File.Delete(forged);
        Assert.Equal(1, await Lists(f, () => providers.ListAsync(default)));
    }

    [Fact]
    public async Task Provider_stop_and_secret_environment_use_the_current_declaration()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var providers = f.Manager.NodeProviders;
        var stop = Path.Combine(f.Target, "exec-stop");
        var environment = Path.Combine(f.Target, "exec-env");
        await File.WriteAllTextAsync(stop, "");
        await File.WriteAllTextAsync(environment, "");
        using var calling = NodeProviderRegistry.EnterToolCall(new ToolCallResolution());
        await providers.RefreshForToolCallAsync(f.Node, default);
        Assert.NotNull(
            await providers.ExecStopBackendAsync(f.Provider, f.Node, null, default)
        );

        // Both are withdrawn while the inventory and the call's descriptor still declare them.
        File.Delete(stop);
        File.Delete(environment);
        Assert.Null(await providers.ExecStopBackendAsync(f.Provider, f.Node, null, default));
        var refused = await Assert.ThrowsAsync<InvalidOperationException>(
            () => providers.AdmitExecAsync(f.Node, default, environment: true)
        );
        Assert.Equal(Foxwarm.Tools.ExecSecretEnvironment.Unsupported(f.Node), refused.Message);
    }

    [Fact]
    public async Task Provider_fresh_list_does_not_join_an_earlier_one()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var providers = f.Manager.NodeProviders;
        await File.WriteAllTextAsync(Path.Combine(f.Target, "request-delay"), "0.5");
        providers.ForgetInventories();
        Assert.Equal(
            2,
            await Lists(
                f,
                () =>
                    Task.WhenAll(
                        providers.ListAsync(default),
                        providers.ListAsync(default, fresh: true),
                        providers.ListAsync(default)
                    )
            )
        );
    }

    [Fact]
    public async Task Provider_inventory_is_shared_briefly_and_listed_again_when_it_may_be_wrong()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var providers = f.Manager.NodeProviders;
        await File.WriteAllTextAsync(Path.Combine(f.Target, "request-delay"), "0.3");

        // Concurrent readers share one process, and one reader leaving does not fail the rest.
        providers.ForgetInventories();
        using var leaving = new CancellationTokenSource();
        Assert.Equal(
            1,
            await Lists(
                f,
                async () =>
                {
                    var left = providers.ListAsync(leaving.Token);
                    var others = Enumerable
                        .Range(0, 9)
                        .Select(_ => providers.ListAsync(default))
                        .ToArray();
                    leaving.Cancel();
                    var error = await Assert.ThrowsAsync<NodeProviderException>(() => left);
                    Assert.Equal("NODE_PROVIDER_CANCELLED", error.Code);
                    foreach (var nodes in await Task.WhenAll(others))
                        Assert.Contains(
                            nodes,
                            node => node!["id"]!.GetValue<string>() == f.Node
                        );
                }
            )
        );
        File.Delete(Path.Combine(f.Target, "request-delay"));

        Assert.Equal(0, await Lists(f, () => providers.ResolveAsync(f.Node, default)));
        Assert.Equal(1, await Lists(f, () => providers.ListAsync(default, fresh: true)));
        // A Node that is absent or not ready is always looked for again.
        foreach (var id in new[] { "fixture/offline", "fixture/absent" })
            Assert.Equal(1, await Lists(f, () => providers.ResolveAsync(id, default)));

        // A file's ordinary answer keeps the inventory; a failed request drops it.
        var files = await providers.FileOperationsAsync(f.Node, false, null, default);
        await Assert.ThrowsAsync<NodeProviderException>(() => files.StatAsync("missing", default));
        Assert.Equal(0, await Lists(f, () => providers.ResolveAsync(f.Node, default)));
        await File.WriteAllTextAsync(Path.Combine(f.Target, "list-unavailable"), "");
        await Assert.ThrowsAsync<NodeProviderException>(
            () => providers.ListAsync(default, fresh: true)
        );
        // Failures are not remembered, and the earlier success does not outlive one.
        await Assert.ThrowsAsync<NodeProviderException>(() => providers.ListAsync(default));
        File.Delete(Path.Combine(f.Target, "list-unavailable"));
        Assert.Equal(1, await Lists(f, () => providers.ListAsync(default)));

        // The inventory expires by itself.
        await Task.Delay(TimeSpan.FromSeconds(5.2));
        Assert.Equal(1, await Lists(f, () => providers.ListAsync(default)));
    }
}
