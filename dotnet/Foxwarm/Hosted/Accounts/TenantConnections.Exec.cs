using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;
using Foxwarm.Tools;

namespace Foxwarm.Hosted.Accounts;

internal sealed partial class TenantConnections : ICommandConnections
{
    // Allow five minutes for an upload and two for clock skew and transport. The exec
    // timeout only changes the waiter's behavior; it doesn't bound the process lifetime.
    private static readonly TimeSpan PublishWindow = TimeSpan.FromMinutes(7);
    public int TenantId => db.TenantId;
    public void Attach(InstanceSecrets secrets) => Redaction.Attach(secrets);

    private string? Unavailable(PgTx tx, Connection value, string agent, long? generation, Guid id)
    {
        if (!value.Agents.TryGetValue(agent, out var allowed) || allowed != generation) return "not_allowed";
        return ReconnectReason(tx, id, value) ?? (value.Paused ? "paused" : null);
    }

    private static bool Short(CloudflareGrant grant) => grant.Expires <= DateTimeOffset.UtcNow + PublishWindow;

    private static JsonObject Account(Guid id, Connection value) => new()
    {
        ["id"] = id.ToString(), ["accountId"] = value.Account,
        ["accountName"] = value.Accounts.Single(item => item.Id == value.Account).Name,
    };

    private static long? Generation(PgTx tx, string agent) =>
        tx.Scalar("SELECT generation FROM agent_files WHERE agent=$1 AND path=''", agent) as long?;

    // The administrator check acquires a membership lock under the serving lease.
    public JsonObject Available(string agent) => db.Write(tx =>
    {
        tx.Execute("DELETE FROM tenant_connections WHERE pending_until<=now()");
        var generation = Generation(tx, agent);
        var connections = new JsonArray();
        string? reason = null;
        foreach (var (id, value) in ActiveRows(tx))
            if (Unavailable(tx, value, agent, generation, id) is { } problem)
            {
                if (reason is null or "not_allowed" || reason == "paused" && problem != "not_allowed") reason = problem;
            }
            else connections.Add((JsonNode)Account(id, value));
        var result = new JsonObject { ["provider"] = "cloudflare", ["connections"] = connections };
        if (connections.Count == 0)
            ConnectionTools.Explain(result, reason ?? "none");
        return result;
    });

    // Only these public facts go into the approval. No refresh, consumption or reservation.
    public JsonObject Approval(Guid id, string agent, string project)
    {
        try { return ApprovalFacts(id, agent, project); }
        catch (AccountError error) { throw new ConnectionTools.ConnectionError(error.Message); }
    }

    private JsonObject ApprovalFacts(Guid id, string agent, string project) => db.Write(tx =>
    {
        var value = Get(tx, id);
        if (Unavailable(tx, value, agent, Generation(tx, agent), id) is { } reason)
            throw new AccountError(403, reason);
        var facts = Account(id, value);
        facts["version"] = value.Version.ToString();
        facts["provider"] = "cloudflare";
        facts["agent"] = agent;
        facts["project"] = project;
        return facts;
    });

    public async Task<IReadOnlyDictionary<string, string>> EnvironmentAsync(Guid id, Guid version, string agent, InstanceSecrets secrets, CancellationToken token)
    {
        try
        {
            var value = await AccessAsync(id, version, agent, token);
            Redaction.Register(secrets, value.AccessToken, value.Expires);
            return new Dictionary<string, string>
            {
                ["CLOUDFLARE_ACCOUNT_ID"] = value.AccountId,
                ["CLOUDFLARE_API_TOKEN"] = value.AccessToken,
            };
        }
        catch (AccountError error) { throw new ConnectionTools.ConnectionError(error.Message, approved: true); }
    }
}
