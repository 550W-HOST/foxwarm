using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Net;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Hosted.Accounts;

// Only the tenant runtime opens the secret file. The account site needs the
// public registration to redirect a browser, never a token or tenant key.
internal sealed record CloudflareRegistration(Uri Origin, string ClientId, string[] Scopes, string? SecretFile, bool ReuseRefresh)
{
    internal const string PathPrefix = "/connections/cloudflare";
    internal string Callback => new Uri(Origin, PathPrefix + "/callback").AbsoluteUri;
    internal string Identity => AccountSecrets.Challenge(Callback + "\n" + ClientId + "\n" + string.Join(' ', Scopes));

    internal static CloudflareRegistration? Read(JsonObject settings, Uri origin)
    {
        if (!settings.TryGetPropertyValue("cloudflare", out var node)) return null;
        static bool Valid(string? value) => value is { Length: > 0 and <= 256 }
            && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_');
        if (node is not JsonObject config || config.Any(p => p.Key is not ("clientId" or "clientSecretFile" or "scopes" or "reuseRefreshToken"))
            || SessionWait.Text(config["clientId"]) is not { } id || !Valid(id)
            || config["scopes"] is not JsonArray { Count: > 0 and <= 32 } items
            || items.Any(item => !Valid(SessionWait.Text(item)))
            || config.ContainsKey("clientSecretFile") && (SessionWait.Text(config["clientSecretFile"]) is not { } path || !Path.IsPathFullyQualified(path))
            || config.ContainsKey("reuseRefreshToken") && config["reuseRefreshToken"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False))
            throw new InvalidDataException("accounts.cloudflare needs clientId, scopes and an absolute clientSecretFile on replicas.");
        var scopes = items.Select(item => (string)item!).Distinct().Order(StringComparer.Ordinal).ToArray();
        if (!scopes.Any(scope => scope != "offline_access")) throw new InvalidDataException("Cloudflare needs resource scopes.");
        return new(origin, id, scopes, SessionWait.Text(config["clientSecretFile"]), (bool?)config["reuseRefreshToken"] == true);
    }

    internal string Authorize(string state, string challenge) => QueryHelpers.AddQueryString(
        "https://dash.cloudflare.com/oauth2/auth", new Dictionary<string, string?>
        {
            ["response_type"] = "code", ["client_id"] = ClientId, ["redirect_uri"] = Callback,
            ["state"] = state, ["scope"] = string.Join(' ', Scopes),
            ["code_challenge"] = challenge, ["code_challenge_method"] = "S256",
        });
}

internal sealed record CloudflareAccount(string Id, string Name);
internal sealed record CloudflareGrant(string Access, string? Refresh, DateTimeOffset Expires, string[] Scopes)
{
    public override string ToString() => "Cloudflare grant";
}

internal sealed class CloudflareClient(CloudflareRegistration registration, string secret, HttpClient http) : IDisposable
{
    internal CloudflareRegistration Registration => registration;
    internal static CloudflareClient? Open(CloudflareRegistration registration, EgressPolicy policy, Action<string> diagnostic)
    {
        string secret;
        try
        {
            secret = registration.SecretFile is { } path ? DeploymentConfiguration.ReadText(path).Trim() : "";
        }
        catch (HostedBootstrapException)
        {
            diagnostic("[hosted] Cloudflare connections disabled: cannot read accounts.cloudflare.clientSecretFile.");
            return null;
        }
        if (secret.Length == 0)
        {
            diagnostic("[hosted] Cloudflare connections disabled: accounts.cloudflare.clientSecretFile is missing or empty.");
            return null;
        }
        var http = EgressHttp.Client(policy, EgressPurpose.Connection,
            new EgressHandlerOptions { UseCookies = false, AllowAutoRedirect = false }, timeout: TimeSpan.FromSeconds(15));
        http.MaxResponseContentBufferSize = 256 * 1024;
        return new(registration, secret, http);
    }

    public void Dispose() => http.Dispose();

    private HttpRequestMessage Form(string endpoint, Dictionary<string, string> fields)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "https://dash.cloudflare.com/oauth2/" + endpoint)
        {
            Content = new FormUrlEncodedContent(fields),
        };
        request.Headers.Authorization = new AuthenticationHeaderValue("Basic", Convert.ToBase64String(
            Encoding.UTF8.GetBytes(Uri.EscapeDataString(registration.ClientId) + ":" + Uri.EscapeDataString(secret))));
        return request;
    }

    private static AccountError Failed() => new(502, "cloudflare_unavailable");

    private async Task<JsonObject> SendAsync(HttpRequestMessage request, CancellationToken token, bool tokenEndpoint = false)
    {
        try
        {
            using var response = await http.SendAsync(request, token);
            if (tokenEndpoint && !response.IsSuccessStatusCode)
            {
                if (response.StatusCode == System.Net.HttpStatusCode.TooManyRequests)
                    throw new AccountError(429, "cloudflare_rate_limited");
                if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized)
                    throw new AccountError(502, "cloudflare_invalid_client");
                if (response.StatusCode == System.Net.HttpStatusCode.BadRequest
                    && JsonNode.Parse(await response.Content.ReadAsByteArrayAsync(token)) is JsonObject error)
                {
                    if (SessionWait.Text(error["error"]) == "invalid_client") throw new AccountError(502, "cloudflare_invalid_client");
                    if (SessionWait.Text(error["error"]) == "invalid_grant") throw new AccountError(502, "reconnect_required");
                }
                throw Failed();
            }
            if (response.StatusCode is System.Net.HttpStatusCode.Forbidden) throw new AccountError(403, "insufficient_scope");
            if (response.StatusCode is System.Net.HttpStatusCode.Unauthorized) throw new AccountError(409, "reconnect_required");
            if (!response.IsSuccessStatusCode || JsonNode.Parse(await response.Content.ReadAsByteArrayAsync(token)) is not JsonObject result)
                throw Failed();
            return result;
        }
        catch (HttpRequestException error) when (error.HttpRequestError is HttpRequestError.NameResolutionError
            or HttpRequestError.ConnectionError or HttpRequestError.SecureConnectionError)
        {
            throw new AccountError(502, "cloudflare_connect_failed");
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException or JsonException or IOException)
        {
            // Never surface provider diagnostics, bodies or headers.
            throw Failed();
        }
    }

    internal Task<CloudflareGrant> ExchangeAsync(string code, string verifier, CancellationToken token) => TokenAsync(new()
    {
        ["grant_type"] = "authorization_code", ["code"] = code, ["code_verifier"] = verifier,
        ["redirect_uri"] = registration.Callback,
    }, null, token);

    internal Task<CloudflareGrant> RefreshAsync(CloudflareGrant previous, CancellationToken token) => TokenAsync(new()
    {
        ["grant_type"] = "refresh_token", ["refresh_token"] = previous.Refresh!,
    }, previous, token);

    private async Task<CloudflareGrant> TokenAsync(Dictionary<string, string> fields, CloudflareGrant? previous, CancellationToken token)
    {
        using var request = Form("token", fields);
        var start = DateTimeOffset.UtcNow;
        var result = await SendAsync(request, token, tokenEndpoint: true);
        if (!string.Equals(SessionWait.Text(result["token_type"]), "Bearer", StringComparison.OrdinalIgnoreCase)
            || SessionWait.Text(result["access_token"]) is not { Length: >= Secrets.SecretStore.MinimumRedactableLength } access
            || access.Any(c => c <= ' ' || c > '~')
            || result.ContainsKey("scope") && SessionWait.Text(result["scope"]) is null
            || SessionWait.Number(result["expires_in"]) is not { } seconds || seconds is <= 0 or > int.MaxValue)
            throw Failed();
        var scopes = SessionWait.Text(result["scope"])?.Split(' ', StringSplitOptions.RemoveEmptyEntries)
            ?? previous?.Scopes ?? registration.Scopes;
        if (registration.Scopes.Except(scopes).Any(s => s != "offline_access") || scopes.Except(registration.Scopes).Any(s => s != "offline_access"))
            throw new AccountError(403, "insufficient_scope");
        var refresh = SessionWait.Text(result["refresh_token"]);
        if (string.IsNullOrEmpty(refresh)) refresh = registration.ReuseRefresh ? previous?.Refresh : null;
        return new(access, refresh, start.AddSeconds(seconds), scopes);
    }

    internal async Task<CloudflareAccount[]> AccountsAsync(CloudflareGrant grant, string code, CancellationToken token)
    {
        bool Sensitive(string text) => text.Contains(grant.Access, StringComparison.Ordinal)
            || grant.Refresh is { } refresh && text.Contains(refresh, StringComparison.Ordinal)
            || text.Contains(secret, StringComparison.Ordinal) || text.Contains(code, StringComparison.Ordinal);
        var accounts = new Dictionary<string, CloudflareAccount>();
        for (var page = 1; page <= 20; page++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, $"https://api.cloudflare.com/client/v4/accounts?page={page}&per_page=50");
            request.Headers.Authorization = new("Bearer", grant.Access);
            var result = await SendAsync(request, token);
            if (result["success"]?.GetValueKind() != JsonValueKind.True || result["result"] is not JsonArray { Count: <= 50 } list)
                throw Failed();
            foreach (var node in list)
            {
                if (node is not JsonObject item || SessionWait.Text(item["id"]) is not { Length: 32 } id || !id.All(char.IsAsciiHexDigit)
                    || SessionWait.Text(item["name"]) is not { Length: > 0 and <= 512 } name || name.Any(char.IsControl)
                    || Sensitive(id) || Sensitive(name) || !accounts.TryAdd(id, new(id, name))) throw Failed();
            }
            if (result["result_info"] is JsonObject info && SessionWait.Number(info["total_pages"]) is { } pages
                ? page >= pages : list.Count < 50)
            {
                if (accounts.Count == 0) throw new AccountError(403, "no_accounts");
                return accounts.Values.ToArray();
            }
        }
        throw Failed();
    }

    internal async Task<bool> RevokeAsync(CloudflareGrant grant)
    {
        var success = true;
        foreach (var value in new[] { grant.Refresh, grant.Access })
        {
            if (value is null) continue;
            using var request = Form("revoke", new() { ["token"] = value });
            try
            {
                using var response = await http.SendAsync(request);
                success &= response.IsSuccessStatusCode;
            }
            catch (Exception error) when (error is HttpRequestException or OperationCanceledException or IOException) { success = false; }
        }
        return success;
    }
}
