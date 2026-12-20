using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpAgentTests
{
    internal static JsonObject Access(string token = "synthetic-editor-bearer", string grant = "device-one") =>
        new()
        {
            ["identities"] = new JsonObject
            {
                ["editor"] = new JsonObject
                {
                    ["token"] = token,
                    ["surfaces"] = new JsonObject
                    {
                        ["acp"] = new JsonObject { ["grantId"] = grant, ["agents"] = new JsonArray("main") },
                    },
                },
            },
        };

    [Fact]
    public async Task Editor_enrollment_is_exclusive_and_only_administrators_can_change_it()
    {
        var access = Access();
        var identity = AccessConfiguration.Normalize(access)["editor"];
        Assert.False(identity.WebUi || identity.Mcp);
        var surfaces = access["identities"]!["editor"]!["surfaces"]!.AsObject();
        surfaces["mcp"] = new JsonObject();
        Assert.Throws<InvalidDataException>(() => AccessConfiguration.Normalize(access));
        surfaces.Remove("mcp");
        surfaces["acp"]!["agents"] = new JsonArray("main/*");
        Assert.Throws<InvalidDataException>(() => AccessConfiguration.Normalize(access));
        await using var fixture = await ExternalChannelFixture.CreateAsync();
        var original = fixture.Configuration.ReadCurrentAppRaw();
        string App(JsonObject entries) => original.TrimEnd() + "\naccess: " + entries.ToJsonString() + "\n";
        async Task Refuse(string candidate)
        {
            var path = Path.Combine(fixture.Work, "candidate.yaml");
            await File.WriteAllTextAsync(path, candidate);
            var result = await fixture.ToolAsync("set_config", new() { ["target"] = "config", ["filePath"] = path });
            Assert.Contains("ACP", result?.FailureMessage());
        }
        await Refuse(App(Access()));
        await fixture.Configuration.SaveAppAsync(App(Access()));
        await Refuse(original);
        await Refuse(App(Access("rotated-editor-bearer")));
        await Refuse(App(Access(grant: "other-grant")));
    }

    [Fact]
    public async Task Catalog_filters_bound_projects_and_forks_have_no_editor_grant()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var binding = AcpBinding.Create("one", "/project");
        var owner = await f.Manager.CreateNamedAsync("main", null, null, null,
            initialNode: binding.NodeId, acpBinding: binding);
        var catalog = Assert.IsType<SessionCatalog>(f.Manager.Catalog);
        var fork = await f.Manager.ForkAsync(owner);
        Assert.Equal(binding.NodeId, f.Manager.CurrentNode(fork));
        Assert.Null(AcpBinding.Read(fork.Entry.Snapshot().AuthorityEnvelope));
        Assert.Empty(catalog.AcpRows("main", "two", null, null, null));
        Assert.Empty(catalog.AcpRows("main", "one", "/different", null, null));
        Assert.Equal(binding, AcpBinding.Read(Assert.Single(catalog.AcpRows("main", "one", null, null, null))));
        Assert.Empty(catalog.AcpRows("main", "one", null, null, binding.PublicId));
        await f.Manager.ClearAsync(owner);
        Assert.Equal(binding, AcpBinding.Read(owner.Entry.Snapshot().AuthorityEnvelope));
    }
}
