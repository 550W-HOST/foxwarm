using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Nodes;

namespace Foxwarm.Tests.Hosted;

public sealed partial class TenantRuntimeConstructionTests
{
    [Fact]
    public async Task Only_negotiated_creation_requests_receive_the_current_tenant_zone()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        await using var harness = await CreateAsync();
        var deployment = ProviderTenancyTests.Deployment(temp.Path,
            ("pool", "extended", true), ("other", "extended", true), ("legacy", "legacy", false));
        File.WriteAllText(Path.Combine(temp.Path, "create-time-zone-pool"), "true");
        File.WriteAllText(Path.Combine(temp.Path, "create-time-zone-legacy"), "true");
        var alpha = await harness.AddTenantAsync("alpha");
        await harness.Database.ExecuteOwnerAsync(
            "INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,unnest(ARRAY['pool','other']) FROM tenants WHERE name='alpha'");
        await using var runtime = (MainHostRuntime)await harness.BuildAsync("alpha", alpha, deployment);
        await runtime.StartAsync();
        var sessions = runtime.Host.Sessions;
        var registry = sessions.NodeProviders;
        Task<JsonObject> Run(string action, string provider, string name) =>
            registry.LifecycleAsync(action, provider, provider + "/" + name, new(), "main", "main", default);
        await Run("create", "pool", "first");
        await sessions.ChangeTimeZoneAsync(TimeZoneInfo.FindSystemTimeZoneById("Asia/Shanghai"));
        await Run("ensure", "pool", "first");
        await Run("create", "pool", "second");
        await Run("inspect", "pool", "second");
        await Run("destroy", "pool", "second");
        await Run("create", "other", "third");

        var beta = await harness.AddTenantAsync("beta");
        await using var op = (MainHostRuntime)await harness.BuildAsync("beta", beta, deployment, TenantProfile.Operator);
        await op.StartAsync();
        await op.Host.Sessions.NodeProviders.LifecycleAsync("create", "legacy", "legacy/operator", new(), "main", "main", default);

        // Even a capable driver used directly from a file installation gets the old context.
        using var hub = new NodeConnectionHub(Path.Combine(temp.Path, "files"));
        await using var files = new NodeProviderRegistry(hub, deployment.Root["nodeProviders"]!.AsObject());
        await files.LifecycleAsync("create", "pool", "pool/local", new(), "main", "main", default);
        var calls = File.ReadAllLines(Path.Combine(temp.Path, "calls.jsonl"))
            .Select(line => JsonNode.Parse(line)!.AsObject()).ToArray();
        var withZone = calls.Where(c => c["request"]?["context"]?["timeZone"] is not null).ToArray();
        Assert.Equal(new[] { "create", "ensure", "create" }, withZone.Select(c => c["operation"]!.ToString()));
        Assert.Equal(new[] { "UTC", "Asia/Shanghai", "Asia/Shanghai" },
            withZone.Select(c => c["request"]!["context"]!["timeZone"]!.ToString()));
        Assert.All(withZone, c => Assert.Equal(alpha.Id, c["tenantId"]!.GetValue<int>()));
        Assert.All(calls, c => Assert.Null(c["request"]?["parameters"]?["timeZone"]));

        File.WriteAllText(Path.Combine(temp.Path, "create-time-zone-pool"), "\"true\"");
        var invalid = new ExecutableNodeProvider("pool", deployment.Root["nodeProviders"]!["pool"]!.AsObject());
        var error = await Assert.ThrowsAsync<NodeProviderException>(() => invalid.DescribeAsync(default));
        Assert.Equal("NODE_PROVIDER_PROTOCOL_INVALID_RESPONSE", error.Code);
    }

    [Fact]
    public async Task StartupProviderDiagnosticsUseTheirOwnTenantSinkAndMasker()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        await using var harness = await CreateAsync();
        var deployment = ProviderTenancyTests.Deployment(temp.Path, ("shared", "extended", true));
        var alpha = await harness.AddTenantAsync("alpha");
        var beta = await harness.AddTenantAsync("beta");
        const string value = "synthetic-beta-diagnostic-secret-002";
        await using (var seed = (MainHostRuntime)await harness.BuildAsync("beta", beta, deployment))
            seed.Host.Sessions.Models.ConfigurationOwner!.Secrets.Store.Set("probe-key", value);
        await harness.Database.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,'shared' FROM tenants WHERE name IN ('alpha','beta')");
        await File.WriteAllTextAsync(Path.Combine(temp.Path, "diagnostic-" + beta.Id), value);
        var original = Console.Out;
        using var console = new StringWriter();
        try
        {
            Console.SetOut(console);
            await using var first = await harness.BuildAsync("alpha", alpha, deployment);
            await first.StartAsync();
            await using var second = await harness.BuildAsync("beta", beta, deployment);
            await second.StartAsync();
        }
        finally { Console.SetOut(original); }
        var diagnostics = console.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Where(line => line.StartsWith('{')).Select(line => JsonNode.Parse(line)!)
            .Where(row => row["msg"]!.ToString().Contains("fixture diagnostic")).ToArray();
        Assert.Equal(new[] { "alpha", "beta" }, diagnostics.Select(row => row["tenant"]?.ToString()));
        Assert.Contains("[[FW_SECRET:probe-key]]", diagnostics[1]["msg"]!.ToString());
        Assert.DoesNotContain(value, console.ToString());
        string Log(int id) => File.ReadAllText(Path.Combine(harness.Scratch, "t", id.ToString(), "state", "logs", "foxwarm.log"));
        Assert.DoesNotContain("[tenant:beta]", Log(alpha.Id));
        Assert.Contains("fixture diagnostic [[FW_SECRET:probe-key]]", Log(beta.Id));
    }
}
