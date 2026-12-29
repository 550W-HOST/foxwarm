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
    public ConnectionServices Services => (github is null ? ConnectionServices.None : ConnectionServices.GitHub)
        | (cloudflare is null ? ConnectionServices.None : ConnectionServices.Cloudflare);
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
    public JsonObject Available(string agent, string provider = "cloudflare") => db.Write(tx =>
    {
        tx.Execute("DELETE FROM tenant_connections WHERE pending_until<=now()");
        var generation = Generation(tx, agent);
        var connections = new JsonArray();
        string? reason = null;
        foreach (var (id, value) in ActiveRows(tx, provider))
            if (Unavailable(tx, value, agent, generation, id) is { } problem)
            {
                if (reason is null or "not_allowed" || reason == "paused" && problem != "not_allowed") reason = problem;
            }
            else if (value.GitHub is { } grant)
                connections.Add(new JsonObject { ["id"] = id.ToString(), ["repositories"] = Repositories(grant) });
            else connections.Add((JsonNode)Account(id, value));
        var result = new JsonObject { ["provider"] = provider, ["connections"] = connections };
        if (connections.Count == 0)
            ConnectionTools.Explain(result, reason ?? "none");
        return result;
    });

    // Only these public facts go into the approval. No refresh, consumption or reservation.
    public JsonObject Approval(Guid id, string agent, JsonObject target)
    {
        try { return ApprovalFacts(id, agent, target); }
        catch (AccountError error)
        {
            var repo = (string?)target["repositoryId"];
            throw new ConnectionTools.ConnectionError(error.Message, provider: repo is null ? "cloudflare" : "github", repositoryId: repo);
        }
    }

    private JsonObject ApprovalFacts(Guid id, string agent, JsonObject target) => db.Write(tx =>
    {
        var repo = (string?)target["repositoryId"];
        var value = Get(tx, id, repo is null ? "cloudflare" : "github");
        if (Unavailable(tx, value, agent, Generation(tx, agent), id) is { } reason)
            throw new AccountError(403, reason);
        JsonObject facts;
        if (value.GitHub is { } grant)
        {
            var repository = grant.Repositories!.SingleOrDefault(r => r.Id.ToString() == repo)
                ?? throw new AccountError(409, "github_repository_unavailable");
            facts = new()
            {
                ["id"] = id.ToString(), ["accountId"] = value.Account, ["installationId"] = grant.Installation!.Id.ToString(),
                ["repositoryId"] = repo, ["fullName"] = repository.FullName, ["access"] = (string?)target["access"],
            };
        }
        else
        {
            facts = Account(id, value);
            facts["project"] = (string?)target["project"];
        }
        facts["version"] = value.Version.ToString();
        facts["provider"] = value.Provider;
        facts["agent"] = agent;
        return facts;
    });

    public async Task<IReadOnlyDictionary<string, string>> EnvironmentAsync(JsonObject facts, string agent, InstanceSecrets secrets, CancellationToken token)
    {
        var id = Guid.Parse((string)facts["id"]!);
        var version = Guid.Parse((string)facts["version"]!);
        var provider = (string)facts["provider"]!;
        var repo = (string?)facts["repositoryId"];
        try
        {
            if (provider == "github")
            {
                var issued = await GitHubAccessAsync(id, version, agent, repo!, (string)facts["access"]!, token);
                Redaction.Register(secrets, issued.AccessToken, issued.Expires, "github-mask");
                return GitHubEnvironment(issued.AccessToken, issued.Repository.FullName, issued.App);
            }
            var value = await AccessAsync(id, version, agent, token);
            Redaction.Register(secrets, value.AccessToken, value.Expires);
            return new Dictionary<string, string>
            {
                ["CLOUDFLARE_ACCOUNT_ID"] = value.AccountId,
                ["CLOUDFLARE_API_TOKEN"] = value.AccessToken,
            };
        }
        catch (AccountError error) { throw new ConnectionTools.ConnectionError(error.Message, true, provider, repo); }
    }

    private static IReadOnlyDictionary<string, string> GitHubEnvironment(string access, string repository, GitHubApp app)
    {
        var author = app.Slug + "[bot]";
        var email = $"{app.BotId}+{author}@users.noreply.github.com";
        return new Dictionary<string, string>
        {
            ["GH_TOKEN"] = access, ["GH_HOST"] = "github.com", ["GH_PROMPT_DISABLED"] = "1",
            ["GH_CONFIG_DIR"] = "/tmp/foxwarm-gh-" + Guid.NewGuid().ToString("N"),
            ["GH_DEBUG"] = "", ["GH_NO_UPDATE_NOTIFIER"] = "1", ["GH_NO_EXTENSION_UPDATE_NOTIFIER"] = "1",
            ["FOXWARM_GITHUB_REPOSITORY"] = repository,
            ["GIT_AUTHOR_NAME"] = author, ["GIT_COMMITTER_NAME"] = author,
            ["GIT_AUTHOR_EMAIL"] = email, ["GIT_COMMITTER_EMAIL"] = email,
            ["GIT_TERMINAL_PROMPT"] = "0", ["GIT_ASKPASS"] = "/bin/false", ["GIT_CONFIG_NOSYSTEM"] = "1",
            ["GIT_CONFIG_GLOBAL"] = "/dev/null", ["GIT_TRACE"] = "0", ["GIT_TRACE_CURL"] = "0", ["GIT_CURL_VERBOSE"] = "",
            ["GIT_TRACE2"] = "0", ["GIT_TRACE2_EVENT"] = "0", ["GIT_TRACE2_PERF"] = "0",
            ["GIT_CONFIG_COUNT"] = "5",
            ["GIT_CONFIG_KEY_0"] = "credential.helper", ["GIT_CONFIG_VALUE_0"] = "",
            ["GIT_CONFIG_KEY_1"] = "credential.helper", ["GIT_CONFIG_VALUE_1"] = "/usr/local/bin/foxwarm-git-credential",
            ["GIT_CONFIG_KEY_2"] = "credential.useHttpPath", ["GIT_CONFIG_VALUE_2"] = "true",
            ["GIT_CONFIG_KEY_3"] = "core.hooksPath", ["GIT_CONFIG_VALUE_3"] = "/dev/null",
            ["GIT_CONFIG_KEY_4"] = "http.followRedirects", ["GIT_CONFIG_VALUE_4"] = "false",
        };
    }
}
