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
    public async Task Native_exports_before_and_after_DEK_rotation_share_one_live_import_claim()
    {
        using var temp = new TempDirectory();
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        const string slug = "native";
        var kek = HostedTestBackend.Kek;
        var op = new OperatorStore(db.OpenApp(db.OperatorConnectionString), kek);
        await op.CreateAsync(slug, "hosted", new("native.example.test"), default);
        var id = await db.TenantIdAsync(slug);
        var before = Path.Combine(temp.Path, "before");
        var after = Path.Combine(temp.Path, "after");

        async Task Export(string path)
        {
            await op.SuspendAsync(slug, default);
            await HostedExport.RunAsync(db.OpenApp(), db.OpenOwner(), kek, null, slug, path, false, null, null, TextWriter.Null);
        }

        await Export(before);
        var first = await HostedImportTests.RunAsync(db, before, "first-copy", temp.Path);
        Assert.True(first.Exit == HostedImport.Imported, first.Report.ToJsonString());

        await op.ResumeAsync(slug, default);
        await op.RotateDekAsync(slug, default);
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id, "rotation-owner"));
        var ring = new HostedKeyRing(tenant, kek);
        _ = ring.OpenOrCreate();
        Assert.False(ring.RotateBatch()); // No cache rows: the rotation is complete.
        await db.ExecuteOwnerAsync($"UPDATE tenant_leases SET state='released',owner_replica=NULL WHERE tenant_id={id}");
        await Export(after);
        Assert.Equal(InstanceKeys.Read(InstanceKeys.DefaultPath(before)).ImportFingerprint,
            InstanceKeys.Read(InstanceKeys.DefaultPath(after)).ImportFingerprint);
        var second = await HostedImportTests.RunAsync(db, after, "second-copy", temp.Path);
        Assert.Equal(HostedImport.Refused, second.Exit);
        Assert.Contains(second.Report["refusals"]!.AsArray(), reason =>
            ((string?)reason)?.Contains("already imported into tenant 'first-copy'", StringComparison.Ordinal) == true);
    }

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
