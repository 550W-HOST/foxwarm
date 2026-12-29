using System.Security.Cryptography;
using Foxwarm.Models;
using Foxwarm.Channels.WebUi;
using Foxwarm.Secrets;

namespace Foxwarm.Hosted.Postgres;

internal sealed partial class HostedKeyRing
{
    private const string PreviousPurpose = "rotation-previous-key";
    internal long Generation { get; private set; }
    internal byte[]? PreviousRedactionAes { get; private set; }

    private static InstanceKeys RestoreIdentity(PgTx tx, InstanceKeys keys) =>
        tx.Scalar("SELECT value FROM text_redaction_meta WHERE key=$1", RedactionContinuity.MetaKey)
            is byte[] envelope
            ? RedactionContinuity.Apply(keys, envelope)
            : keys;

    internal (
        InstanceKeys Current,
        byte[]? PreviousRedactionAes,
        byte[]? OriginFingerprint
    ) OpenRotationReadKeys()
    {
        return database.Read(
            tx =>
            {
                var keys =
                    OpenExisting()
                    ?? throw new TenantKeysLockedException("The tenant has no data key.");
                return (
                    RestoreIdentity(tx, keys),
                    ReadPrevious(tx, keys),
                    tx.Scalar(
                        "SELECT origin_fingerprint FROM tenant_keys WHERE key_id=$1",
                        keys.KeyId
                    ) as byte[]
                );
            },
            snapshot: true
        );
    }

    private static byte[]? ReadPrevious(PgTx tx, InstanceKeys keys)
    {
        if (
            tx.Scalar("SELECT previous_dek FROM tenant_keys WHERE key_id=$1", keys.KeyId)
            is not byte[] wrapped
        )
            return null;
        var master = DekRotationCipher.Unwrap(keys, PreviousPurpose, wrapped);
        try
        {
            return InstanceKeys
                .FromKey("previous", master, keys.FilePath)
                .Derive(InstanceKeys.TextRedactionStorePurpose, 64)[..32];
        }
        finally
        {
            CryptographicOperations.ZeroMemory(master);
        }
    }

    // Called once before this owner's stores and caches can read or write tenant data.
    private InstanceKeys InitializeRotation(InstanceKeys master)
    {
        var (keys, generation, previousKey) = database.Write(tx =>
        {
            var keys = RestoreIdentity(tx, master);
            long requested = (long)
                tx.Scalar("SELECT dek_request FROM tenants WHERE tenant_id=$1", tx.TenantId)!;
            long generation = (long)
                tx.Scalar(
                    "SELECT generation FROM tenant_keys WHERE key_id=$1 FOR UPDATE",
                    keys.KeyId
                )!;
            if (requested == generation)
                return (keys, generation, ReadPrevious(tx, keys));
            var next = InstanceKeys.FromKey(
                InstanceKeys.NewKeyId(),
                RandomNumberGenerator.GetBytes(32),
                Locator
            );
            var stable = RedactionContinuity.Wrap(keys, next);
            var old = keys.ExportForWrapping();
            byte[] retained;
            try
            {
                retained = DekRotationCipher.Wrap(next, PreviousPurpose, old);
            }
            finally
            {
                CryptographicOperations.ZeroMemory(old);
            }
            if (
                tx.Scalar("SELECT text FROM state_documents WHERE name='secrets'") is string secrets
            )
                ReplaceDocument(tx, "secrets", DekRotationCipher.Secrets(secrets, keys, next));
            if (
                tx.Scalar("SELECT text FROM state_documents WHERE name='mcp-oauth'") is string oauth
            )
                ReplaceDocument(
                    tx,
                    "mcp-oauth",
                    DekRotationCipher.SealOAuth(
                        next,
                        DekRotationCipher.IsSealedOAuth(oauth)
                            ? DekRotationCipher.OpenOAuth(keys, oauth)
                            : oauth
                    )
                );
            if (tx.Scalar("SELECT text FROM state_documents WHERE name='web-push'") is string push)
                ReplaceDocument(tx, "web-push", WebPushStore.Rotate(push, keys, next));
            Accounts.TenantConnections.Rotate(tx, keys, next);
            RotateCredentials(tx, keys, next);
            var material = next.ExportForWrapping();
            var (nonce, wrapped) = current.Wrap(tx.TenantId, next.KeyId, material);
            CryptographicOperations.ZeroMemory(material);
            tx.Execute(
                """
                UPDATE tenant_keys SET key_id=$1,kek_id=$2,nonce=$3,wrapped=$4,generation=$5,previous_dek=$6,
                    origin_fingerprint=coalesce(origin_fingerprint,CASE WHEN NOT EXISTS (
                        SELECT 1 FROM tenants WHERE tenant_id=tenant_keys.tenant_id AND import_fingerprint IS NOT NULL
                    ) THEN $7::bytea END)
                """,
                next.KeyId,
                current.KeyId,
                nonce,
                wrapped,
                requested,
                retained,
                keys.Derive("hosted-import-identity")
            );
            tx.Execute(
                "INSERT INTO text_redaction_meta(key,value) VALUES($1,$2) ON CONFLICT(tenant_id,key) DO UPDATE SET value=excluded.value",
                RedactionContinuity.MetaKey,
                stable
            );
            return (
                RedactionContinuity.Apply(next, stable),
                requested,
                keys.Derive(InstanceKeys.TextRedactionStorePurpose, 64)[..32]
            );
        });
        Generation = generation;
        PreviousRedactionAes = previousKey;
        return keys;
    }

    private static void ReplaceDocument(PgTx tx, string name, string text) =>
        tx.Execute(
            "UPDATE state_documents SET text=$2,generation=generation+1,updated_at=now() WHERE name=$1",
            name,
            text
        );

    private static void RotateCredentials(PgTx tx, InstanceKeys old, InstanceKeys next)
    {
        List<(string, byte[])> values = [];
        using (var cmd = tx.Command("SELECT name,nonce || value FROM instance_credentials"))
        using (var rows = cmd.ExecuteReader())
            while (rows.Read())
                values.Add((rows.GetString(0), (byte[])rows[1]));
        foreach (var (name, record) in values)
        {
            var aad = PgInstanceCredentials.Aad(name);
            var plain = DekRotationCipher.Open(
                old.Derive(PgInstanceCredentials.Purpose),
                record,
                aad
            );
            try
            {
                var sealedValue = DekRotationCipher.Seal(
                    next.Derive(PgInstanceCredentials.Purpose),
                    plain,
                    aad
                );
                tx.Execute(
                    "UPDATE instance_credentials SET nonce=$2,value=$3 WHERE name=$1",
                    name,
                    sealedValue[..12],
                    sealedValue[12..]
                );
            }
            finally
            {
                CryptographicOperations.ZeroMemory(plain);
            }
        }
    }

    // The writer and this job both update generation with the ciphertext in one statement.
    // The final transaction cannot miss old writes: only this epoch can write and it uses
    // the new key; a superseded worker cannot pass the lease fence on the next batch.
    internal bool RotateBatch(int limit = 64)
    {
        if (PreviousRedactionAes is not { } old)
            return false;
        var aes = OpenOrCreate().Derive(InstanceKeys.TextRedactionStorePurpose, 64)[..32];
        return database.Write(tx =>
        {
            foreach (var known in new[] { false, true })
            {
                var table = known ? "text_redaction_known" : "text_redaction_slots";
                var ids = known ? "''::bytea,id" : "identity,slot";
                List<(byte[], byte[], byte[])> pending = [];
                using (
                    var cmd = tx.Command(
                        $"SELECT {ids},data FROM {table} WHERE dek_generation<>$1 LIMIT $2 FOR UPDATE",
                        Generation,
                        limit
                    )
                )
                using (var rows = cmd.ExecuteReader())
                    while (rows.Read())
                        pending.Add(((byte[])rows[0], (byte[])rows[1], (byte[])rows[2]));
                foreach (var (identity, id, data) in pending)
                {
                    var resealed = TextRedactionRecordStore.Reseal(
                        old,
                        aes,
                        known,
                        identity,
                        id,
                        data
                    );
                    if (known)
                        tx.Execute(
                            "UPDATE text_redaction_known SET data=$1,dek_generation=$2 WHERE id=$3",
                            resealed,
                            Generation,
                            id
                        );
                    else
                        tx.Execute(
                            "UPDATE text_redaction_slots SET data=$1,dek_generation=$2 WHERE identity=$3 AND slot=$4",
                            resealed,
                            Generation,
                            identity,
                            id
                        );
                }
                if (pending.Count != 0)
                    return true;
            }
            tx.Execute(
                "UPDATE tenant_keys SET previous_dek=NULL WHERE generation=$1 AND previous_dek IS NOT NULL",
                Generation
            );
            tx.Scalar("SELECT foxwarm_finish_dek_rotation($1)", Generation);
            return false;
        });
    }
}
