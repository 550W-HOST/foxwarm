using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Providers;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests.Hosted;

public sealed partial class ProviderTenancyTests
{
    [Fact]
    public async Task PublishedPortsFollowProviderIdentityAcrossRegistriesAndCountAllNodes()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        var deployment = Deployment(temp.Path, ("pool", "extended", true));
        var grants = new ProviderGrants(deployment);
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        var config = deployment.Root["nodeProviders"]!.AsObject();
        await db.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id) SELECT tenant_id,'pool' FROM tenants");
        async Task<NodeProviderRegistry> Open(NodeConnectionHub hub, TenantProfile profile = TenantProfile.Hosted) =>
            new(hub, config, tenant: await grants.LoadAsync(tenant, PostgresServer.Tenant, profile, default));
        const string node = "pool/one";
        using var hub = new NodeConnectionHub(Path.Combine(temp.Path, "hub"));
        await using var unsupported = await Open(hub);
        await unsupported.LifecycleAsync("create", "pool", node, new(), "s", "main", default);
        await unsupported.LifecycleAsync("create", "pool", "pool/two", new(), "s", "main", default);
        Assert.False(unsupported.SupportsPortPublishing(node));
        await Assert.ThrowsAsync<InvalidDataException>(() => unsupported.PortsAsync(node, PublishedPortTools.List, null, null, default));
        File.WriteAllText(Path.Combine(temp.Path, "port-publishing"), "");
        await using var disabled = await Open(hub);
        Task<JsonObject> Publish(NodeProviderRegistry r, string target, string protocol) =>
            r.PortsAsync(target, PublishedPortTools.Publish, 1234, protocol, default);
        Assert.Equal("NODE_PROVIDER_PORT_LIMIT", (await Assert.ThrowsAsync<NodeProviderException>(() => Publish(disabled, node, "tcp"))).Code);
        Assert.DoesNotContain(Calls(temp.Path), c => (string?)c["operation"] == "port-publish");
        await db.ExecuteOwnerAsync("UPDATE provider_grants SET quotas='{\"ports\":1}'");
        await using var first = await Open(hub);
        var lost = Path.Combine(temp.Path, "lose-port-publish");
        File.WriteAllText(lost, "");
        await Assert.ThrowsAsync<NodeProviderException>(() => Publish(first, node, "tcp"));
        File.Delete(lost);
        using var secondHub = new NodeConnectionHub(Path.Combine(temp.Path, "second"));
        await using var next = await Open(secondHub);
        var listed = await next.PortsAsync(node, PublishedPortTools.List, null, null, default);
        var address = Assert.Single(listed["ports"]!.AsArray())!;
        Assert.Equal("ports.example.test", (string?)address["publicHost"]);
        foreach (var other in new[] { node, "pool/two" })
            Assert.Equal("NODE_PROVIDER_PORT_LIMIT", (await Assert.ThrowsAsync<NodeProviderException>(() => Publish(next, other, "udp"))).Code);
        var call = Assert.Single(Calls(temp.Path), c => (string?)c["operation"] == "port-publish");
        Assert.Equal(id, (int)call["tenantId"]!);
        Assert.Equal(File.ReadAllText(Path.Combine(temp.Path, "resource-namespace")), (string?)call["resourceNamespace"]);
        Assert.Equal("one", (string?)call["request"]!["nodeId"]);
        Assert.Equal(1, (int)call["request"]!["limit"]!);
        Assert.Equal((int)address["publicPort"]!, (int)(await Publish(next, node, "tcp"))["publicPort"]!);
        await disabled.PortsAsync(node, PublishedPortTools.Unpublish, 1234, "tcp", default);
        Assert.Empty((await next.PortsAsync(node, PublishedPortTools.List, null, null, default))["ports"]!.AsArray());
        await db.ExecuteOwnerAsync("DELETE FROM provider_grants");
        await using var unlimited = await Open(secondHub, TenantProfile.Operator);
        await Publish(unlimited, node, "udp");
        Assert.False(Calls(temp.Path).Last(c => (string?)c["operation"] == "port-publish")["request"]!.AsObject().ContainsKey("limit"));
    }

    [Fact]
    public async Task PortCommandsUseTargetNodePolicyAndWebAdminCanRevokeWithoutPreviews()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        var deployment = Deployment(temp.Path, ("pool", "extended", true));
        File.WriteAllText(Path.Combine(temp.Path, "port-publishing"), "");
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        await db.ExecuteOwnerAsync("INSERT INTO provider_grants(tenant_id,provider_id,quotas) SELECT tenant_id,'pool','{\"ports\":2}' FROM tenants");
        var providers = await new ProviderGrants(deployment).LoadAsync(tenant, PostgresServer.Tenant, TenantProfile.Hosted, default);
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        var config = new JsonObject { ["nodeProviders"] = deployment.Root["nodeProviders"]!.DeepClone(), ["vector"] = false };
        config["nodeProviders"]!["pool"]!.AsObject().Remove("tenancy");
        File.WriteAllText(Path.Combine(data, "state", "config.yaml"), config.ToJsonString());
        File.WriteAllText(Path.Combine(data, "state", "models.yaml"), "default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    models: [wire]\n");
        var models = new ModelConfiguration(HostPaths.ForDataRoot(data, applicationRoot: AppContext.BaseDirectory, resourceRoot: temp.Path));
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 1000);
        await using var sessions = new SessionManager(data, temp.Path, options, models.Models,
            capabilities: RuntimeCapabilities.File with { Providers = providers });
        await sessions.LoadAsync();
        var owner = await sessions.CreateNamedAsync("main", "ports", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        foreach (var node in new[] { "pool/one", "pool/two" })
            await sessions.NodeProviders.LifecycleAsync("create", "pool", node, new(), owner.Id, owner.Agent, default);
        await sessions.SelectNodeAsync(owner, "pool/one");
        async Task<JsonNode> Ctl(string command)
        {
            var executor = new SessionToolExecutor(new WorkspaceTools(sessions.IdentityWorkspace(owner).ToolDirectory), owner, sessions, sessions.ToolRegistry);
            executor.BeginTurn();
            return (await executor.ExecuteAsync(new JsonObject { ["name"] = "ctl", ["args"] = new JsonObject { ["command"] = command } }, default))!;
        }
        await sessions.Authorization.InstallAsync(System.Text.Encoding.UTF8.GetBytes(
            "version: 1\nrules: [{tool: {source: node}, node: pool/two, action: deny}]\n"), default);
        Assert.NotNull((await Ctl("node port-publish 1111 --node pool/two"))["error"]);
        Assert.NotNull((await Ctl("node port-publish 65536"))["error"]);
        Assert.DoesNotContain(Calls(temp.Path), c => (string?)c["operation"] == "port-publish");
        var udp = await Ctl("node port-publish 1111 --udp");
        Assert.True(udp["error"] is null, udp.ToJsonString());
        Assert.Equal("udp", (string?)udp["protocol"]);
        Assert.NotNull(udp["warning"]);
        Assert.Equal("tcp", (string?)(await Ctl("node port-publish 1111 --node pool/one"))["protocol"]);
        Assert.Equal(2, (await Ctl("node port-list"))["ports"]!.AsArray().Count);
        Assert.True((bool)(await Ctl("node port-unpublish 1111"))["removed"]!);
        var server = new HttpServer([], 0, "port-fixture", null, sessions, null, PublicWebAddress.Capture(9000, "http://localhost:9000/"), webUiEnabled: true);
        await using var app = server.App;
        await app.StartAsync();
        using var api = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        const string path = "/api/nodes/pool%2Fone/published-ports";
        Assert.Equal(HttpStatusCode.Unauthorized, (await api.GetAsync(path)).StatusCode);
        api.DefaultRequestHeaders.Authorization = new("Bearer", "port-fixture");
        var nodes = await api.GetFromJsonAsync<JsonObject>("/api/nodes");
        Assert.Contains(nodes!["nodes"]!.AsArray(), n => (string?)n!["id"] == "pool/one" && (bool?)n["portPublishing"] == true);
        var item = Assert.Single((await api.GetFromJsonAsync<JsonObject>(path))!["ports"]!.AsArray())!;
        Assert.Equal("udp", (string?)item["protocol"]);
        (await api.DeleteAsync(path + "/udp/1111")).EnsureSuccessStatusCode();
        Assert.Empty((await Ctl("node port-list"))["ports"]!.AsArray());
        await app.StopAsync();
    }
}
