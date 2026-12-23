using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;

namespace Foxwarm.Hosted.Accounts;

// One instance per serving generation. The tenant key seals the entire grant,
// including the binding to its creator's uninterrupted administrator tenure.
internal sealed partial class TenantConnections(TenantDb db, InstanceKeys keys, CloudflareClient client) : IDisposable
{
    private sealed record Candidate(byte[] Login, Guid? Replacement, Guid? PriorVersion);
    private sealed record Connection(Guid Creator, Guid Authority, string Registration, CloudflareAccount[] Accounts,
        CloudflareGrant Grant, Candidate? Pending, string? Account, Dictionary<string, long> Agents, Guid Version,
        bool Paused = false, bool Refreshing = false, bool Rejected = false);

    [JsonSerializable(typeof(Connection))]
    private sealed partial class StorageJson : JsonSerializerContext;

    private readonly Dictionary<Guid, Task> renewals = [];
    private readonly AccountRates rates = new();
    public void Dispose() => client.Dispose();

    private ConnectionRedaction Redaction { get; } = new(db, keys);
    internal static string Purpose(int tenant, Guid id, string kind = "cloudflare") => $"connections/{tenant}/{kind}/{id}";
    private Connection Open(Guid id, byte[] data) => JsonSerializer.Deserialize(
        DekRotationCipher.Unwrap(keys, Purpose(db.TenantId, id), data), StorageJson.Default.Connection)!;

    internal static void Rotate(PgTx tx, InstanceKeys old, InstanceKeys next)
    {
        List<(Guid, byte[], string)> rows = [];
        using (var command = tx.Command("SELECT id,data,provider FROM tenant_connections WHERE provider='cloudflare' OR provider=$1", ConnectionRedaction.Kind))
        using (var reader = command.ExecuteReader())
            while (reader.Read()) rows.Add((reader.GetGuid(0), (byte[])reader[1], reader.GetString(2)));
        foreach (var (id, data, kind) in rows)
        {
            var purpose = Purpose(tx.TenantId, id, kind);
            var wrapped = DekRotationCipher.Wrap(next, purpose, DekRotationCipher.Unwrap(old, purpose, data));
            tx.Execute("UPDATE tenant_connections SET key_id=$2,data=$3 WHERE id=$1", id, next.KeyId, wrapped);
        }
    }

    private void Save(PgTx tx, Guid id, Connection value)
    {
        var data = DekRotationCipher.Wrap(keys, Purpose(db.TenantId, id), JsonSerializer.SerializeToUtf8Bytes(value, StorageJson.Default.Connection));
        tx.Execute("""
            INSERT INTO tenant_connections(id,provider,key_id,data,pending_until)
            VALUES ($1,'cloudflare',$2,$3,CASE WHEN $4 THEN now()+interval '10 minutes' END)
            ON CONFLICT(tenant_id,id) DO UPDATE SET data=excluded.data,pending_until=excluded.pending_until
            """, id, keys.KeyId, data, value.Pending is not null);
    }

    private Connection Get(PgTx tx, Guid id, bool candidate = false)
    {
        if (tx.Scalar("""
            SELECT data FROM tenant_connections WHERE id=$1 AND provider='cloudflare'
              AND CASE WHEN $2 THEN pending_until>clock_timestamp() ELSE pending_until IS NULL END FOR UPDATE
            """, id, candidate) is not byte[] data)
            throw candidate ? new AccountError(403, "invalid_candidate") : new AccountError(404, "connection_not_found");
        return Open(id, data);
    }

    private static Guid? Authority(PgTx tx, Guid actor) => tx.Scalar("SELECT foxwarm_connection_admin($1)", actor) as Guid?;

    // Agent root generations never repeat, even when an Agent name is reused.
    private static Dictionary<string, long> Agents(PgTx tx)
    {
        using var command = tx.Command("SELECT agent,generation FROM agent_files WHERE path='' AND agent<>'' ORDER BY agent");
        using var reader = command.ExecuteReader();
        var agents = new Dictionary<string, long>();
        while (reader.Read()) agents.Add(reader.GetString(0), reader.GetInt64(1));
        return agents;
    }

    private static Dictionary<string, long> SelectAgents(PgTx tx, string[] names)
    {
        var agents = Agents(tx);
        if (names.Any(name => !agents.ContainsKey(name))) throw new AccountError(400, "invalid_agent");
        return names.Distinct().ToDictionary(name => name, name => agents[name]);
    }

    private string? ReconnectReason(PgTx tx, Guid id, Connection value)
    {
        if (value.Registration != client.Registration.Identity) return "registration_changed";
        if (Authority(tx, value.Creator) != value.Authority) return "admin_changed";
        if (value.Rejected) return "grant_rejected";
        lock (renewals)
            if (value.Refreshing && !renewals.ContainsKey(id)) return "refresh_unknown";
        if (value.Grant.Refresh is null && Short(value.Grant))
            return value.Grant.Expires <= DateTimeOffset.UtcNow ? "expired" : "insufficient_lifetime";
        return null;
    }

    private static JsonArray Choices(Connection connection) => new(connection.Accounts
        .Select(item => (JsonNode)new JsonObject { ["id"] = item.Id, ["name"] = item.Name }).ToArray());

    private JsonObject Summary(PgTx tx, Guid id, Connection value, Dictionary<string, long> agents)
    {
        var reason = ReconnectReason(tx, id, value);
        return new()
        {
            ["id"] = id, ["provider"] = "cloudflare", ["version"] = value.Version, ["createdBy"] = value.Creator,
            ["accountId"] = value.Account, ["accounts"] = Choices(value),
            ["agents"] = new JsonArray(value.Agents.Where(pair => agents.TryGetValue(pair.Key, out var generation) && generation == pair.Value)
                .Select(pair => JsonValue.Create(pair.Key)).ToArray()),
            ["status"] = reason is not null ? "reconnect" : value.Paused ? "paused" : "active",
            ["reconnectReason"] = reason,
            ["paused"] = value.Paused, ["expiresAt"] = value.Grant.Expires, ["refreshable"] = value.Grant.Refresh is not null,
            ["scopes"] = new JsonArray(value.Grant.Scopes.Select(s => JsonValue.Create(s)).ToArray()),
        };
    }

    private List<(Guid, Connection)> ActiveRows(PgTx tx)
    {
        List<(Guid, Connection)> rows = [];
        using (var command = tx.Command("SELECT id,data FROM tenant_connections WHERE provider='cloudflare' AND pending_until IS NULL ORDER BY id"))
        using (var reader = command.ExecuteReader())
            while (reader.Read()) rows.Add((reader.GetGuid(0), Open(reader.GetGuid(0), (byte[])reader[1])));
        return rows;
    }

    private JsonObject List(bool canConnect) => db.Write(tx =>
    {
        tx.Execute("DELETE FROM tenant_connections WHERE pending_until<=now()");
        var agents = Agents(tx);
        var rows = ActiveRows(tx);
        return new JsonObject
        {
            ["canConnect"] = canConnect,
            ["agents"] = new JsonArray(agents.Keys.Select(name => JsonValue.Create(name)).ToArray()),
            ["connections"] = new JsonArray(rows.Select(row => Summary(tx, row.Item1, row.Item2, agents)).ToArray()),
        };
    });

    private static void CheckVersion(Connection current, Guid version)
    {
        if (current.Version != version) throw new AccountError(409, "connection_changed");
    }

    private JsonObject Change(TenantAccounts.Login? login, Guid id, Guid version, string[]? names, bool? paused) => db.Write(tx =>
    {
        if (login is not null) RequireLogin(tx, login);
        var current = Get(tx, id);
        CheckVersion(current, version);
        var updated = current with
        {
            Version = Guid.NewGuid(), Paused = paused ?? current.Paused,
            Agents = names is null ? current.Agents : SelectAgents(tx, names),
        };
        Save(tx, id, updated);
        return Summary(tx, id, updated, Agents(tx));
    });

    private async Task<JsonObject> DisconnectAsync(TenantAccounts.Login? login, Guid id, Guid version)
    {
        var prior = db.Write(tx =>
        {
            if (login is not null) RequireLogin(tx, login);
            var current = Get(tx, id);
            CheckVersion(current, version);
            tx.Execute("DELETE FROM tenant_connections WHERE id=$1", id);
            return current;
        });
        var revoked = prior.Registration == client.Registration.Identity && await client.RevokeAsync(prior.Grant);
        return new() { ["revoked"] = revoked && !prior.Refreshing };
    }

    // Demand-driven. The caller must use its approved version. Never hold a
    // transaction across a provider call or pass a caller cancellation to a
    // shared renewal. The last read checks the live lease, version and ACL.
    internal async Task<(string AccountId, string AccessToken, DateTimeOffset Expires)> AccessAsync(Guid id, Guid version, string agent, CancellationToken token)
    {
        Connection Check(PgTx tx)
        {
            var current = Get(tx, id);
            CheckVersion(current, version);
            if (Unavailable(tx, current, agent, Generation(tx, agent), id) is { } reason)
                throw new AccountError(403, reason);
            return current;
        }
        token.ThrowIfCancellationRequested();
        var value = db.Write(Check);
        if (value.Refreshing || value.Grant.Refresh is not null && Short(value.Grant))
        {
            Task task;
            lock (renewals)
            {
                if (!renewals.TryGetValue(id, out task!))
                {
                    task = RenewAsync(id, Check);
                    renewals.Add(id, task);
                }
            }
            await task.WaitAsync(token);
            value = db.Write(Check);
        }
        if (Short(value.Grant))
            throw new AccountError(409, "insufficient_lifetime");
        return (value.Account!, value.Grant.Access, value.Grant.Expires);
    }

    private async Task RenewAsync(Guid id, Func<PgTx, Connection> check)
    {
        await Task.Yield();
        try
        {
            var before = db.Write(tx =>
            {
                var current = check(tx);
                // The prior owner might have consumed this refresh token. Its
                // outcome is unknowable, so never send the same token again.
                if (current.Refreshing) throw new AccountError(409, "refresh_unknown");
                if (current.Grant.Refresh is null || !Short(current.Grant)) return null;
                Save(tx, id, current with { Refreshing = true });
                return current;
            });
            if (before is null) return;
            CloudflareGrant grant;
            try { grant = await client.RefreshAsync(before.Grant, CancellationToken.None); }
            catch (AccountError error) when (error.Message is "cloudflare_connect_failed" or "cloudflare_rate_limited" or "cloudflare_invalid_client")
            {
                // Only an unconsumed grant can be retried. A timeout or gateway failure
                // after sending cannot tell us whether the provider already rotated it.
                Finish(before.Grant);
                throw;
            }
            catch (AccountError error) when (error.Message is "reconnect_required" or "insufficient_scope")
            {
                Finish(before.Grant, rejected: true);
                throw new AccountError(409, "grant_rejected");
            }
            catch (AccountError) { throw new AccountError(409, "refresh_unknown"); }
            Finish(grant);

            void Finish(CloudflareGrant next, bool rejected = false) =>
            db.Write(tx =>
            {
                var current = Get(tx, id);
                if (!current.Refreshing || current.Grant.Refresh != before.Grant.Refresh)
                    throw new AccountError(409, "connection_changed");
                Save(tx, id, current with { Grant = next, Refreshing = false, Rejected = rejected });
                return true;
            });
        }
        finally { lock (renewals) renewals.Remove(id); }
    }
}
