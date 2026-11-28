using System.Security.Cryptography;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Storage;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Hosted.Export;

internal sealed partial class ExportRun
{
    internal void WriteSecrets(InstanceKeys? current, bool versioned, byte[]? previousRedactionAes = null)
    {
        if (current == null && Database.Read(tx => tx.Scalar("SELECT foxwarm_tenant_has_encrypted_data()")) is true)
            throw new TenantKeysLockedException("The tenant has encrypted data but no data key.");
        var dest = InstanceKeys.CreateStandalone(InstanceKeys.DefaultPath(root), current);
        var docs = new FileStateDocuments(root);
        if (source.Documents.Open(StateDocumentName.Secrets).ReadText() is { } secrets)
            docs.Open(StateDocumentName.Secrets).ReplaceText(DekRotationCipher.Secrets(secrets, current!, dest));
        // Hosted OAuth may be encrypted after DEK rotation. The native file reader uses private JSON.
        if (Database.Read(tx => tx.Scalar("SELECT text FROM state_documents WHERE name='mcp-oauth'") as string) is { } oauth)
        {
            if (DekRotationCipher.IsSealedOAuth(oauth))
                oauth = DekRotationCipher.OpenOAuth(current ?? throw new TenantKeysLockedException("Missing tenant key for the OAuth grants."), oauth);
            docs.Open(StateDocumentName.McpOAuth).ReplaceText(oauth);
        }
        var sourceCredentials = new PgInstanceCredentials(Database, () => current!);
        var files = new FileInstanceCredentials(root);
        foreach (var name in Enum.GetValues<InstanceCredentialName>())
        {
            if (versioned && name == InstanceCredentialName.HttpToken)
                files.ReadOrCreate(name, () => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)));
            else if (sourceCredentials.Read(name) is { } value) files.ReadOrCreate(name, () => value);
        }
        if (current == null) return;
        var key = dest.Derive(InstanceKeys.TextRedactionStorePurpose, 64);
        using (TextRedactionStore.Open(Path.Combine(State, TextRedactionStore.FileName), key, TextRedactor.DefaultKnownBytes)
            ?? throw new IOException("Cannot initialize the exported redaction cache.")) { }
        using var file = OpenSqlite(TextRedactionStore.FileName);
        using var transaction = file.BeginTransaction();
        using var meta = file.CreateCommand();
        meta.Transaction = transaction;
        meta.CommandText = "INSERT INTO meta(key,value) VALUES($name,$value)";
        meta.Parameters.AddWithValue("$name", RedactionContinuity.MetaKey);
        meta.Parameters.AddWithValue("$value", dest.WrappedRedactionIdentity!);
        meta.ExecuteNonQuery();
        var oldAes = current.Derive(InstanceKeys.TextRedactionStorePurpose, 64)[..32];
        var newAes = key[..32];
        CopyRedaction(true);
        CopyRedaction(false);
        transaction.Commit();

        void CopyRedaction(bool known)
        {
            string name = known ? "known" : "slots";
            using var insert = file.CreateCommand();
            insert.Transaction = transaction;
            insert.CommandText = known ? "INSERT INTO known(id,data,seq) VALUES($id,$data,$stamp)" : "INSERT INTO slots(identity,slot,data,used) VALUES($identity,$id,$data,$stamp)";
            if (!known) insert.Parameters.Add("$identity", SqliteType.Blob);
            insert.Parameters.Add("$id", SqliteType.Blob);
            insert.Parameters.Add("$data", SqliteType.Blob);
            insert.Parameters.Add("$stamp", SqliteType.Integer);
            counts["redaction " + name] = Database.Read(tx =>
            {
                using var select = tx.Command(known ? "SELECT NULL,id,data,seq FROM text_redaction_known" : "SELECT identity,slot,data,used FROM text_redaction_slots");
                using var rows = select.ExecuteReader();
                long copied = 0;
                while (rows.Read())
                {
                    var identity = known ? [] : (byte[])rows[0];
                    var id = (byte[])rows[1];
                    var data = (byte[])rows[2];
                    byte[] encrypted;
                    try { encrypted = TextRedactionRecordStore.Reseal(oldAes, newAes, known, identity, id, data); }
                    catch (InvalidDataException) when (previousRedactionAes != null)
                    {
                        encrypted = TextRedactionRecordStore.Reseal(previousRedactionAes, newAes, known, identity, id, data);
                    }
                    if (!known) insert.Parameters["$identity"].Value = identity;
                    insert.Parameters["$id"].Value = id;
                    insert.Parameters["$data"].Value = encrypted;
                    insert.Parameters["$stamp"].Value = rows.GetInt64(3);
                    insert.ExecuteNonQuery();
                    copied++;
                }
                return copied;
            });
        }
    }
}
