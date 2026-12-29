using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Accounts;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Tests.Hosted;

public sealed partial class CloudConnectionTests
{
    private sealed class GitHubMock : HttpMessageHandler
    {
        internal const string ClientId = "Iv23SyntheticClient";
        internal const string Secret = "synthetic-github-client-secret";
        private const string Code = "synthetic-github-code";
        internal static readonly string Access = "ghs_540_" + new string('x', 1024) + ".synthetic.";
        private const string UserAccess = "ghu_synthetic-user-token";
        private const string Callback = "https://" + Apex + "/connections/github/callback";
        private readonly RSA key = RSA.Create(2048);
        internal string PrivateKeyPem => key.ExportRSAPrivateKeyPem();
        private string? challenge;
        internal bool MissingPermission, Hidden, Suspended, OmitTokenRepositories, ExtraPermissions, ExtraRepository, Removed;
        internal string Role = "admin";
        internal int OwnerUserId = 9001;
        internal int ExtraRepositories;
        internal HttpStatusCode? Status;
        internal List<JsonObject> TokenRequests = [];
        private readonly Dictionary<string, (JsonObject Repository, bool Membership)> tokens = [];
        private JsonObject Permissions => new()
        {
            ["workflows"] = "write", ["contents"] = MissingPermission ? "read" : "write", ["pull_requests"] = "write", ["metadata"] = "read", ["members"] = "read",
        };
        internal static void Safe(string text)
        {
            foreach (var value in new[] { Secret, Code, Access, UserAccess, "BEGIN RSA PRIVATE KEY" }) Assert.DoesNotContain(value, text);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) key.Dispose();
            base.Dispose(disposing);
        }

        internal string Authorize(Uri url)
        {
            Assert.Equal("https://github.com/login/oauth/authorize", url.GetLeftPart(UriPartial.Path));
            var query = QueryHelpers.ParseQuery(url.Query);
            Assert.Equal(ClientId, query["client_id"].ToString());
            Assert.Equal(Callback, query["redirect_uri"].ToString());
            Assert.False(query.ContainsKey("scope"));
            Assert.Equal("S256", query["code_challenge_method"].ToString());
            challenge = query["code_challenge"].ToString();
            return Callback + "?code=" + Code + "&state=" + query["state"];
        }

        private void CheckJwt(string jwt)
        {
            var parts = jwt.Split('.');
            Assert.Equal(3, parts.Length);
            Assert.True(key.VerifyData(Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]), WebEncoders.Base64UrlDecode(parts[2]),
                HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
            var claims = JsonNode.Parse(WebEncoders.Base64UrlDecode(parts[1]))!;
            Assert.Equal(ClientId, (string?)claims["iss"]);
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            Assert.InRange((long)claims["iat"]!, now - 120, now);
            Assert.InRange((long)claims["exp"]!, now, now + 600);
        }

        private static JsonObject Owner(bool org) => new() { ["id"] = org ? 9100 : 9001, ["login"] = org ? "octo-org" : "octo-dev" };
        private JsonObject Installation(bool org) => new()
        {
            ["id"] = org ? 9301 : 9302, ["app_id"] = 540, ["account"] = Owner(org), ["target_id"] = org ? 9100 : 9001,
            ["target_type"] = org ? "Organization" : "User", ["permissions"] = Permissions,
            ["suspended_at"] = Suspended ? DateTimeOffset.UtcNow : null,
        };
        private static JsonObject Repository(bool org, int id)
        {
            var name = id switch { 9201 => "notes", 9202 => "sandbox", _ => "extra-" + id };
            return new() { ["id"] = id, ["owner"] = Owner(org), ["name"] = name, ["full_name"] = (org ? "octo-org/" : "octo-dev/") + name };
        }
        private static HttpResponseMessage Json(JsonObject value, HttpStatusCode status = HttpStatusCode.OK) =>
            new(status) { Content = new StringContent(value.ToJsonString(), Encoding.UTF8, "application/json") };

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var uri = request.RequestUri!;
            Assert.Equal("https", uri.Scheme);
            if (uri.Host == "github.com")
            {
                Assert.Equal("/login/oauth/access_token", uri.AbsolutePath);
                var form = QueryHelpers.ParseQuery(await request.Content!.ReadAsStringAsync(cancellationToken));
                Assert.Equal(ClientId, form["client_id"].ToString());
                Assert.Equal(Secret, form["client_secret"].ToString());
                Assert.Equal(Callback, form["redirect_uri"].ToString());
                Assert.Equal(Code, form["code"].ToString());
                Assert.Equal(challenge, AccountSecrets.Challenge(form["code_verifier"].ToString()));
                challenge = null;
                return Json(new() { ["access_token"] = UserAccess, ["token_type"] = "bearer", ["expires_in"] = 28800 });
            }
            Assert.Equal("api.github.com", uri.Host);
            Assert.Equal("Bearer", request.Headers.Authorization!.Scheme);
            var bearer = request.Headers.Authorization.Parameter!;
            var path = Uri.UnescapeDataString(uri.AbsolutePath);
            var org = path.Contains("/9301");
            if (path.StartsWith("/app")) CheckJwt(bearer);
            else if (path.StartsWith("/user")) Assert.Equal(UserAccess, bearer);
            if (Status is { } failure) return Json(new() { ["message"] = Secret }, failure);
            HttpResponseMessage Page(string name, params JsonObject[] items)
            {
                var query = QueryHelpers.ParseQuery(uri.Query);
                var page = query.TryGetValue("page", out var number) ? int.Parse(number.ToString()) : 1;
                var size = int.Parse(query["per_page"].ToString());
                return Json(new() { ["total_count"] = items.Length, [name] = new JsonArray(items.Skip((page - 1) * size).Take(size).ToArray()) });
            }
            switch (path)
            {
                case "/app": return Json(new() { ["client_id"] = ClientId, ["slug"] = "test-app", ["id"] = 540, ["permissions"] = Permissions });
                case "/users/test-app[bot]": return Json(new() { ["login"] = "test-app[bot]", ["id"] = 5409, ["type"] = "Bot" });
                case "/user": return Json(Owner(false));
                case "/user/installations":
                    var resultPage = Page("installations", Hidden ? [Installation(false)] : [Installation(true), Installation(false)]);
                    resultPage.Headers.Add("X-GitHub-SSO", "partial-results; organizations=42");
                    return resultPage;
                case "/app/installations/9301" or "/app/installations/9302": return Json(Installation(org));
                case "/user/installations/9301/repositories":
                    return Page("repositories", [Repository(true, 9201), .. Enumerable.Range(10001, ExtraRepositories).Select(i => Repository(true, i))]);
                case "/user/installations/9302/repositories": return Page("repositories", Repository(false, 9202));
                case "/orgs/octo-org/memberships/octo-dev":
                    Assert.True(tokens[bearer].Membership);
                    goto case "/user/memberships/orgs/octo-org";
                case "/user/memberships/orgs/octo-org":
                    return Json(new() { ["state"] = "active", ["role"] = Role, ["organization"] = Owner(true), ["user"] = new JsonObject { ["id"] = OwnerUserId } });
                case "/installation/repositories": return Page("repositories", tokens[bearer].Repository.DeepClone().AsObject());
                case "/app/installations/9301/access_tokens" or "/app/installations/9302/access_tokens":
                {
                    Assert.Equal(HttpMethod.Post, request.Method);
                    var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!.AsObject();
                    TokenRequests.Add(body);
                    var id = (int)Assert.Single(body["repository_ids"]!.AsArray())!;
                    if (Removed || id != (org ? 9201 : 9202)) return Json(new(), HttpStatusCode.UnprocessableEntity);
                    var permissions = body["permissions"]!.DeepClone().AsObject();
                    // Private PRs need readable base and head refs.
                    if ((string?)permissions["pull_requests"] == "write") Assert.Contains((string?)permissions["contents"], new[] { "read", "write" });
                    permissions["metadata"] = "read";
                    if (ExtraPermissions) permissions["workflows"] = "write";
                    var access = Access + TokenRequests.Count;
                    var repository = Repository(org, id);
                    tokens.Add(access, (repository, permissions.ContainsKey("members")));
                    var result = new JsonObject { ["token"] = access, ["expires_at"] = DateTimeOffset.UtcNow.AddHours(1), ["permissions"] = permissions };
                    if (!OmitTokenRepositories) result["repositories"] = ExtraRepository ? new JsonArray(repository, Repository(org, 9203)) : new JsonArray(repository);
                    return Json(result, HttpStatusCode.Created);
                }
                default: throw new InvalidOperationException(path);
            }
        }
    }
}
