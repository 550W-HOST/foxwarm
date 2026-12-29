using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Postgres;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed partial class CloudConnectionTests
{
    private const string Apex = "cloud.example.test";
    private const string Host = "default." + Apex;
    private const string Other = "second." + Apex;
    private const string Agent = "main";
    private static readonly string Target = new('a', 32);
    private static readonly CloudflareRegistration Client = new(new("https://" + Apex), "test-client", ["account-settings.read", "workers-scripts.write", "offline_access"], null, false);
    private static readonly AccountSite Site = new(Client.Origin, "https://{slug}." + Apex + "/mount", null, null);

    private sealed class Cloudflare : HttpMessageHandler
    {
        internal string? Challenge;
        internal bool IssueRefresh = true;
        internal string Scopes = string.Join(' ', Client.Scopes);
        internal bool RejectVerifier;
        internal bool DropResponse;
        internal int Expires = 60;
        internal int Renewals;
        internal int Exchanges;
        internal int Revocations;
        internal TaskCompletionSource? Block;
        internal readonly TaskCompletionSource Started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal const string Secret = "synthetic-client-secret";
        internal const string Code = "synthetic-authorization-code";
        internal const string Access = "synthetic-access-token-";
        internal const string Refresh = "synthetic-refresh-token-";

        internal static void Safe(string content)
        {
            foreach (var value in new[] { Secret, Code, Access, Refresh }) Assert.DoesNotContain(value, content);
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            static HttpResponseMessage Json(JsonObject body, HttpStatusCode status = HttpStatusCode.OK) =>
                new(status) { Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json") };
            if (request.RequestUri!.Host == "api.cloudflare.com")
            {
                Assert.Equal("/client/v4/accounts", request.RequestUri.AbsolutePath);
                Assert.Equal("Bearer " + Access + Renewals, request.Headers.Authorization!.ToString());
                var first = QueryHelpers.ParseQuery(request.RequestUri.Query)["page"] == "1";
                return Json(new()
                {
                    ["success"] = true, ["result_info"] = new JsonObject { ["total_pages"] = 2 },
                    ["result"] = new JsonArray(new JsonObject { ["id"] = first ? new string('b', 32) : Target, ["name"] = first ? "Other" : "Team" }),
                });
            }
            Assert.Equal("dash.cloudflare.com", request.RequestUri.Host);
            Assert.Equal("Basic " + Convert.ToBase64String(Encoding.ASCII.GetBytes(Client.ClientId + ":" + Secret)), request.Headers.Authorization!.ToString());
            var form = QueryHelpers.ParseQuery(await request.Content!.ReadAsStringAsync(cancellationToken));
            if (request.RequestUri.AbsolutePath == "/oauth2/revoke")
            {
                Assert.Contains(form["token"].ToString(), new[] { Refresh + Renewals, Access + Renewals });
                Revocations++;
                return Json(new());
            }
            Assert.Equal("/oauth2/token", request.RequestUri.AbsolutePath);
            if (form["grant_type"] == "authorization_code")
            {
                Assert.Equal(Client.Callback, form["redirect_uri"].ToString());
                Assert.Equal(Code, form["code"].ToString());
                Exchanges++;
                if (RejectVerifier || Challenge != AccountSecrets.Challenge(form["code_verifier"].ToString()))
                    return Json(new() { ["error"] = "invalid_grant", ["description"] = Code + Secret }, HttpStatusCode.BadRequest);
            }
            else
            {
                Assert.Equal("refresh_token", form["grant_type"].ToString());
                Assert.Equal(Refresh + Renewals, form["refresh_token"].ToString());
                Renewals++;
                Started.TrySetResult();
                if (Block is not null) await Block.Task.WaitAsync(cancellationToken);
                if (DropResponse) throw new HttpRequestException(Secret + Refresh);
            }
            return Json(new()
            {
                ["token_type"] = "Bearer", ["expires_in"] = Expires, ["access_token"] = Access + Renewals,
                ["refresh_token"] = IssueRefresh ? Refresh + Renewals : null,
                ["scope"] = Scopes,
            });
        }
    }

    private sealed record Reply(JsonObject Data, string? Cookie)
    {
        internal string Url => (string)Data["url"]!;
        internal string Ticket => Url.Split('#')[1].Split('=')[1];
        internal Guid Id => Guid.Parse((string)Data["id"]!);
        internal Guid Version => Guid.Parse((string)Data["version"]!);
        internal JsonObject Reference => new() { ["id"] = Id, ["version"] = Version };
    }

    private sealed class Fixture(HostedTestDatabase database) : IAsyncDisposable
    {
        internal readonly HostedTestDatabase Db = database;
        internal readonly Cloudflare Peer = new();
        internal GitHubMock? GitHub;
        private static readonly GitHubRegistration App = new(Client.Origin, GitHubMock.ClientId, null, null);
        internal readonly Guid Admin = Guid.NewGuid();
        internal readonly Guid Different = Guid.NewGuid();
        internal readonly string Browser = "fwlogin_" + AccountSecrets.New();
        internal readonly string OtherBrowser = "fwlogin_" + AccountSecrets.New();
        internal readonly string SiteCookie = "__Host-foxwarm_account=" + AccountSecrets.New();
        internal readonly string DifferentCookie = "__Host-foxwarm_account=" + AccountSecrets.New();
        internal readonly List<TenantConnections> Owners = [];
        private readonly ServiceProvider services = new ServiceCollection().AddLogging().BuildServiceProvider();
        internal TenantDb Tenant = null!;
        internal TenantConnections Connections = null!;
        private TenantAccounts accounts = null!;
        private AccountServer apex = null!;

        internal static async Task<Fixture> OpenAsync(bool github = false)
        {
            var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
            var f = new Fixture(db);
            await db.ExecuteOwnerAsync($"""
                WITH t AS (INSERT INTO tenants(name) VALUES ('second') RETURNING tenant_id)
                    INSERT INTO tenant_leases(tenant_id) SELECT tenant_id FROM t;
                INSERT INTO tenant_hostnames(hostname,tenant_id,kind) SELECT name||'.{Apex}',tenant_id,'primary' FROM tenants;
                INSERT INTO accounts(account_id,display_name) VALUES ('{f.Admin}','Admin'),('{f.Different}','Other');
                INSERT INTO tenant_members(tenant_id,account_id) SELECT tenant_id,account_id FROM tenants CROSS JOIN accounts;
                """);
            var store = new AccountStore(db.OpenApp(db.AccountsConnectionString), Site);
            foreach (var (cookie, actor) in new[] { (f.SiteCookie, f.Admin), (f.DifferentCookie, f.Different) })
                await db.ScalarAsync("INSERT INTO account_sessions(digest,account_id) VALUES ($1,$2)", AccountSecrets.Hash(cookie.Split('=')[1]), actor);
            if (github) f.GitHub = new();
            f.apex = new AccountServer(Site, store, [], cloudflare: Client, githubApp: github ? App : null);
            await f.TakeOverAsync("one");
            return f;
        }

        internal async Task TakeOverAsync(string replica, string name = "default", bool cloudflare = true)
        {
            var id = await Db.TenantIdAsync(name);
            Tenant = new TenantDb(Db.OpenApp(), id, await Db.TakeLeaseAsync(id, replica));
            var keys = new HostedKeyRing(Tenant, HostedTestBackend.Kek).OpenOrCreate();
            GitHubClient? github = null;
            if (GitHub is not null)
            {
                var key = System.Security.Cryptography.RSA.Create();
                key.ImportFromPem(GitHub.PrivateKeyPem);
                github = new(App, GitHubMock.Secret, key, new HttpClient(GitHub, false));
            }
            Connections = new TenantConnections(Tenant, keys, cloudflare ? new(Client, Cloudflare.Secret, new HttpClient(Peer, false)) : null, github);
            Owners.Add(Connections);
            accounts = new TenantAccounts(Tenant, Client.Origin, name, 443);
            Tenant.Write(tx =>
            {
                tx.Execute("INSERT INTO agent_files(agent,path,kind,generation) VALUES ($1,'','dir',1) ON CONFLICT DO NOTHING", Agent);
                foreach (var login in new[] { Browser, OtherBrowser })
                    tx.Execute("INSERT INTO tenant_login_tokens(digest,account_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", AccountSecrets.Hash(login), Admin);
                return true;
            });
        }

        internal async Task<Reply> Call(string action, JsonObject? body = null, string? cookie = null, int status = 200,
            string host = Host, string? login = null, string provider = "cloudflare")
        {
            var context = new DefaultHttpContext { RequestServices = services };
            var request = context.Request;
            request.Method = action == "list" ? "GET" : "POST";
            request.Scheme = "https";
            request.Host = new HostString(host);
            request.Headers.Origin = "https://" + host;
            request.Path = (host == Apex ? "/connections/" : "/api/setup/connections/") + provider + "/" + action;
            request.Headers.Cookie = host == Apex ? cookie ?? SiteCookie : "foxwarm_token=" + (login ?? Browser) + "; " + cookie;
            request.ContentType = "application/json";
            request.Body = new MemoryStream(Encoding.UTF8.GetBytes((body ?? new()).ToJsonString()));
            using var output = new MemoryStream();
            context.Response.Body = output;
            if (host == Apex) await apex.DispatchAsync(context);
            else
            {
                using var current = await accounts.AuthenticateAsync(context);
                Assert.NotNull(current);
                await Connections.DispatchAsync(context);
            }
            var text = Encoding.UTF8.GetString(output.ToArray());
            Cloudflare.Safe(text);
            GitHubMock.Safe(text);
            Assert.True(context.Response.StatusCode == status, $"{action} returned {context.Response.StatusCode}: {text}");
            return new(JsonNode.Parse(text)!.AsObject(), context.Response.Headers.SetCookie.FirstOrDefault()?.Split(';')[0]);
        }

        internal async Task<(Reply Start, Reply Consent, JsonObject Callback)> Begin(JsonObject? prior = null)
        {
            var start = await Call("authorize", prior);
            var consent = await Call("start", new() { ["ticket"] = start.Ticket }, host: Apex);
            var query = QueryHelpers.ParseQuery(new Uri(consent.Url).Query);
            Peer.Challenge = query["code_challenge"].ToString();
            Assert.Equal("S256", query["code_challenge_method"].ToString());
            Assert.Equal(Client.Callback, query["redirect_uri"].ToString());
            return (start, consent, new() { ["state"] = query["state"].ToString(), ["code"] = Cloudflare.Code });
        }

        internal async Task<Reply> Candidate(JsonObject? prior = null, int status = 200)
        {
            var (start, consent, callback) = await Begin(prior);
            var handoff = await Call("callback", callback, SiteCookie + "; " + consent.Cookie, host: Apex);
            return await Call("complete", new() { ["ticket"] = handoff.Ticket }, start.Cookie, status);
        }

        internal Task<Reply> Confirm(Reply candidate) => Call("confirm", new()
        {
            ["candidate"] = (string)candidate.Data["candidate"]!, ["accountId"] = Target, ["agents"] = new JsonArray(Agent),
        });

        public async ValueTask DisposeAsync()
        {
            foreach (var owner in Owners) owner.Dispose();
            Peer.Dispose();
            GitHub?.Dispose();
            await services.DisposeAsync();
            await Db.DisposeAsync();
        }
    }
}
