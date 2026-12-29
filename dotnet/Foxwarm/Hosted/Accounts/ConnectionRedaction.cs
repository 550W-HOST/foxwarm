using System.Text;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;

namespace Foxwarm.Hosted.Accounts;

// A dispatched bearer can outlive its grant (refresh, removal) or the serving process.
// These expiring entries have a separate encryption purpose, no refresh token, and are
// never opened by the connection reader or the named secret store.
internal sealed class ConnectionRedaction(TenantDb db, InstanceKeys keys)
{
    internal const string Kind = "cloudflare-mask";
    private readonly Dictionary<string, DateTimeOffset> active = [];

    internal void Attach(InstanceSecrets secrets)
    {
        db.Write(tx =>
        {
            tx.Execute("DELETE FROM tenant_connections WHERE pending_until<=now()");
            using var command = tx.Command("SELECT id,data,pending_until,provider FROM tenant_connections WHERE provider IN ($1,'github-mask')", Kind);
            using var reader = command.ExecuteReader();
            while (reader.Read())
            {
                var purpose = TenantConnections.Purpose(db.TenantId, reader.GetGuid(0), reader.GetString(3));
                var access = Encoding.UTF8.GetString(DekRotationCipher.Unwrap(keys, purpose, (byte[])reader[1]));
                active[access] = reader.GetFieldValue<DateTimeOffset>(2);
            }
            return true;
        });
        secrets.AddSource(Kind, Values);
        _ = secrets.Redactor;
    }

    private KnownSecret[] Values()
    {
        lock (active)
        {
            var now = DateTimeOffset.UtcNow;
            foreach (var pair in active)
                if (pair.Value <= now) active.Remove(pair.Key);
            return active.Keys.Select(access => new KnownSecret("connection-access-token", access)).ToArray();
        }
    }

    internal void Register(InstanceSecrets secrets, string access, DateTimeOffset expires, string kind = Kind)
    {
        lock (active)
        {
            if (active.GetValueOrDefault(access) < expires)
            {
                var id = Guid.NewGuid();
                var purpose = TenantConnections.Purpose(db.TenantId, id, kind);
                var data = DekRotationCipher.Wrap(keys, purpose, Encoding.UTF8.GetBytes(access));
                db.Write(tx =>
                {
                    tx.Execute("DELETE FROM tenant_connections WHERE pending_until<=now()");
                    return tx.Execute("INSERT INTO tenant_connections(id,provider,key_id,data,pending_until) VALUES ($1,$2,$3,$4,$5)",
                        id, kind, keys.KeyId, data, expires);
                });
                active[access] = expires;
                secrets.Invalidate();
            }
        }
        // History and log writers use the last built matcher without refreshing it.
        if (!secrets.Redactor.IsKnownValue(access))
            throw new InvalidOperationException("Could not mask the connection credential. The command was not started.");
    }
}
