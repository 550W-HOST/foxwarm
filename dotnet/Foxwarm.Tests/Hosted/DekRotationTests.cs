using System.Security.Cryptography;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;
using Foxwarm.Storage;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class DekRotationTests
{
    [Fact]
    public async Task NativeOriginSurvivesMultipleRotationsWithoutClaimingAnImport()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var kek = HostedTestBackend.Kek;
        async Task<HostedKeyRing> TakeOver(string boot) =>
            new(new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id, boot)), kek);
        var initial = await TakeOver("first");
        var fingerprint = initial.OpenOrCreate().Derive("hosted-import-identity");
        Assert.Null(initial.OpenRotationReadKeys().OriginFingerprint);
        await using var op = new PgDatabase(db.OperatorConnectionString, "operator");
        var store = new OperatorStore(op, kek);
        foreach (var boot in new[] { "second", "third" })
        {
            await store.RotateDekAsync(PostgresServer.Tenant, default);
            var serving = await TakeOver(boot);
            Assert.NotEqual(fingerprint, serving.OpenOrCreate().Derive("hosted-import-identity"));
            Assert.False(serving.RotateBatch());
            Assert.Equal(fingerprint, serving.OpenRotationReadKeys().OriginFingerprint);
            Assert.Null(
                await db.ScalarAsync(
                    "SELECT import_fingerprint FROM tenants WHERE tenant_id=$1",
                    id
                )
            );
        }
    }

    [Fact]
    public async Task FencedCryptoMaintenanceNeverWaitsForTheOperatorTenantRowLock()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var tenant = new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id));
        var ring = new HostedKeyRing(tenant, HostedTestBackend.Kek);
        ring.OpenOrCreate();
        await using var op = new PgDatabase(db.OperatorConnectionString, "operator");
        async Task WhileOperatorHoldsTenant(Action runtime) =>
            await op.ClusterAsync(
                async (tx, ct) =>
                {
                    await tx.ExecuteAsync(
                        "SELECT 1 FROM tenants WHERE tenant_id=$1 FOR UPDATE",
                        ct,
                        id
                    );
                    await Task.Run(runtime).WaitAsync(TimeSpan.FromSeconds(5));
                    return true;
                },
                default
            );
        await WhileOperatorHoldsTenant(() =>
            new PgStateDocuments(tenant, ring.OpenOrCreate)
                .Open(StateDocumentName.McpOAuth)
                .ReplaceText("{}")
        );
        var store = new OperatorStore(op, HostedTestBackend.Kek);
        await store.RotateDekAsync(PostgresServer.Tenant, default);
        var successor = new HostedKeyRing(
            new TenantDb(db.OpenApp(), id, await db.TakeLeaseAsync(id, "next")),
            HostedTestBackend.Kek
        );
        successor.OpenOrCreate();
        await WhileOperatorHoldsTenant(() => Assert.False(successor.RotateBatch()));
        Assert.Null(
            await db.ScalarAsync("SELECT dek_due_at FROM tenant_leases WHERE tenant_id=$1", id)
        );
    }

    [Fact]
    public async Task TakeoverReadsMixedRowsAndFinishesReencryption()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var app = db.OpenApp();
        var tenant = new TenantDb(app, id, await db.TakeLeaseAsync(id));
        var kek = HostedTestBackend.Kek;
        var ring = new HostedKeyRing(tenant, kek);
        var before = ring.OpenOrCreate();
        var docs = new PgStateDocuments(tenant, ring.OpenOrCreate);
        var secrets = new SecretStore(docs.Open(StateDocumentName.Secrets), ring.OpenOrCreate);
        secrets.Set("test", "old");
        secrets.Set("test", "new");
        tenant.Write(tx =>
            tx.Execute("INSERT INTO state_documents(name,text) VALUES('mcp-oauth','legacy grant')")
        );
        var credentials = new PgInstanceCredentials(tenant, ring.OpenOrCreate);
        foreach (var n in Enum.GetValues<InstanceCredentialName>())
            credentials.ReadOrCreate(n, () => n.ToString());
        using (
            var cache = PgTextRedactionStore.Open(
                tenant,
                before.Derive(InstanceKeys.TextRedactionStorePurpose, 64),
                100000
            )!
        )
        {
            cache.PutKnown("first", "alpha", ["tag"]);
            cache.PutKnown("second", "beta", ["tag"]);
        }
        var snapshot = tenant.Read(tx =>
            (
                (byte[])tx.Scalar("SELECT nonce FROM tenant_keys")!,
                (byte[])tx.Scalar("SELECT wrapped FROM tenant_keys")!,
                (string)tx.Scalar("SELECT text FROM state_documents WHERE name='secrets'")!
            )
        );
        await using var op = new PgDatabase(db.OperatorConnectionString, "test-operator");
        var store = new OperatorStore(op, kek);
        Assert.Equal(
            "requested",
            (string?)(await store.RotateDekAsync(PostgresServer.Tenant, default))["dekRotation"]
        );
        var next = new TenantDb(app, id, await db.TakeLeaseAsync(id, "next"));
        var rotating = new HostedKeyRing(next, kek);
        var after = rotating.OpenOrCreate();
        Assert.NotEqual(before.KeyId, after.KeyId);
        Assert.Equal(
            before.Derive(InstanceKeys.TextRedactionPlaceholderPurpose),
            after.Derive(InstanceKeys.TextRedactionPlaceholderPurpose)
        );
        Assert.True(rotating.RotateBatch(1));
        var final = new TenantDb(app, id, await db.TakeLeaseAsync(id, "final"));
        Assert.Throws<TenantFencedException>(() => rotating.RotateBatch());
        // A concurrent KEK rollout rewraps the current DEK and its protected previous key travels with it.
        var replacement = KeyEncryptionKey.From(
            InstanceKeys.FromKey("other", RandomNumberGenerator.GetBytes(32), "test")
        );
        var restarted = new HostedKeyRing(final, replacement, kek);
        restarted.OpenOrCreate();
        using var mixed = PgTextRedactionStore.Open(
            final,
            after.Derive(InstanceKeys.TextRedactionStorePurpose, 64),
            100000,
            generation: restarted.Generation,
            previousAes: restarted.PreviousRedactionAes
        )!;
        Assert.Equal(2, mixed.ReadKnown().Count);
        mixed.PutKnown("third", "gamma", []);
        mixed.Flush();
        while (restarted.RotateBatch(1)) { }
        Assert.Null(await db.ScalarAsync("SELECT previous_dek FROM tenant_keys"));
        Assert.Equal(
            0L,
            await db.ScalarAsync(
                "SELECT count(*) FROM text_redaction_known WHERE dek_generation<>1"
            )
        );
        var opened = new HostedKeyRing(final, replacement);
        var current = opened.OpenOrCreate();
        var restoredDocs = new PgStateDocuments(final, opened.OpenOrCreate);
        Assert.Equal("legacy grant", restoredDocs.Open(StateDocumentName.McpOAuth).ReadText());
        var newSecrets = new SecretStore(
            restoredDocs.Open(StateDocumentName.Secrets),
            opened.OpenOrCreate
        );
        Assert.Equal("new", newSecrets.Resolve("test"));
        Assert.Contains(("test", "old"), newSecrets.RedactionValues());
        foreach (var n in Enum.GetValues<InstanceCredentialName>())
            Assert.Equal(
                n.ToString(),
                new PgInstanceCredentials(final, opened.OpenOrCreate).Read(n)
            );
        Assert.Equal(
            "complete",
            (string?)(await store.ReadAsync(PostgresServer.Tenant, default))!["dekRotation"]
        );
        var historical = InstanceKeys.FromKey(
            before.KeyId,
            kek.Unwrap(id, before.KeyId, snapshot.Item1, snapshot.Item2)!,
            "backup"
        );
        Assert.Contains(
            current.KeyId,
            DekRotationCipher.Secrets(snapshot.Item3, historical, current)
        );
        Assert.ThrowsAny<Exception>(() =>
            DekRotationCipher.Secrets(snapshot.Item3, current, before)
        );
    }
}
