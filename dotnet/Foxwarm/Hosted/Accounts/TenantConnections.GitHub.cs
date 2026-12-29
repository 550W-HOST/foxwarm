using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;

namespace Foxwarm.Hosted.Accounts;

internal sealed partial class TenantConnections
{
    private static JsonObject InstallationSummary(GitHubInstallation item) => new()
    {
        ["id"] = item.Id.ToString(), ["accountId"] = item.OwnerId.ToString(), ["login"] = item.Login, ["type"] = item.Type,
    };

    private static JsonArray Repositories(GitHubGrant grant) => new(grant.Repositories!.Select(item =>
        new JsonObject { ["id"] = item.Id.ToString(), ["fullName"] = item.FullName }).ToArray());

    private async Task<JsonObject> InstallationChoicesAsync(GitHubGrant grant, CancellationToken token) => new()
    {
        ["login"] = grant.User.Login,
        ["installUrl"] = $"https://github.com/apps/{grant.App.Slug}/installations/new",
        ["installations"] = new JsonArray((await GitHub.InstallationsAsync(grant, token)).Select(InstallationSummary).ToArray()),
    };

    private async Task<JsonObject> SelectGitHubAsync(TenantAccounts.Login login, string action, Guid id, JsonObject body,
        string[] names, CancellationToken token)
    {
        static long Number(JsonNode? n) => long.TryParse(SessionWait.Text(n), NumberStyles.None, CultureInfo.InvariantCulture, out var value)
            && value > 0 ? value : throw InvalidRequest();
        var (grant, agents) = db.Write(tx =>
        {
            var value = Pending(tx, login, "github", id);
            if (ReconnectReason(tx, id, value) is not null) throw new AccountError(409, "reconnect_required");
            return (value.GitHub!, SelectAgents(tx, names));
        });
        if (action == "installations") return await InstallationChoicesAsync(grant, token);
        var target = await GitHub.RepositoriesAsync(grant, Number(body["installationId"]), token);
        if (action == "repositories") return new() { ["repositories"] = Repositories(target) };
        if (body["repositoryIds"] is not JsonArray { Count: > 0 } requested || names.Length == 0) throw InvalidRequest();
        var ids = requested.Select(Number).ToHashSet();
        var subset = target.Repositories!.Where(r => ids.Contains(r.Id)).ToArray();
        if (subset.Length != requested.Count) throw new AccountError(409, "github_repository_unavailable");
        token.ThrowIfCancellationRequested();
        return Confirm(login, "github", id, target.Installation!.OwnerId.ToString(), names,
            target with { UserToken = null, Repositories = subset }, agents);
    }

    internal async Task<(string AccessToken, DateTimeOffset Expires, GitHubRepository Repository, GitHubApp App)> GitHubAccessAsync(
        Guid id, Guid version, string agent, string repositoryId, string access, CancellationToken token)
    {
        Connection Check(PgTx tx)
        {
            var value = Get(tx, id, "github");
            CheckVersion(value, version);
            if (Unavailable(tx, value, agent, Generation(tx, agent), id) is { } reason) throw new AccountError(403, reason);
            return value;
        }
        token.ThrowIfCancellationRequested();
        var grant = db.Write(Check).GitHub!;
        var repository = grant.Repositories!.SingleOrDefault(r => r.Id.ToString() == repositoryId)
            ?? throw new AccountError(409, "github_repository_unavailable");
        try
        {
            var result = await GitHub.IssueAsync(grant, repository, access, token);
            token.ThrowIfCancellationRequested();
            db.Write(Check);
            return (result.AccessToken, result.Expires, repository, grant.App);
        }
        catch (AccountError e) when (e.Message is "github_owner_required" or "github_installation_changed"
            or "github_installation_suspended" or "github_permissions_required")
        {
            db.Write(tx =>
            {
                var current = Get(tx, id, "github");
                if (current.Version == version) Save(tx, id, current with { Rejected = true });
                return true;
            });
            throw;
        }
    }
}
