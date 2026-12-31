using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;
using Foxwarm.Storage;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedExportTests
{
    // File mode's per-Node workspace files become entries of the tenant document on import, and
    // each entry becomes that file again on export, byte for byte.
    [Fact]
    public async Task Code_workspaces_move_between_files_and_the_tenant_document()
    {
        using var temp = new TempDirectory();
        var fixture = await ImportFixture.BuildAsync(Path.Combine(temp.Path, "source"));
        var workspaces = Path.Combine(fixture.DataRoot, "state", "vscode-web");
        Directory.CreateDirectory(workspaces);
        const string remote = "{\n  // Code keeps comments.\n  \"folders\": [{\"uri\": \"foxwarm://node+sandbox%2Fbox/work\"}]\n}\n";
        const string agents = "{\"folders\":[{\"uri\":\"foxwarm://agent-files/main\"}]}";
        await File.WriteAllTextAsync(Path.Combine(workspaces, "agent-files.code-workspace"), agents);
        const string resident = "{\"folders\":[],\"settings\":{\"files.autoSave\":\"off\"}}";
        await File.WriteAllTextAsync(Path.Combine(workspaces, "node-sandbox%2Fbox.code-workspace"), remote);
        await File.WriteAllTextAsync(Path.Combine(workspaces, "node-worker.code-workspace"), resident);
        await File.WriteAllTextAsync(Path.Combine(workspaces, "foxwarm.code-workspace"), "{\"folders\":[]}");
        await File.WriteAllTextAsync(Path.Combine(workspaces, "node-old.code-workspace.migrated"), "{}");
        const string slug = "workspaces";
        var root = Path.Combine(temp.Path, "standalone");
        var server = await PostgresServer.SharedAsync();
        await using var db = await server.CreateDatabaseAsync();
        var kek = InstanceKeys.OpenOrCreate(Path.Combine(temp.Path, "deployment-key"));
        var imported = await HostedImportTests.RunAsync(db, fixture.DataRoot, slug, temp.Path, kek: KeyEncryptionKey.From(kek));
        Assert.True(imported.Exit == 0, imported.Report.ToJsonString());
        Assert.Contains(imported.Report["notImported"]!.AsArray(), item => item!["what"]!.ToString().Contains("foxwarm.code-workspace"));
        var tenant = new TenantDb(db.OpenApp(), await db.TenantIdAsync(slug), 0);
        var document = new CodeWorkspaceDocument(new PgStateDocuments(tenant).Open(StateDocumentName.CodeWorkspaces));
        var entries = document.All();
        Assert.Equal(["@agent", "sandbox/box", "worker"], entries.Keys.Order(StringComparer.Ordinal));
        Assert.Equal(agents, entries["@agent"].Text);
        Assert.Equal(remote, entries["sandbox/box"].Text);
        Assert.Equal(resident, entries["worker"].Text);

        // A hosted runtime's edit, then offboarding.
        var tenantLease = await db.TakeLeaseAsync(await db.TenantIdAsync(slug));
        var owner = new TenantDb(db.OpenApp(), await db.TenantIdAsync(slug), tenantLease);
        new PgStateDocuments(owner).Open(StateDocumentName.WebPush).ReplaceText("installation-bound");
        const string edited = "{\"folders\":[{\"uri\":\"foxwarm://node+sandbox%2Fnew/\"}]}";
        new CodeWorkspaceDocument(new PgStateDocuments(owner).Open(StateDocumentName.CodeWorkspaces)).Update("sandbox/new", _ => edited);
        await db.ExecuteOwnerAsync($"UPDATE tenant_leases SET state='released',owner_replica=NULL WHERE tenant_id=(SELECT tenant_id FROM tenants WHERE name='{slug}')");
        await db.ExecuteOwnerAsync($"UPDATE tenants SET state='suspended' WHERE name='{slug}'");
        using var stdout = new StringWriter();
        using var stderr = new StringWriter();
        var deployment = Path.Combine(temp.Path, "deployment.yaml");
        await File.WriteAllTextAsync(deployment, "blobs: {backend: postgres}\nhealth: {port: 39001}\n");
        var exit = await HostedCli.RunAsync(["hosted", "export", "--tenant", slug, "--data-root", root, "--deployment-config", deployment], stdout, stderr,
            new Dictionary<string, string> { ["FOXWARM_DATABASE_URL"] = db.AppConnectionString, ["FOXWARM_MIGRATE_DATABASE_URL"] = db.OwnerConnectionString, ["FOXWARM_KEK_FILE"] = kek.FilePath });
        Assert.True(exit == 0, stderr.ToString());
        var exported = Path.Combine(root, "state", "vscode-web");
        Assert.Equal(remote, await File.ReadAllTextAsync(Path.Combine(exported, "node-sandbox%2Fbox.code-workspace")));
        Assert.Equal(resident, await File.ReadAllTextAsync(Path.Combine(exported, "node-worker.code-workspace")));
        Assert.Equal(edited, await File.ReadAllTextAsync(Path.Combine(exported, "node-sandbox%2Fnew.code-workspace")));
        Assert.Equal(agents, await File.ReadAllTextAsync(Path.Combine(exported, "agent-files.code-workspace")));
        Assert.Equal(4, Directory.GetFiles(exported).Length);
        Assert.False(File.Exists(Path.Combine(root, "state", "code-workspaces.json")));
        Assert.False(File.Exists(Path.Combine(root, "state", "web-push.bin")));
    }
}
