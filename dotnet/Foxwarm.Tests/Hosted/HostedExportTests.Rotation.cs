using Foxwarm.Hosted;
using Foxwarm.Hosted.Export;
using Foxwarm.Hosted.Import;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Storage;
using Xunit;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class HostedExportRotationTests
{
    [Fact]
    public async Task Mixed_DEK_generations_export_and_reimport_with_continuity_after_source_deletion()
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var fixture = await ImportFixture.BuildAsync(temp.Path);
        const string tenant = "source";
        var kek = HostedTestBackend.Kek;
        var imported = await HostedImportTests.RunAsync(db, fixture.DataRoot, tenant, temp.Path);
        Assert.True(imported.Exit == 0, imported.Report.ToJsonString());
        var id = await db.TenantIdAsync(tenant);
        var op = new OperatorStore(db.OpenApp(db.OperatorConnectionString), kek);
        var versioned = (string)(await op.RotateAsync(tenant, default))["setupToken"]!;
        await op.RotateDekAsync(tenant, default);
        var writer = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id, "rotating"));
        var ring = new HostedKeyRing(writer, kek);
        var keys = ring.OpenOrCreate();
        Assert.NotNull(ring.PreviousRedactionAes);
        using (var cache = PgTextRedactionStore.Open(writer, keys.Derive(InstanceKeys.TextRedactionStorePurpose, 64), 100000,
            generation: ring.Generation, previousAes: ring.PreviousRedactionAes)!) cache.PutKnown("second", "another known original", ["PRIVATE"]);
        await db.ExecuteOwnerAsync($"UPDATE tenant_leases SET state='released' WHERE tenant_id={id}; UPDATE tenants SET state='suspended' WHERE tenant_id={id}");
        var output = new StringWriter();
        var target = Path.Combine(temp.Path, "new");
        await HostedExport.RunAsync(db.OpenApp(), db.OpenOwner(), kek, null, tenant, target, false, null, null, output);
        var token = new FileInstanceCredentials(target).Read(InstanceCredentialName.HttpToken);
        Assert.False(string.IsNullOrWhiteSpace(token));
        Assert.NotEqual(versioned, token);
        Assert.NotEqual(new FileInstanceCredentials(fixture.DataRoot).Read(InstanceCredentialName.HttpToken), token);
        Assert.DoesNotContain(token!, output.ToString());
        Assert.Contains("new file-mode HTTP token", output.ToString());
        Assert.Equal(2, (long)TextRedactionStore.KnownStatistics(target)["readable"]!);
        Assert.Equal(File.ReadAllText(Path.Combine(fixture.DataRoot, "state/mcp-oauth.json")), File.ReadAllText(Path.Combine(target, "state/mcp-oauth.json")));
        var retry = await HostedImportTests.RunAsync(db, target, "duplicate", temp.Path);
        Assert.Equal(HostedImport.Refused, retry.Exit);
        Assert.Contains("already imported", retry.Report.ToJsonString());
        await op.DeleteAsync(tenant, default);
        // The key file survives deletion/recreation of the optional redaction result cache.
        foreach (var suffix in new[] { "", "-wal", "-shm" })
            File.Delete(Path.Combine(target, "state", TextRedactionStore.FileName + suffix));
        using (var standalone = new InstanceSecrets(target))
            Assert.Equal(keys.Derive(InstanceKeys.TextRedactionPlaceholderPurpose), standalone.TextRedactionPlaceholderKey());
        var restored = await HostedImportTests.RunAsync(db, target, "restored", temp.Path);
        Assert.True(restored.Exit == 0, restored.Report.ToJsonString());
        var restoredKeys = new HostedKeyRing(new TenantDb(db.OpenApp(), await db.TenantIdAsync("restored"), 0), kek).OpenRotationReadKeys().Current;
        Assert.Equal(keys.Derive(InstanceKeys.TextRedactionPlaceholderPurpose), restoredKeys.Derive(InstanceKeys.TextRedactionPlaceholderPurpose));
    }
}
