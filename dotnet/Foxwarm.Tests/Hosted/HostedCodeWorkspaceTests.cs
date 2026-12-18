using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Microsoft.AspNetCore.Http;
using static Foxwarm.Tests.Hosted.HostedAgentStoreTests;

namespace Foxwarm.Tests.Hosted;

// The per-Node Code workspaces of a runtime without master, in the tenant's PostgreSQL state.
[Trait("Backend", "postgres")]
public sealed class HostedCodeWorkspaceTests
{
    private const string Node = "fixture/target";

    private static CodeWorkbench Workbench(StoreFixture f) =>
        new(f.Manager, new PublicWebAddress("http://127.0.0.1:0", PathString.Empty, "/", false), true);

    private static string Bootstrap(CodeWorkbench code, string query)
    {
        var context = new DefaultHttpContext();
        context.Request.Path = CodeWorkbench.RoutePath;
        context.Request.QueryString = new QueryString(query);
        return WebUtility.HtmlDecode(code.Bootstrap(context));
    }

    private static string Q(string value) => Uri.EscapeDataString(value);

    [Fact]
    public async Task Bootstrap_seeds_and_backfills_the_tenant_document_and_refuses_master()
    {
        await using var f = await StoreFixture.Create(store: true);
        var code = Workbench(f);
        var document = new CodeWorkspaceDocument(f.Storage!.Documents.Open(StateDocumentName.CodeWorkspaces));
        var roots = code.Roots();
        Assert.Empty(roots["roots"]!.AsObject());
        Assert.Null(roots["configFiles"]);

        var folder = "foxwarm://node+" + Q(Node) + "/work";
        var html = Bootstrap(code, $"?nodeId={Q(Node)}&embedded=true&initialFolderUri={Q(folder)}");
        // The workspace is the document entry; its name is decoded once by the URI readers.
        Assert.Contains("\"authority\":\"workspace\",\"path\":\"/node-fixture%252Ftarget.code-workspace\"", html);
        var seeded = JsonNode.Parse(document.Read(Node)!.Text)!;
        Assert.Equal(folder, (string?)seeded["folders"]![0]!["uri"]);
        Assert.False((bool)seeded["settings"]!["redhat.telemetry.enabled"]!);

        // An existing workspace keeps its folders, and an unchanged one isn't rewritten.
        var before = document.Read(Node)!;
        Bootstrap(code, $"?nodeId={Q(Node)}&embedded=true&initialFolderUri={Q("foxwarm://node+" + Q(Node) + "/other")}");
        Assert.Equal(before, document.Read(Node));

        // Privacy defaults are backfilled without touching folders or explicit settings.
        document.Update(Node, _ => "{\"folders\":[{\"uri\":\"" + folder + "\"}],\"settings\":{\"yaml.schemaStore.enable\":true}}");
        Bootstrap(code, $"?nodeId={Q(Node)}");
        var backfilled = JsonNode.Parse(document.Read(Node)!.Text)!;
        Assert.Equal(folder, (string?)backfilled["folders"]![0]!["uri"]);
        Assert.True((bool)backfilled["settings"]!["yaml.schemaStore.enable"]!);
        Assert.False((bool)backfilled["settings"]!["yaml.extension.recommendations"]!);

        // A malformed workspace is kept for Code to report.
        document.Update(Node, _ => "{ not json");
        Bootstrap(code, $"?nodeId={Q(Node)}");
        Assert.Equal("{ not json", document.Read(Node)!.Text);

        // A Node-less launch creates an empty workspace for that Node.
        Bootstrap(code, "?nodeId=" + Q("fixture/second"));
        Assert.Empty(JsonNode.Parse(document.Read("fixture/second")!.Text)!["folders"]!.AsArray());

        var refused = Assert.Throws<CodeServiceException>(() => Bootstrap(code, "?nodeId=master"));
        Assert.Equal("UnsupportedNode", refused.Code);
        Assert.Equal(RuntimeCapabilities.MasterUnavailable().Message, refused.Message);
        Assert.Throws<CodeServiceException>(() => Bootstrap(code, "?folderUri=" + Q("foxwarm://node+master/")));
        Assert.Null(document.Read("master"));
        // Nothing of the workbench is a file of the runtime.
        Assert.False(Directory.Exists(Path.Combine(f.Inner.Data, "state", "vscode-web")));
    }

    [Fact]
    public async Task Agent_files_launch_when_the_tenant_has_no_Nodes()
    {
        await using var f = await StoreFixture.Create(store: true, extraApp: new() { ["nodeProviders"] = new JsonObject() });
        Assert.Empty(await f.Manager.NodeSummariesAsync());
        var folder = "foxwarm://agent-files/main";
        var html = Bootstrap(Workbench(f), "?agentFiles=true&initialFolderUri=" + Q(folder));
        Assert.Contains("\"authority\":\"workspace\",\"path\":\"/agent-files.code-workspace\"", html);
        var document = new CodeWorkspaceDocument(f.Storage!.Documents.Open(StateDocumentName.CodeWorkspaces));
        var workspace = JsonNode.Parse(document.Read(CodeWorkspaceDocument.AgentFilesKey)!.Text)!;
        Assert.Equal(folder, (string?)workspace["folders"]![0]!["uri"]);
        Assert.Null(document.Read("master"));
    }

    [Fact]
    public async Task Shared_skills_have_an_installation_folder_with_its_own_rename_boundary()
    {
        await using var f = await StoreFixture.Create(store: true);
        await f.Manager.CreateAgentAsync("skills", createMainSession: false);
        CodeAgentFiles At(string path) => CodeAgentFiles.Resolve(f.Store, path);
        Task Rename(string path, string to) => At(path).MutateAsync("rename", new() { ["newPath"] = to }, default);
        var folder = At("/@skills");
        Assert.False((bool)(await f.Manager.AgentSkillsAsync("skills"))["shared"]!["exists"]!);
        await folder.MutateAsync("create-directory", new(), default);
        Assert.True((bool)(await f.Manager.AgentSkillsAsync("skills"))["shared"]!["exists"]!);
        Assert.Contains(At("/").List()["entries"]!.AsArray(), entry => (string?)entry!["name"] == "@skills");
        await At("/@skills/guide").MutateAsync("create-directory", new(), default);
        var context = new DefaultHttpContext();
        context.Request.Body = new MemoryStream("Shared guide"u8.ToArray());
        await At("/@skills/guide/SKILL.md").WriteAsync(context, create: true, overwrite: false);
        await Rename("/@skills/guide", "/@skills/help");
        const string file = "/@skills/help/SKILL.md";
        Assert.Equal("Shared guide", (await f.Manager.SkillCatalog.LoadAsync("help", "skills")).Content);
        var catalog = await f.Manager.AgentSkillsAsync("skills");
        var skill = catalog["skills"]!.AsArray().Single(row => (string?)row!["name"] == "help");
        Assert.Equal("/skills/skills", (string?)catalog["local"]!["path"]);
        Assert.Equal("/skills", (string?)catalog["local"]!["workspace"]!["path"]);
        Assert.Equal("/@skills", (string?)catalog["shared"]!["path"]);
        Assert.Equal(file, (string?)skill!["target"]!["path"]);
        Assert.True((bool)skill["target"]!["workspace"]!["agentFiles"]!);
        Assert.Equal("/@skills", (string?)skill["target"]!["workspace"]!["path"]);
        await Assert.ThrowsAsync<CodeServiceException>(() => Rename(file, "/skills/guide.md"));
        await Assert.ThrowsAsync<CodeServiceException>(() => Rename(file, "/00_SYSTEM.local.md"));
        await Assert.ThrowsAsync<CodeServiceException>(() => Rename("/00_SYSTEM.local.md", file));
        await Assert.ThrowsAsync<CodeServiceException>(() => Rename(file, "/@skills"));
        await Assert.ThrowsAsync<CodeServiceException>(() => folder.MutateAsync("delete", new() { ["recursive"] = true }, default));
        Assert.Throws<AgentFilePathException>(() => At("/@skills/../main"));
        Assert.Throws<FileNotFoundException>(() => At("/@skills-other/guide"));
        await At("/@skills/help").MutateAsync("delete", new() { ["recursive"] = true }, default);
        Assert.Empty(folder.List()["entries"]!.AsArray());
    }

    [Fact]
    public async Task Concurrent_entry_writes_keep_every_Node_and_advance_their_times()
    {
        await using var f = await StoreFixture.Create(store: true);
        var document = new CodeWorkspaceDocument(f.Storage!.Documents.Open(StateDocumentName.CodeWorkspaces));
        var nodes = Enumerable.Range(0, 8).Select(index => "fixture/n" + index).ToArray();
        await Task.WhenAll(
            nodes.SelectMany(node => Enumerable.Range(0, 3).Select(round => Task.Run(() =>
                document.Update(node, _ => $"{{\"folders\":[],\"round\":{round}}}"))))
        );
        var entries = document.All();
        Assert.Equal(nodes.Order(), entries.Keys.Order());
        Assert.All(entries.Values, entry => Assert.StartsWith("{\"folders\":[],\"round\":", entry.Text));
        var first = entries[nodes[0]];
        var next = document.Update(nodes[0], _ => "{\"folders\":[]}")!;
        Assert.True(next.MTime > first.MTime);
        Assert.Equal(first.CTime, next.CTime);
        // One entry's replacement never changes another's text.
        Assert.Equal(entries[nodes[1]], document.Read(nodes[1]));
    }

    [Fact]
    public void Entry_names_are_the_file_names_of_file_mode_and_nothing_else()
    {
        Assert.Equal("node-sandbox%2Fbox.code-workspace", CodeWorkspaceDocument.Name("sandbox/box"));
        Assert.Equal("sandbox/box", CodeWorkspaceDocument.KeyOf("node-sandbox%2Fbox.code-workspace"));
        Assert.Equal(CodeWorkspaceDocument.AgentFilesKey, CodeWorkspaceDocument.KeyOf(CodeWorkspaceDocument.AgentFilesName));
        Assert.Equal("worker", CodeWorkspaceDocument.KeyOf("node-worker.code-workspace"));
        foreach (var name in new[] { "foxwarm.code-workspace", "node-.code-workspace", "node-a/b.code-workspace", "node-sandbox%2fbox.code-workspace", "node-..%2F..%2Fx.code-workspace", "node-worker.code-workspace.migrated", "../node-worker.code-workspace" })
            Assert.Null(CodeWorkspaceDocument.KeyOf(name));
    }
}
