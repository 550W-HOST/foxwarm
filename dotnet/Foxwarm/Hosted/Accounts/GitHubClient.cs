using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Net;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Hosted.Accounts;

internal sealed record GitHubRegistration(Uri Origin, string ClientId, string? SecretFile, string? PrivateKeyFile)
    : ConnectionRegistration(Origin, ClientId, "github")
{
    internal override string Identity => AccountSecrets.Challenge(Callback + "\n" + ClientId);
    internal static GitHubRegistration? Read(JsonObject settings, Uri origin)
    {
        if (!settings.TryGetPropertyValue("githubApp", out var node)) return null;
        if (node is not JsonObject config || config.Any(p => p.Key is not ("clientId" or "clientSecretFile" or "privateKeyFile"))
            || SessionWait.Text(config["clientId"]) is not { Length: > 0 and <= 256 } id
            || !id.All(c => char.IsAsciiLetterOrDigit(c) || c == '.')
            || config.Any(p => p.Key != "clientId" && (SessionWait.Text(p.Value) is not { } path || !Path.IsPathFullyQualified(path))))
            throw new InvalidDataException("accounts.githubApp needs clientId and absolute clientSecretFile and privateKeyFile on replicas.");
        return new(origin, id, SessionWait.Text(config["clientSecretFile"]), SessionWait.Text(config["privateKeyFile"]));
    }

    internal override string Authorize(string state, string challenge) => QueryHelpers.AddQueryString(
        "https://github.com/login/oauth/authorize", new Dictionary<string, string?>
        {
            ["client_id"] = ClientId, ["redirect_uri"] = Callback, ["state"] = state,
            ["code_challenge"] = challenge, ["code_challenge_method"] = "S256",
        });
}

internal sealed record GitHubUser(long Id, string Login);
internal sealed record GitHubInstallation(long Id, long OwnerId, string Login, string Type);
internal sealed record GitHubRepository(long Id, string FullName);
internal sealed record GitHubApp(long Id, string Slug, long BotId);
internal sealed record GitHubGrant(GitHubApp App, GitHubUser User, string? UserToken,
    GitHubInstallation? Installation = null, GitHubRepository[]? Repositories = null)
{
    public override string ToString() => "GitHub grant";
}

// Only replicas sign App requests. Neither a user token nor a membership token
// is ever returned to a command. All URLs are built here, including pagination.
internal sealed class GitHubClient(GitHubRegistration registration, string secret, RSA key, HttpClient http) : IDisposable
{
    internal GitHubRegistration Registration => registration;
    internal static GitHubClient? Open(GitHubRegistration registration, EgressPolicy policy, Action<string> diagnostic)
    {
        var key = RSA.Create();
        try
        {
            if (registration.SecretFile is null || registration.PrivateKeyFile is null) throw InvalidClient();
            var secret = DeploymentConfiguration.ReadText(registration.SecretFile).Trim();
            if (secret.Length == 0) throw InvalidClient();
            key.ImportFromPem(DeploymentConfiguration.ReadText(registration.PrivateKeyFile));
            _ = key.SignData(Array.Empty<byte>(), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            var http = EgressHttp.Client(policy, EgressPurpose.Connection,
                new EgressHandlerOptions { UseCookies = false, AllowAutoRedirect = false }, timeout: TimeSpan.FromSeconds(20));
            http.MaxResponseContentBufferSize = 4 * 1024 * 1024;
            return new(registration, secret, key, http);
        }
        catch (Exception e) when (e is HostedBootstrapException or ArgumentException or CryptographicException or AccountError)
        {
            key.Dispose();
            diagnostic("[hosted] GitHub connections disabled: check accounts.githubApp.clientSecretFile and accounts.githubApp.privateKeyFile.");
            return null;
        }
    }

    public void Dispose() { key.Dispose(); http.Dispose(); }
    private static AccountError InvalidClient() => new(502, "github_invalid_client");
    private static AccountError Failed() => new(502, "github_unavailable");
    private static AccountError RepositoryError() => new(409, "github_repository_unavailable");
    private static AccountError OwnerError() => new(403, "github_owner_required");
    private static AccountError InstallationError() => new(409, "github_installation_changed");
    private string Jwt()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var payload = new JsonObject { ["iat"] = now - 60, ["exp"] = now + 540, ["iss"] = registration.ClientId };
        var input = WebEncoders.Base64UrlEncode("{\"alg\":\"RS256\",\"typ\":\"JWT\"}"u8) + "."
            + WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(payload.ToJsonString()));
        lock (key)
            return input + "." + WebEncoders.Base64UrlEncode(key.SignData(Encoding.ASCII.GetBytes(input), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
    }

    private async Task<JsonObject> SendAsync(string path, string? bearer, CancellationToken token,
        HttpContent? body = null, Func<AccountError>? missing = null, bool app = false)
    {
        using var request = new HttpRequestMessage(body is null ? HttpMethod.Get : HttpMethod.Post,
            bearer is null ? "https://github.com/login/oauth/access_token" : "https://api.github.com/" + path) { Content = body };
        request.Headers.UserAgent.ParseAdd("Foxwarm");
        request.Headers.Accept.ParseAdd(bearer is null ? "application/json" : "application/vnd.github+json");
        if (bearer is not null)
        {
            request.Headers.Authorization = new("Bearer", bearer);
            request.Headers.Add("X-GitHub-Api-Version", "2026-03-10");
        }
        try
        {
            using var response = await http.SendAsync(request, token);
            if (response.Headers.TryGetValues("X-GitHub-SSO", out var sso) && sso.Any(s => s.StartsWith("required") || s.StartsWith("partial-results")))
                throw new AccountError(403, "github_sso_required");
            if ((int)response.StatusCode == 429 || (int)response.StatusCode == 403 && (response.Headers.RetryAfter is not null
                || response.Headers.TryGetValues("X-RateLimit-Remaining", out var remaining) && remaining.Contains("0")))
                throw new AccountError(429, "github_rate_limited");
            if ((int)response.StatusCode == 401 && app) throw InvalidClient();
            if ((int)response.StatusCode == 404 && missing is not null) throw missing();
            if ((int)response.StatusCode == 422 && path.EndsWith("/access_tokens")) throw RepositoryError();
            if (!response.IsSuccessStatusCode || JsonNode.Parse(await response.Content.ReadAsByteArrayAsync(token)) is not JsonObject result) throw Failed();
            return result;
        }
        catch (Exception e) when (e is HttpRequestException or IOException or JsonException or OperationCanceledException && !token.IsCancellationRequested)
        { throw Failed(); }
    }

    private static long Id(JsonNode? node, string field = "id") => node is JsonObject obj && obj[field] is JsonValue n
        && n.TryGetValue<long>(out var id) && id > 0 ? id : throw Failed();
    private static string Text(JsonNode? node, string field) => node is JsonObject obj && SessionWait.Text(obj[field]) is { Length: > 0 } text ? text : throw Failed();
    private string Name(JsonNode? node, string field, string bearer)
    {
        var name = Text(node, field);
        if (name is "." or ".." || name.Length > 255 || !name.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.')
            || name.Contains(bearer) || name.Contains(secret)) throw Failed();
        return name;
    }
    private static string Token(JsonObject node, string field) => Text(node, field) is { Length: >= Secrets.SecretStore.MinimumRedactableLength } value
        && value.All(c => c > ' ' && c <= '~') ? value : throw Failed();

    private static void CheckPermissions(JsonObject node, bool organization, AccountError error)
    {
        if (node["permissions"] is not JsonObject p || SessionWait.Text(p["contents"]) != "write"
            || SessionWait.Text(p["pull_requests"]) != "write" || organization && SessionWait.Text(p["members"]) != "read"
            || p.Any(pair => pair.Key switch
            {
                "contents" or "pull_requests" => false,
                "metadata" or "members" => SessionWait.Text(pair.Value) != "read",
                _ => true,
            })) throw error;
    }

    internal async Task<GitHubGrant> ExchangeAsync(string code, string verifier, CancellationToken token)
    {
        var jwt = Jwt();
        var app = await SendAsync("app", jwt, token, app: true);
        if (SessionWait.Text(app["client_id"]) != registration.ClientId) throw InvalidClient();
        CheckPermissions(app, true, InvalidClient());
        var slug = Name(app, "slug", jwt);
        var result = await SendAsync("", null, token, new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["client_id"] = registration.ClientId, ["client_secret"] = secret, ["code"] = code,
            ["code_verifier"] = verifier, ["redirect_uri"] = registration.Callback,
        }));
        if (SessionWait.Text(result["error"]) == "incorrect_client_credentials") throw InvalidClient();
        if (!string.Equals(SessionWait.Text(result["token_type"]), "bearer", StringComparison.OrdinalIgnoreCase))
            throw new AccountError(400, "authorization_denied");
        var uat = Token(result, "access_token");
        var bot = await SendAsync($"users/{slug}%5Bbot%5D", uat, token);
        if (Text(bot, "type") != "Bot" || Text(bot, "login") != slug + "[bot]") throw InvalidClient();
        return new(new(Id(app), slug, Id(bot)), await UserAsync(uat, token), uat);
    }

    private async Task<GitHubUser> UserAsync(string uat, CancellationToken token)
    {
        var user = await SendAsync("user", uat, token);
        return new(Id(user), Name(user, "login", uat));
    }

    private async Task<List<JsonObject>> PagesAsync(string path, string field, string bearer, CancellationToken token)
    {
        List<JsonObject> items = [];
        HashSet<long> seen = [];
        for (var page = 1; ; page++)
        {
            var response = await SendAsync($"{path}?per_page=100&page={page}", bearer, token);
            if (response["total_count"] is not JsonValue count || !count.TryGetValue<int>(out var total) || total < 0
                || response[field] is not JsonArray { Count: <= 100 } values) throw Failed();
            foreach (var item in values)
            {
                if (item is not JsonObject value || !seen.Add(Id(item))) throw Failed();
                items.Add(value);
            }
            if (items.Count == total) return items;
            if (values.Count == 0 || items.Count > total) throw Failed();
        }
    }

    private GitHubInstallation Installation(JsonObject item, string bearer) =>
        new(Id(item), Id(item["account"]), Name(item["account"], "login", bearer), Text(item, "target_type"));

    internal async Task<GitHubInstallation[]> InstallationsAsync(GitHubGrant grant, CancellationToken token)
    {
        var items = await PagesAsync("user/installations", "installations", grant.UserToken!, token);
        return items.Where(i => Id(i, "app_id") == grant.App.Id && Text(i, "target_type") is "User" or "Organization")
            .Select(i => Installation(i, grant.UserToken!)).Where(i => i.Type == "Organization" || i.OwnerId == grant.User.Id).ToArray();
    }

    private async Task VerifyAsync(GitHubGrant grant, GitHubInstallation target, CancellationToken token)
    {
        var jwt = Jwt();
        var item = await SendAsync($"app/installations/{target.Id}", jwt, token, missing: InstallationError, app: true);
        if (Id(item, "app_id") != grant.App.Id || Installation(item, jwt) != target || Id(item, "target_id") != target.OwnerId
            || target.Type == "User" && target.OwnerId != grant.User.Id) throw InstallationError();
        if (!item.ContainsKey("suspended_at")) throw Failed();
        if (item["suspended_at"] is not null) throw new AccountError(409, "github_installation_suspended");
        CheckPermissions(item, target.Type == "Organization", new(409, "github_permissions_required"));
    }

    private async Task OwnerAsync(GitHubUser user, GitHubInstallation target, string bearer, bool current, CancellationToken token)
    {
        var path = current ? $"user/memberships/orgs/{target.Login}" : $"orgs/{target.Login}/memberships/{user.Login}";
        var item = await SendAsync(path, bearer, token, missing: OwnerError);
        if (Text(item, "state") != "active" || Text(item, "role") != "admin" || Id(item["user"]) != user.Id
            || Id(item["organization"]) != target.OwnerId) throw OwnerError();
    }

    private GitHubRepository Repository(JsonObject item, GitHubInstallation target, string bearer)
    {
        var name = Name(item, "name", bearer);
        if (Id(item["owner"]) != target.OwnerId || Text(item, "full_name") != target.Login + "/" + name) throw RepositoryError();
        return new(Id(item), target.Login + "/" + name);
    }

    internal async Task<GitHubGrant> RepositoriesAsync(GitHubGrant grant, long installationId, CancellationToken token)
    {
        var uat = grant.UserToken!;
        if (await UserAsync(uat, token) != grant.User) throw OwnerError();
        var target = (await InstallationsAsync(grant, token)).SingleOrDefault(i => i.Id == installationId) ?? throw InstallationError();
        await VerifyAsync(grant, target, token);
        if (target.Type == "Organization") await OwnerAsync(grant.User, target, uat, true, token);
        var items = await PagesAsync($"user/installations/{target.Id}/repositories", "repositories", uat, token);
        return grant with { Installation = target, Repositories = items.Where(i => Id(i["owner"]) == target.OwnerId)
            .Select(i => Repository(i, target, uat)).ToArray() };
    }

    internal static JsonObject Permissions(string access) => access switch
    {
        "read" => new() { ["contents"] = "read", ["pull_requests"] = "read" },
        "push" => new() { ["contents"] = "write" },
        "pr" => new() { ["pull_requests"] = "write" },
        "push_pr" => new() { ["contents"] = "write", ["pull_requests"] = "write" },
        _ => throw new AccountError(400, "invalid_access"),
    };

    internal async Task<(string AccessToken, DateTimeOffset Expires)> IssueAsync(GitHubGrant grant, GitHubRepository repository,
        string access, CancellationToken token)
    {
        var target = grant.Installation!;
        await VerifyAsync(grant, target, token);
        if (target.Type == "Organization")
        {
            var members = await MintAsync(new() { ["members"] = "read" });
            await OwnerAsync(grant.User, target, members.AccessToken, false, token);
        }
        return await MintAsync(Permissions(access));

        async Task<(string AccessToken, DateTimeOffset Expires)> MintAsync(JsonObject permissions)
        {
            var body = new JsonObject { ["repository_ids"] = new JsonArray(repository.Id), ["permissions"] = permissions };
            var result = await SendAsync($"app/installations/{target.Id}/access_tokens", Jwt(), token,
                new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"), RepositoryError, app: true);
            if (result["permissions"] is not JsonObject actual || permissions.Any(p => !JsonNode.DeepEquals(p.Value, actual[p.Key]))
                || actual.Any(p => !permissions.ContainsKey(p.Key) && !(p.Key == "metadata" && SessionWait.Text(p.Value) == "read")))
                throw Failed();
            if (!DateTimeOffset.TryParse(Text(result, "expires_at"), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var expires)
                || expires <= DateTimeOffset.UtcNow.AddMinutes(7) || expires > DateTimeOffset.UtcNow.AddMinutes(62)) throw Failed();
            var bearer = Token(result, "token");
            var scope = result.ContainsKey("repositories") ? result : await SendAsync("installation/repositories?per_page=100", bearer, token);
            if (scope != result && Id(scope, "total_count") != 1 || scope["repositories"] is not JsonArray { Count: 1 } repos
                || repos[0] is not JsonObject item || Repository(item, target, bearer) != repository) throw RepositoryError();
            return (bearer, expires);
        }
    }
}
