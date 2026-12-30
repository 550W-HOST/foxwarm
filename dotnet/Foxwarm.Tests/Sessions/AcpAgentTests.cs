using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;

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

    private sealed class SyncFailure(IConfigDocumentStore inner) : IConfigDocumentStore
    {
        public string Locator(ConfigDocumentName name) => inner.Locator(name);
        public string? PhysicalPath(ConfigDocumentName name) => inner.PhysicalPath(name);
        public bool DirectEdits => inner.DirectEdits;
        public bool Exists(ConfigDocumentName name) => inner.Exists(name);
        public byte[]? Read(ConfigDocumentName name) => inner.Read(name);
        public byte[]? ReadBounded(ConfigDocumentName name, int maxBytes) => inner.ReadBounded(name, maxBytes);
        public Task<bool> TryCreateAsync(ConfigDocumentName name, byte[] bytes, CancellationToken token) =>
            inner.TryCreateAsync(name, bytes, token);
        public Task ReplaceAsync(ConfigDocumentName name, byte[] bytes, CancellationToken token,
            Action<AtomicJsonWriteStage>? stage = null) => inner.ReplaceAsync(name, bytes, token, point =>
            {
                if (point == AtomicJsonWriteStage.AfterRenameBeforeDirectorySync)
                    throw new IOException("Directory sync failed.");
            });
    }

    [Fact]
    public async Task Editor_install_activates_a_rotated_token_after_a_committed_directory_sync_failure()
    {
        using var temp = new TempDirectory();
        var paths = HostPaths.ForDataRoot(temp.Path, temp.Path, environment: _ => null);
        var store = new FileConfigDocuments(paths);
        byte[] App(string token) => System.Text.Encoding.UTF8.GetBytes("access: " + Access(token).ToJsonString());
        await store.ReplaceAsync(ConfigDocumentName.Config, App("old-credential"), default);
        var config = new Foxwarm.Models.ModelConfiguration(paths, new Foxwarm.Models.ConfigurationSources(
            new SyncFailure(store), new(), p => new Foxwarm.Secrets.InstanceSecrets(p.DataRoot), new FileInstanceCredentials(temp.Path)));
        await config.InstallAsync("config", _ => Task.FromResult(App("new-credential")), acceptCommittedApp: true);
        Assert.Equal("new-credential", config.Access.Snapshot["editor"].Token);
        Assert.Equal(App("new-credential"), store.Read(ConfigDocumentName.Config));
        await Assert.ThrowsAsync<AuthorityCommittedException>(() => config.SaveAppAsync("vector: false"));
    }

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
        var expanded = Access();
        expanded["identities"]!["editor"]!["surfaces"]!["acp"]!["modelSelection"] = true;
        await Refuse(App(expanded));
    }

    [Theory]
    [InlineData("")]
    [InlineData("# keep\nvector: false\n")]
    [InlineData("{\"vector\":false}")]
    [InlineData("access:\n  identities:\n    guest: {token: guest, surfaces: {mcp: {}}}\n")]
    [InlineData("access: {identities: {guest: {token: guest, surfaces: {mcp: {}}}}}\n")]
    public void Editor_edits_preserve_other_settings_and_remove_the_last_identity(string raw)
    {
        var entry = Access()["identities"]!["editor"]!.DeepClone().AsObject();
        var added = new Foxwarm.Models.ChannelDocument(raw).EditIdentity("editor", entry);
        var rotated = new Foxwarm.Models.ChannelDocument(added).EditIdentity("editor", new JsonObject { ["token"] = "rotated" });
        var removed = new Foxwarm.Models.ChannelDocument(rotated).EditIdentity("editor", null);
        Assert.DoesNotContain("rotated", removed);
        Assert.DoesNotContain("editor", removed);
        if (raw.Contains("guest"))
            Assert.Contains("guest", removed);
        if (raw.Contains("# keep"))
            Assert.Contains("# keep", removed);
    }

    [Theory]
    [InlineData("# Settings.\n\n", "# Name new Sessions.\n# From the first message.\nsessionAutoTitle: true\n\nvector: false\n")]
    [InlineData("# Settings.\r\n\r\n", "# Name new Sessions.\r\nsessionAutoTitle: true\r\n")]
    [InlineData("", "# Name new Sessions.\nsessionAutoTitle: true\n")]
    public void A_new_top_level_setting_leaves_comments_with_the_setting_they_describe(string header, string settings)
    {
        var entry = Access()["identities"]!["editor"]!.DeepClone().AsObject();
        var added = new Foxwarm.Models.ChannelDocument(header + settings).EditIdentity("editor", entry);
        Assert.StartsWith(header + "access:", added);
        Assert.EndsWith((settings.Contains('\r') ? "\r\n\r\n" : "\n\n") + settings, added);
    }

    [Fact]
    public void Editor_grants_append_and_remove_only_their_adjacent_comments()
    {
        const string raw = "access:\n  identities:\n    # existing viewer\n    guest: {token: guest, surfaces: {mcp: {}}}\nvector: false\n";
        var entry = Access()["identities"]!["editor"]!.DeepClone().AsObject();
        var added = new Foxwarm.Models.ChannelDocument(raw).EditIdentity("editor", entry);
        Assert.True(added.IndexOf("guest:") < added.IndexOf("editor:"));
        var annotated = added.Replace("    editor:", "    # editor\n    # laptop\n    editor:");
        Assert.Equal(raw, new Foxwarm.Models.ChannelDocument(annotated).EditIdentity("editor", null));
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
