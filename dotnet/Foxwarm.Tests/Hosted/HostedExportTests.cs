using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Export;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Microsoft.Data.Sqlite;
using Xunit;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed partial class HostedExportTests
{
    [Fact]
    public async Task Exported_root_boots_file_Main_and_completes_a_turn_using_its_new_key()
    {
        using var temp = new TempDirectory();
        var fixture = await ImportFixture.BuildAsync(Path.Combine(temp.Path, "source"));
        var grant = new JsonObject
        {
            ["runId"] = "tsr_grant_roundtrip", ["ownerSessionId"] = fixture.SessionId,
            ["skillRunGrant"] = new JsonObject
            {
                ["requester"] = new Foxwarm.Tools.SkillRunRequester("main", "caller").ToJson(),
                ["deadlineAt"] = 1000,
            },
            ["status"] = "waiting", ["updatedAt"] = 10,
        };
        await new Foxwarm.ToolScript.ToolScriptRunStore(fixture.DataRoot).WriteAsync(grant, default);
        var sessionPath = Path.Combine(fixture.DataRoot, $"state/sessions/{fixture.SessionId}.json");
        var session = JsonNode.Parse(await File.ReadAllTextAsync(sessionPath))!.AsObject();
        const string context = "## Review\n\n    keep indentation";
        SessionQuestions.Add(session["meta"]!.AsObject(), "q-0123456789",
            new JsonArray(new JsonObject { ["question"] = "Continue?" }), "ask", false, context, 2);
        await File.WriteAllTextAsync(sessionPath, session.ToJsonString());
        var sourceAgents = new AgentCatalog(fixture.DataRoot, Path.Combine(fixture.DataRoot, "agents"), canonicalLayout: true);
        await sourceAgents.CreateAsync("scripted", displayName: "Writer", description: "Draft release notes", rules: new JsonObject
        {
            ["script"] = "return [{'id':'restricted', 'action':'deny'}]",
        });
        var large = new byte[PgAgentFileStore.InlineBytes + 81];
        new Random(12).NextBytes(large);
        await File.WriteAllBytesAsync(Path.Combine(fixture.DataRoot, "agents/main/docs/large"), large);
        var shared = Directory.CreateDirectory(Path.Combine(fixture.DataRoot, "agents/@skills/tmp"));
        await File.WriteAllTextAsync(Path.Combine(shared.FullName, "SKILL.md"), "Shared across Agents.");
        Directory.CreateDirectory(Path.Combine(shared.FullName, "empty"));
        await using var peer = new ScriptedResponsesSequenceServer(1, async (_, stream, _) =>
            await LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream", Encoding.UTF8.GetBytes(
                "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"after-export\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Reply after export.\"}]}]}}\n\n")));
        var modelsPath = Path.Combine(fixture.DataRoot, "state/models.yaml");
        var models = JsonNode.Parse(await File.ReadAllTextAsync(modelsPath))!;
        models["providers"]!["synthetic"]!["baseUrl"] = peer.BaseUri.ToString();
        await File.WriteAllTextAsync(modelsPath, models.ToJsonString());
        const string legacyUrl = "http://127.0.0.1:9";
        // A legacy LLM endpoint without a Vector opt-in survives hosted import.
        await File.WriteAllTextAsync(Path.Combine(fixture.DataRoot, "state/config.yaml"),
            $"sessionAutoTitle: false\nllm: {{ollamaBaseUrl: '{legacyUrl}'}}\n");
        var sourceKey = InstanceKeys.Read(InstanceKeys.DefaultPath(fixture.DataRoot));
        var root = Path.Combine(temp.Path, "standalone");
        const string slug = "offboard";
        string proposalId;
        using (var proposals = new Foxwarm.Proposals.ProposalStore(fixture.DataRoot))
        {
            var run = proposals.StartRun("review", "main", fixture.SessionId);
            var (proposal, _) = proposals.File(new("note", new("main", About: "docs"), "Update the guide", "Reviewed",
                [], null, null, ["msg#1"]), "review", "main", fixture.SessionId, run.Id);
            proposalId = proposal.Id;
            proposals.FinishRun(run.Id, "done", "One proposal", 1);
            proposals.SetReviewedThrough(fixture.SessionId, 1);
            proposals.Ledger([new(fixture.SessionId,"main",1,"hash","fact","text",null,"both",1)]);
            proposals.MarkFacts(["hash"], "promoted", proposalId);
        }
        {
            var server = await PostgresServer.SharedAsync();
            await using var db = await server.CreateDatabaseAsync();
            var kek = InstanceKeys.OpenOrCreate(Path.Combine(temp.Path, "deployment-key"));
            var imported = await HostedImportTests.RunAsync(db, fixture.DataRoot, slug, temp.Path, kek: KeyEncryptionKey.From(kek));
            Assert.True(imported.Exit == 0, imported.Report.ToJsonString());
            var tenantId = await db.TenantIdAsync(slug);
            var tenantDb = new TenantDb(db.OpenApp(), tenantId, 0);
            using var hostedCatalog = new PgSessionCatalog(tenantDb);
            Assert.Equal("Imported reply.", (string?)hostedCatalog.Get(fixture.SessionId)?["lastReplyExcerpt"]);
            using (var proposals = new Foxwarm.Proposals.ProposalStore(new PgProposalDatabase(tenantDb)))
                Assert.Equal(proposalId, Assert.Single(proposals.ByRuns([proposals.LastRun("review", "main")!.Id])).Id);
            var hostedConfig = new PgConfigDocuments(tenantDb);
            var bytes = await hostedConfig.ReadAsync(ConfigDocumentName.Config, default);
            var app = ConfigurationYaml.Parse(ConfigDocumentText.Decode(bytes!), "hosted config");
            Assert.Equal(legacyUrl, (string?)app["llm"]?["ollamaBaseUrl"]);
            Assert.False(app.ContainsKey("vector"));
            await db.ExecuteOwnerAsync($"UPDATE tenants SET state='suspended' WHERE name='{slug}'");
            using var stdout = new StringWriter(); using var stderr = new StringWriter();
            var deployment = Path.Combine(temp.Path, "deployment.yaml");
            await File.WriteAllTextAsync(deployment, "blobs: {backend: postgres}\nhealth: {port: 39001}\n");
            var exit = await HostedCli.RunAsync(["hosted", "export", "--tenant", slug, "--data-root", root, "--journal", "--deployment-config", deployment], stdout, stderr,
                new Dictionary<string,string> { ["FOXWARM_DATABASE_URL"] = db.AppConnectionString, ["FOXWARM_MIGRATE_DATABASE_URL"] = db.OwnerConnectionString, ["FOXWARM_KEK_FILE"] = kek.FilePath });
            Assert.True(exit == 0, stderr.ToString());
            Assert.DoesNotContain(ImportFixture.SecretValue, stdout.ToString());
            Assert.Equal("suspended", await db.ScalarAsync("SELECT state FROM tenants WHERE name=$1", slug));
            File.Delete(kek.FilePath);
        }
        using (var proposals = new Foxwarm.Proposals.ProposalStore(root))
        {
            Assert.Equal("Update the guide", proposals.Get(proposalId)!.Draft.Rule);
            Assert.Equal(1L, proposals.ReviewedThrough(fixture.SessionId));
            Assert.Equal(("promoted", proposalId), Assert.Single(proposals.FactStatesOf("hash")));
            Assert.Equal("done", proposals.LastRun("review", "main")!.Status);
        }
        using (var exportedCatalog = new SessionCatalog(root))
            Assert.Equal("Imported reply.", (string?)exportedCatalog.Get(fixture.SessionId)?["lastReplyExcerpt"]);
        var exportedAgents = new AgentCatalog(root, Path.Combine(root, "agents"), canonicalLayout: true);
        Assert.DoesNotContain("@skills", exportedAgents.List());
        var skills = new Skills(exportedAgents, Path.Combine(root, "skills"));
        Assert.Equal("Shared across Agents.", (await skills.LoadAsync("tmp", "main")).Content);
        Assert.True(Directory.Exists(Path.Combine(root, "agents/@skills/tmp/empty")));
        Assert.Equal(3, exportedAgents.MinimumReaderVersion());
        Assert.True(JsonNode.DeepEquals(grant, await new Foxwarm.ToolScript.ToolScriptRunStore(root).ReadAsync("tsr_grant_roundtrip", default)));
        Assert.False(File.Exists(Path.Combine(root, "state/toolscript-runs/tsr_grant_roundtrip.json")));
        Assert.Equal("Writer", exportedAgents.DisplayName("scripted"));
        Assert.Equal("Draft release notes", exportedAgents.Description("scripted"));
        Assert.Equal("restricted", (string?)exportedAgents.RuleLayers("scripted").Single().PreviewRules[0]?["id"]);
        var key = InstanceKeys.Read(InstanceKeys.DefaultPath(root));
        Assert.NotEqual(sourceKey.KeyId, key.KeyId);
        Assert.NotEqual(sourceKey.Derive(InstanceKeys.SecretStorePurpose), key.Derive(InstanceKeys.SecretStorePurpose));
        Assert.Equal(sourceKey.Derive(InstanceKeys.TextRedactionPlaceholderPurpose), key.Derive(InstanceKeys.TextRedactionPlaceholderPurpose));
        Assert.Equal(1, (long)TextRedactionStore.KnownStatistics(root)["readable"]!);
        using (var secrets = new InstanceSecrets(root)) Assert.Equal(ImportFixture.SecretValue, secrets.Store.Resolve(ImportFixture.SecretName));
        foreach (var name in Enum.GetValues<InstanceCredentialName>()) Assert.Equal(new FileInstanceCredentials(fixture.DataRoot).Read(name), new FileInstanceCredentials(root).Read(name));
        foreach (var path in new[] { $"state/sessions/{fixture.SessionId}.json", $"state/sessions/{fixture.ChildSessionId}.json", "state/timers.json", "state/mcp-oauth.json", "state/nodes.json", "state/toolscript-runs/tsr_1700000000000_0123abcd.json" })
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(fixture.DataRoot, path))), JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(root, path)))), path);
        Assert.Equal(large, await File.ReadAllBytesAsync(Path.Combine(root, "agents/main/docs/large")));
        Assert.Equal(ImportFixture.ImageContent, await File.ReadAllBytesAsync(Path.Combine(root, "state/image-blobs", fixture.ImageKey[..2], fixture.ImageKey)));
        Assert.Equal(ImportFixture.ArtifactContent, await File.ReadAllBytesAsync(Path.Combine(root, "state/artifacts", fixture.ArtifactKey)));
        Assert.Equal(2, Rows(root, "tasks.sqlite", "tasks"));
        Assert.Equal(1, Rows(root, "tasks.sqlite", "task_notes"));
        Assert.Equal(1, Rows(root, "archive-store.sqlite", "archive_direct_effects"));
        Assert.True(Rows(root, "llm-request-journal.sqlite", "llm_journal_requests") > 0);
        Assert.True(Rows(root, "llm-request-journal.sqlite", "llm_usage") > 0);
        var configuration = new ModelConfiguration(HostPaths.ForDataRoot(root, environment: _ => null));
        var http = (await HttpServerSettings.CaptureAsync(configuration, root)) with { BindAddress = "127.0.0.1", Port = 0 };
        await using var main = await MainHost.CreateAsync([], configuration, http);
        await main.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(main.App.Urls.Single()) };
        client.DefaultRequestHeaders.Authorization = new("Bearer", http.Token);
        using var search = await client.GetAsync("api/history/search?query=imported&limit=1");
        Assert.Equal(System.Net.HttpStatusCode.ServiceUnavailable, search.StatusCode);
        Assert.Equal("VECTOR_DISABLED", (string?)(await search.Content.ReadFromJsonAsync<JsonObject>())!["code"]);
        var history = await client.GetFromJsonAsync<JsonObject>($"api/sessions/{fixture.SessionId}/history");
        Assert.Contains("Imported reply.", history!.ToJsonString());
        var owner = await main.Sessions.RequiredAsync(fixture.SessionId);
        var question = Assert.Single(SessionQuestions.Records(owner.Entry.Snapshot().Meta));
        Assert.Equal(context, (string?)question["context"]);
        Assert.Equal(2L, (long?)question["callSeq"]);
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("Continue on the standalone installation."));
        _ = owner.StartProcessing(); // Ingress can already have scheduled the same owner.
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await peer.RequestAt(0).WaitAsync(timeout.Token);
        while (!owner.Entry.Snapshot().History.Materialize().Any(m => m.ToJsonString().Contains("Reply after export.", StringComparison.Ordinal)))
            await Task.Delay(25, timeout.Token);
    }

    [Theory]
    [InlineData("---\n  # retained 🦊\n  llm: &legacy {ollamaBaseUrl: 'http://example.test'}\n...\n")]
    [InlineData("{\"llm\": {\"ollamaBaseUrl\": \"http://example.test\"}}")]
    [InlineData("llm: {ollamaBaseUrl: 'http://example.test'}\nvector: {enabled: true}\n")]
    public void StandaloneConfigPreservesTheLegacyEndpointAndExplicitVectorSettings(string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        var expected = ConfigurationYaml.Parse(text, "config");
        var exported = ExportRun.StandaloneAppConfig(bytes);
        if (expected.ContainsKey("vector")) Assert.Equal(bytes, exported);
        else expected["vector"] = false;
        var actual = ConfigDocumentText.Decode(exported);
        Assert.True(JsonNode.DeepEquals(expected, ConfigurationYaml.Parse(actual, "exported config")));
        if (text.Contains("# retained")) Assert.Contains("# retained 🦊", actual);
    }

    private static long Rows(string root, string file, string table)
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Path.Combine(root,"state",file), Pooling = false, Mode = SqliteOpenMode.ReadOnly }.ToString());
        db.Open();
        using var query = db.CreateCommand();
        query.CommandText = "SELECT COUNT(*) FROM " + table;
        return (long)query.ExecuteScalar()!;
    }

    [Fact]
    public async Task Requires_suspension_and_released_owner_and_never_overwrites_a_destination()
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var root = Path.Combine(temp.Path, "out");
        Task Run() => HostedExport.RunAsync(db.OpenApp(), db.OpenOwner(), HostedTestBackend.Kek, null, PostgresServer.Tenant, root, false, null, null, TextWriter.Null);
        await Assert.ThrowsAsync<HostedBootstrapException>(Run);
        await db.TakeLeaseAsync(await db.TenantIdAsync(), "replica");
        await db.ExecuteOwnerAsync("UPDATE tenants SET state='suspended'");
        await Assert.ThrowsAsync<HostedBootstrapException>(Run);
        Assert.False(Directory.Exists(root));
        await db.ExecuteOwnerAsync("UPDATE tenant_leases SET state='released'");
        Directory.CreateDirectory(root);
        await Assert.ThrowsAsync<HostedBootstrapException>(Run);
        Assert.Empty(Directory.EnumerateFileSystemEntries(root));
    }
}
