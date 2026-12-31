using System.Diagnostics;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Accounts;
using Foxwarm.Hosted.Operator;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Secrets;
using Xunit;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
public sealed class AccountProcessTests
{
    private const string Apex = "cloud.example.test";
    private const string Tenant = "alpha." + Apex;
    private const string Alias = "alias.example.test";

    // A previously sealed record in the original storage format. The replica, which can be
    // the native executable, must be able to open it and persist an administrator's edit.
    private static async Task SeedConnectionAsync(HostedTestDatabase db, string key, Guid creator)
    {
        var tenant = await db.TenantIdAsync("alpha");
        var context = new TenantDb(db.OpenApp(), tenant, await db.TakeLeaseAsync(tenant));
        var keys = new HostedKeyRing(context, KeyEncryptionKey.Load(key)).OpenOrCreate();
        var id = Guid.NewGuid();
        var account = new string('a', 32);
        var registration = new CloudflareRegistration(new("https://" + Apex), "cf-client",
            ["account-settings.read", "workers-scripts.write"], null, false);
        context.Write(tx =>
        {
            var authority = (Guid)tx.Scalar("SELECT foxwarm_connection_admin($1)", creator)!;
            var original = $$"""
                {"Creator":"{{creator}}","Authority":"{{authority}}","Registration":"{{registration.Identity}}",
                 "Accounts":[{"Id":"{{account}}","Name":"Sample"}],
                 "Grant":{"Access":"synthetic-bearer","Refresh":null,"Expires":"{{DateTimeOffset.UtcNow.AddHours(1):O}}",
                          "Scopes":["account-settings.read","workers-scripts.write"]},
                 "Pending":null,"Account":"{{account}}","Agents":{},"Version":"{{Guid.NewGuid()}}","Paused":false,"Refreshing":false}
                """;
            var data = DekRotationCipher.Wrap(keys, $"connections/{tenant}/cloudflare/{id}", Encoding.UTF8.GetBytes(original));
            return tx.Execute("INSERT INTO tenant_connections(id,provider,key_id,data) VALUES ($1,'cloudflare',$2,$3)", id, keys.KeyId, data);
        });
        await db.ScalarAsync("UPDATE tenant_leases SET state='released' WHERE tenant_id=$1", tenant);
    }

    private sealed record Reply(int Status, string Text, Uri? Location, string[] Cookies)
    {
        internal JsonNode Json => JsonNode.Parse(Text)!;
        internal string Cookie(string name) => Cookies.Single(value => value.StartsWith(name + "=", StringComparison.Ordinal)).Split(';')[0];
        internal string Grant => Location!.Fragment["#grant=".Length..];
    }

    private sealed class Service : IDisposable
    {
        private readonly Process process;
        private readonly Task<string> stderr;

        internal Service(string root, string command, string database, string? key, AccountOAuthProvider? provider = null)
        {
            var info = new ProcessStartInfo(Path.Combine(Environment.GetEnvironmentVariable("DOTNET_ROOT")!, "dotnet"))
            { WorkingDirectory = root, RedirectStandardError = true, UseShellExecute = false };
            info.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "Foxwarm.dll"));
            info.ArgumentList.Add(command);
            info.ArgumentList.Add("serve");
            foreach (var name in info.Environment.Keys.Where(k => k.StartsWith("FOXWARM_")).ToArray()) info.Environment.Remove(name);
            info.Environment["FOXWARM_DATABASE_URL"] = database;
            info.Environment["FOXWARM_DATA_DIR"] = Path.Combine(root, command);
            info.Environment["FOXWARM_DEPLOYMENT_CONFIG"] = Path.Combine(root, "deployment.yaml");
            if (key is not null) info.Environment["FOXWARM_KEK_FILE"] = key;
            info.Environment["DOTNET_GCHeapHardLimit"] = "0x20000000";
            if (provider is not null)
            {
                info.Environment["SSL_CERT_FILE"] = provider.Trust;
                info.Environment["https_proxy"] = info.Environment["HTTPS_PROXY"] = provider.Proxy;
                info.Environment["no_proxy"] = info.Environment["NO_PROXY"] = "";
            }
            process = Process.Start(info)!;
            stderr = process.StandardError.ReadToEndAsync();
        }

        internal async Task ReadyAsync(Func<Task<Reply>> probe)
        {
            var start = Stopwatch.StartNew();
            do
            {
                if (process.HasExited) throw new InvalidOperationException(await stderr);
                try { if ((await probe()).Status == 401) return; }
                catch (HttpRequestException) { }
                await Task.Delay(100);
            } while (start.Elapsed < TimeSpan.FromSeconds(20));
            throw new TimeoutException("The listener did not become ready.");
        }

        public void Dispose()
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            process.WaitForExit(5000);
            process.Dispose();
        }
    }

    [Fact]
    public async Task OAuthApprovalTenantExchangeAndLiveRemovalAcrossProcesses()
    {
        await using var harness = await ReplicaProcessHarness.CreateAsync();
        var db = harness.Database;
        using var root = new TempDirectory();
        await using var provider = new AccountOAuthProvider(root.Path);
        using var http = new HttpClient(new HttpClientHandler { UseCookies = false, AllowAutoRedirect = false, UseProxy = false });
        var key = Path.Combine(root.Path, "kek");
        InstanceKeys.OpenOrCreate(key);
        var secret = Path.Combine(root.Path, "secret");
        await File.WriteAllTextAsync(secret, "client-secret");
        var connectionSecret = Path.Combine(root.Path, "cloudflare-secret");
        var accountsPort = ChildListenerPorts.Sample();
        var opPort = ChildListenerPorts.Sample();
        while (accountsPort == opPort) opPort = ChildListenerPorts.Sample();
        var config = $$"""
            url: 'https://{slug}.{{Apex}}/base'
            previewDomain: previews.{{Apex}}
            accounts:
              url: 'https://{{Apex}}'
              port: {{accountsPort}}
              trustedProxies: ['127.0.0.0/8', '192.0.2.0/24']
              github: {clientId: github-client, clientSecretFile: '{{secret}}'}
              google: {clientId: google-client, clientSecretFile: '{{secret}}'}
              cloudflare: {clientId: cf-client, scopes: [workers-scripts.write, account-settings.read], clientSecretFile: '{{connectionSecret}}'}
            operator:
              url: 'https://ops.{{Apex}}'
              port: {{opPort}}
              tenantDefaults:
                limits: {agentStoreFiles: 200}
            """;
        await File.WriteAllTextAsync(Path.Combine(root.Path, "deployment.yaml"), "bot: {httpHost: 127.0.0.1}\nhealth: {port: 3002}\nblobs: {backend: postgres}\n" + config);
        using var accounts = new Service(root.Path, "accounts", db.AccountsConnectionString, null, provider);
        using var op = new Service(root.Path, "operator", db.OperatorConnectionString, key);
        var bearer = await OperatorStore.IssueAsync(db.OpenOwner(), default);
        async Task<Reply> Call(int port, string host, string method, string path, string? cookie = null,
            string? json = null, string? origin = null, string? credential = null, string? forwarded = null)
        {
            using var request = new HttpRequestMessage(new HttpMethod(method), $"http://127.0.0.1:{port}" + path);
            request.Headers.Host = host;
            if (forwarded is not null) request.Headers.Add("X-Forwarded-For", forwarded);
            if (credential is not null) request.Headers.Authorization = new("Bearer", credential);
            if (origin is not null) request.Headers.Add("Origin", origin);
            if (cookie is not null) request.Headers.Add("Cookie", cookie);
            if (json is not null) request.Content = new StringContent(json, Encoding.UTF8, "application/json");
            using var response = await http.SendAsync(request);
            var cookies = response.Headers.TryGetValues("Set-Cookie", out var values) ? values.ToArray() : [];
            return new((int)response.StatusCode, await response.Content.ReadAsStringAsync(), response.Headers.Location, cookies);
        }
        Task<Reply> Account(string path, string? cookie = null) => Call(accountsPort, Apex, "GET", path, cookie);
        Task<Reply> Submit(string cookie, string slug) => Call(accountsPort, Apex, "POST", "/api/applications", cookie,
            new JsonObject { ["slug"] = slug, ["note"] = "Please approve" }.ToJsonString(), "https://" + Apex);
        Task<Reply> Operator(string path, string? json = null) => Call(opPort, "ops." + Apex, json is null ? "GET" : "POST", "/operator/v1" + path, json: json, credential: bearer);
        await accounts.ReadyAsync(() => Account("/api/me"));
        // A single client can rotate interface IDs and forge a left prefix,
        // but cannot consume the budget of another client behind the ingress.
        Task<Reply> BehindProxy(string address) => Call(accountsPort, Apex, "GET", "/signin?provider=github", forwarded: address);
        for (var i = 1; i <= 120; i++)
            Assert.Equal(302, (await BehindProxy($"203.0.113.{i}, 2001:db8::a:{i:x}, 192.0.2.12")).Status);
        Assert.Equal(429, (await BehindProxy("2001:db8::1")).Status);
        Assert.Equal(302, (await BehindProxy("198.51.100.9")).Status);
        await op.ReadyAsync(() => Call(opPort, "ops." + Apex, "GET", "/operator/v1/applications"));
        async Task<(string Callback, string Cookie)> Start(string service, string code, string target = "")
        {
            var start = await Account("/signin?provider=" + service + target);
            Assert.True(start.Status == 302, start.Text);
            return (provider.Authorize(start.Location!, code), start.Cookie("__Host-foxwarm_oauth"));
        }
        async Task<Reply> SignIn(string service, string code, string target = "")
        {
            var (callback, cookie) = await Start(service, code, target);
            var result = await Account(callback, cookie);
            Assert.True(result.Status == 302, result.Status + " " + result.Text);
            return result;
        }
        Assert.Equal(404, (await Call(accountsPort, Tenant, "GET", "/api/me")).Status);
        Assert.Equal(400, (await Account("/signin?provider=github&tenant=alpha&return=%2F%2Fevil.test")).Status);
        Assert.Equal(400, (await Account("/signin?provider=github&tenant=alpha&host=a.previews." + Apex)).Status);
        var (path, flow) = await Start("github", "alice");
        Assert.Equal(400, (await Account(path)).Status);
        Assert.Equal(400, (await Account(path.Replace("github", "google"), flow)).Status);
        var signedIn = await Account(path, flow);
        Assert.True(signedIn.Status == 302, signedIn.Text);
        Assert.Equal(400, (await Account(path, flow)).Status);
        var alice = signedIn.Cookie("__Host-foxwarm_account");
        var policy = signedIn.Cookies.Single(c => c.StartsWith(alice, StringComparison.Ordinal)).ToLowerInvariant();
        foreach (var part in new[] { "secure", "httponly", "samesite=lax", "path=/", "max-age=2592000" }) Assert.Contains(part, policy);
        Assert.DoesNotContain("domain=", policy);
        var me = (await Account("/api/me", alice)).Json;
        var aliceId = (string)me["account"]!["id"]!;
        Assert.Equal("Alice", (string?)me["account"]!["identities"]![0]!["value"]);
        Assert.Empty(me["spaces"]!.AsArray());
        Assert.Equal("https://{slug}." + Apex + "/base", (string?)me["tenantUrl"]);
        // The account pages are the WebUI build's fixed static files, served signed in or not.
        var page = await Account("/?error=not_a_member");
        Assert.Equal(200, page.Status);
        Assert.Contains("./accounts/accounts.js", page.Text);
        Assert.Equal(200, (await Account("/accounts/accounts.js")).Status);
        Assert.Equal(200, (await Account("/accounts/accounts.css")).Status);
        Assert.Equal(404, (await Account("/accounts/index.html")).Status);
        Assert.Equal(404, (await Call(accountsPort, Tenant, "GET", "/")).Status);
        Assert.Equal(403, (await Call(accountsPort, Apex, "POST", "/api/applications", alice, "{}")).Status);
        Assert.Equal(403, (await Call(accountsPort, Apex, "POST", "/api/signout", alice, origin: "https://" + Tenant)).Status);
        Assert.Equal(400, (await Submit(alice, "preview")).Status);
        Assert.Equal(400, (await Operator("/tenants", "{\"slug\":\"preview\"}")).Status);
        Assert.Equal(400, (await Operator("/tenants", "{\"slug\":\"previews\"}")).Status);
        var raced = (await Submit(alice, "beta")).Json["id"];
        Assert.Equal(409, (await Submit(alice, "alpha")).Status);
        Assert.Equal(201, (await Operator("/tenants", "{\"slug\":\"beta\"}")).Status);
        Assert.Equal(409, (await Operator($"/applications/{raced}/approve", "{}")).Status);
        Assert.Equal("pending", (string?)(await Account("/api/me", alice)).Json["application"]!["state"]);
        Assert.Equal(200, (await Operator($"/applications/{raced}/reject", "{}")).Status);
        Assert.Equal(409, (await Submit(alice, "beta")).Status);
        var application = (await Submit(alice, "alpha")).Json["id"];
        var pending = Assert.Single((await Operator("/applications?state=pending")).Json.AsArray());
        Assert.Equal(aliceId, (string?)pending!["account"]!["id"]);
        var approval = await Operator($"/applications/{application}/approve", "{}");
        Assert.True(approval.Status == 200, approval.Text);
        Assert.Null(approval.Json["setupToken"]);
        Assert.Equal(409, (await Operator($"/applications/{application}/approve", "{}")).Status);
        Assert.Equal(200, (int)(await Operator("/tenants/alpha")).Json["limits"]!["agentStoreFiles"]!);
        Assert.Equal("alpha", (string?)(await Account("/api/me", alice)).Json["spaces"]![0]!["slug"]);
        Assert.Equal("/?error=not_a_member", (await Account("/signin?provider=github&tenant=alpha&host=evil.test", alice)).Location!.OriginalString);
        await db.ExecuteOwnerAsync($"INSERT INTO tenant_hostnames(hostname,tenant_id,kind) SELECT '{Alias}',tenant_id,'custom' FROM tenants WHERE name='alpha'");
        File.Delete(secret); // Only the account site needs the sign-in secrets.
        await File.WriteAllTextAsync(connectionSecret, "synthetic-connection-secret");
        await SeedConnectionAsync(db, key, Guid.Parse(aliceId!));
        var replica = await harness.StartAsync("replica", new Dictionary<string, string> { ["FOXWARM_KEK_FILE"] = key }, extraConfig: config);
        Task<Reply> Exchange(string grant, string host = Tenant) => Call(replica.FrontPort, host, "POST", "/base/api/auth", json: new JsonObject { ["grant"] = grant }.ToJsonString());
        Task<Reply> Api(string login, string path = "/auth/session", string method = "GET", string? json = null) =>
            Call(replica.FrontPort, Tenant, method, "/base/api" + path, "foxwarm_token=" + login, json, "https://" + Tenant);
        const string members = "/setup/members";
        const string target = "&tenant=alpha&host=" + Tenant + "&return=%2Fbase%2Fhello%3Fref%3D1";
        Assert.Equal(404, (await Call(replica.FrontPort, Apex, "GET", "/base/api/auth/methods")).Status);
        var methods = (await Call(replica.FrontPort, Tenant, "GET", "/base/api/auth/methods")).Json;
        Assert.Equal("https://" + Apex, (string?)methods["accountsUrl"]);
        Assert.True((bool)methods["hosted"]!);
        var expired = await Account("/api/spaces/alpha/enter", alice);
        await db.ExecuteOwnerAsync("UPDATE account_signin_grants SET expires_at=now()-interval '1 minute'");
        Assert.Equal(401, (await Exchange(expired.Grant)).Status);
        var enter = await Account("/signin?provider=github" + target, alice);
        Assert.Equal("https://" + Tenant + "/base/login.html", enter.Location!.GetLeftPart(UriPartial.Path));
        Assert.Equal(401, (await Exchange(enter.Grant, Alias)).Status);
        Assert.Equal(401, (await Exchange(enter.Grant, "beta." + Apex)).Status);
        var attempts = await Task.WhenAll(Exchange(enter.Grant), Exchange(enter.Grant));
        Assert.Equal([200, 401], attempts.Select(r => r.Status).Order());
        var exchange = attempts.Single(r => r.Status == 200);
        Assert.Empty(exchange.Cookies);
        Assert.Null(exchange.Json["instanceToken"]);
        Assert.Equal("/base/hello?ref=1", (string?)exchange.Json["return"]);
        var first = (string)exchange.Json["loginToken"]!;
        Assert.Equal(aliceId, (string?)(await Api(first)).Json["accountId"]);
        const string connections = "/setup/connections/cloudflare";
        var initial = (await Api(first, connections)).Json;
        Assert.True((bool)initial["canConnect"]!);
        var saved = Assert.Single(initial["connections"]!.AsArray())!;
        Assert.Equal("active", (string?)saved["status"]);
        var patch = new JsonObject { ["id"] = (string)saved["id"]!, ["version"] = (string)saved["version"]!, ["paused"] = true };
        Assert.Equal(200, (await Api(first, connections + "/update", "POST", patch.ToJsonString())).Status);
        Assert.Equal("paused", (string?)(await Api(first, connections)).Json["connections"]![0]!["status"]);
        Assert.DoesNotContain("synthetic-bearer", replica.Output);
        var startConnection = await Api(first, connections + "/authorize", "POST", "{}");
        var ticket = new Uri((string)startConnection.Json["url"]!).Fragment["#ticket=".Length..];
        var consent = await Call(accountsPort, Apex, "POST", "/connections/cloudflare/start", alice,
            new JsonObject { ["ticket"] = ticket }.ToJsonString(), "https://" + Apex);
        var state = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(new Uri((string)consent.Json["url"]!).Query)["state"].ToString();
        var callbackPage = await Account("/connections/cloudflare/callback?state=" + state + "&code=private-code");
        Assert.Equal(200, callbackPage.Status);
        Assert.DoesNotContain("private-code", callbackPage.Text);
        var declined = await Call(accountsPort, Apex, "POST", "/connections/cloudflare/callback",
            alice + "; " + consent.Cookie("__Host-foxwarm_connection"), new JsonObject { ["state"] = state, ["error"] = "access_denied" }.ToJsonString(), "https://" + Apex);
        var back = new Uri((string)declined.Json["url"]!);
        Assert.Equal("https://" + Tenant + "/base/", back.GetLeftPart(UriPartial.Path));
        var deniedConnection = await Call(replica.FrontPort, Tenant, "POST", "/base/api" + connections + "/complete",
            "foxwarm_token=" + first + "; " + startConnection.Cookie("__Host-foxwarm_cloudflare"),
            new JsonObject { ["ticket"] = back.Fragment["#connection=".Length..] }.ToJsonString(), "https://" + Tenant);
        Assert.Equal("authorization_denied", (string?)deniedConnection.Json["code"]);
        Assert.DoesNotContain("synthetic-connection-secret", replica.Output);
        Assert.DoesNotContain(ticket, replica.Output);
        Assert.Equal(409, (await Api(first, members + "/" + aliceId, "DELETE")).Status);
        Assert.Equal(403, (await Call(replica.FrontPort, Tenant, "POST", "/base/api/auth/signout", "foxwarm_token=" + first, origin: "https://" + Apex)).Status);
        Task<Reply> Invite(string source, string value) => Api(first, members + "/invites", "POST", new JsonObject { ["provider"] = source, ["value"] = value }.ToJsonString());
        var pendingInvite = (await Invite("github", "dev")).Json["id"];
        Assert.Equal(409, (await Invite("github", "DEV")).Status);
        Assert.Equal(204, (await Api(first, members + "/invites/" + pendingInvite, "DELETE")).Status);
        const string chat = "shared-chat";
        const string other = "other-chat";
        foreach (var name in new[] { chat, other })
        {
            var created = await Api(first, "/sessions", "POST", new JsonObject { ["agentId"] = "main", ["sessionId"] = name }.ToJsonString());
            Assert.True(created.Status is 200 or 201, created.Text);
        }
        const string guestScope = """{"role":"guest","sessions":["shared-chat"]}""";
        Assert.Equal(409, (await Api(first, members + "/" + aliceId, "PATCH", guestScope)).Status);
        Assert.Equal(400, (await Api(first, members + "/invites", "POST", """{"provider":"github","value":"DEV","role":"guest","sessions":["*"]}""")).Status);
        Assert.Equal(201, (await Api(first, members + "/invites", "POST", """{"provider":"github","value":"DEV","role":"guest","sessions":["shared-chat"]}""")).Status);
        Assert.Equal(chat, (string?)(await Api(first, members)).Json["invites"]![0]!["sessions"]![0]);
        Assert.Equal(201, (await Api(first, "/agents", "POST", """{"agentId":"personal-assistant"}""")).Status);
        var template = await Api(first, "/agents", "POST", """
            {"agentId":"assistant-base","rules":[{"id":"rest","action":"deny"}]}
            """);
        Assert.True(template.Status == 201, template.Text);
        Assert.Equal(200, (await Api(first, "/agents/assistant-base", "PUT", """{"inheritable":true}""")).Status);
        Assert.Equal(204, (await Api(first, members + "/template", "PUT", """{"template":"assistant-base"}""")).Status);
        var invite = await Api(first, members + "/invites", "POST", """
            {"provider":"google","value":"guest@EXAMPLE.test","role":"member","agents":["main"],"personalAssistant":true}
            """);
        Assert.True(invite.Status == 201, invite.Text);
        var (wrong, preauth) = await Start("google", "wrongnonce");
        Assert.Equal(502, (await Account(wrong, preauth)).Status);
        var refused = await SignIn("google", "unverified", target);
        Assert.Equal("/?error=not_a_member", refused.Location!.OriginalString);
        var visitor = await SignIn("google", "verified", target);
        var second = (string)(await Exchange(visitor.Grant)).Json["loginToken"]!;
        var entries = await Task.WhenAll(Api(second), Api(second), Api(second));
        var visitorId = (string)entries[0].Json["accountId"]!;
        var assistant = (string)entries[0].Json["agents"]![0]!;
        Assert.Equal("personal-assistant-2", assistant);
        foreach (var entry in entries)
        {
            Assert.Equal("member", (string?)entry.Json["role"]);
            Assert.Equal(assistant, (string?)entry.Json["personalAgent"]);
            Assert.Equal(new[] { assistant, "main" }, entry.Json["agents"]!.AsArray().Select(item => (string)item!));
        }
        Assert.Equal(403, (await Api(second, connections)).Status);
        Assert.Equal(403, (await Api(second, "/agents")).Status);
        Assert.Equal(200, (await Api(second, "/sessions", "POST", new JsonObject { ["agentId"] = assistant }.ToJsonString())).Status);
        Assert.Equal(200, (await Api(first, "/agents/assistant-base", "PUT", """{"rules":[]}""")).Status);
        async Task<JsonObject> PersonalAgent() => Assert.Single((await Api(first, "/agents")).Json["agents"]!.AsArray()
            .OfType<JsonObject>(), agent => (string?)agent["inherit"] == "assistant-base");
        var personal = await PersonalAgent();
        Assert.Equal(assistant, (string?)personal["id"]);
        Assert.Equal("Personal assistant", (string?)personal["displayName"]);
        Assert.Null(personal["createdBy"]);
        Assert.Equal("assistant-base", (string?)personal["inherit"]);
        Assert.Equal("rest", (string?)personal["rules"]![0]!["id"]);
        var visitorAccess = members + "/" + visitorId;
        const string stale = """{"role":"member","agents":["main"],"sessions":[]}""";
        foreach (var change in new[] { stale, guestScope, stale, """{"role":"admin"}""", stale })
        {
            Assert.Equal(204, (await Api(first, visitorAccess, "PATCH", change)).Status);
            var view = (await Api(second)).Json;
            if (change == stale)
            {
                Assert.Equal(assistant, (string?)view["personalAgent"]);
                Assert.Equal(new[] { assistant, "main" }, view["agents"]!.AsArray().Select(item => (string)item!));
            }
            else Assert.Null(view["agents"]);
        }
        var assignment = await Api(second, "/tasks", "POST", $$"""{"title":"Plan","ownerSessionId":"{{chat}}","notifySession":false}""");
        Assert.True(assignment.Status == 201, assignment.Text);
        Assert.Equal(1, (int)(await Api(second, "/tasks")).Json["total"]!);
        var google = visitor.Cookie("__Host-foxwarm_account");
        var another = (string)(await Exchange((await Account("/api/spaces/alpha/enter", google)).Grant)).Json["loginToken"]!;
        Assert.Equal(204, (await Api(another, "/auth/signout", "POST")).Status);
        Assert.Equal(401, (await Api(another)).Status);
        Assert.Equal(200, (await Api(second)).Status);
        var outstanding = await Account("/api/spaces/alpha/enter", google);
        Assert.Equal(204, (await Call(accountsPort, Apex, "POST", "/api/signout", google, origin: "https://" + Apex)).Status);
        Assert.Equal(401, (await Account("/api/me", google)).Status);
        var developer = await SignIn("github", "dev", target);
        var guest = (string)(await Exchange(developer.Grant)).Json["loginToken"]!;
        var auth = (await Api(guest)).Json;
        Assert.Equal("guest", (string?)auth["role"]);
        Assert.False((bool)auth["features"]!["setup"]!);
        Assert.Equal(chat, (string?)Assert.Single(auth["sessionIds"]!.AsArray()));
        Assert.Equal(chat, (string?)Assert.Single(auth["sessions"]!.AsArray()));
        var guestId = (string)auth["accountId"]!;
        Assert.Equal(chat, (string?)Assert.Single((await Api(guest, "/sessions")).Json["sessions"]!.AsArray())!["id"]);
        Assert.Equal(200, (await Api(guest, $"/sessions/{chat}/history")).Status);
        Assert.Empty((await Api(guest, $"/sessions/{chat}/history/find?query=nowhere")).Json["matches"]!.AsArray());
        Assert.Equal(200, (await Api(guest, $"/sessions/{chat}/questions")).Status);
        foreach (var denied in new[] { members, connections, "/setup/status", "/setup/secrets", "/setup/authorization", "/agents", "/agent-transfers",
            "/models", "/commands", "/tasks", "/timers", "/webhooks", "/proposals", "/usage", "/platform-usage", "/nodes",
            "/previews", "/vscode-web/fs/workspace-roots", "/vscode-web/fs/read-file", "/terminals", "/terminals/stream", "/asr/stream",
            "/webui/logs", "/webui/settings", "/history/search", "/session-list/sidebar", $"/sessions/{other}/history", $"/sessions/{other}/history/find?query=a",
            $"/sessions/{other}/stream", $"/sessions/{chat}/state", $"/sessions/{chat}/approvals/example" })
            Assert.True((await Api(guest, denied)).Status == 403, denied);
        foreach (var denied in new[] { "/sessions", "/upload?sessionId=" + other, "/previews/grant", "/download/sign", members + "/invites",
            $"/sessions/{chat}/model", $"/sessions/{chat}/stop", $"/sessions/{chat}/approvals/example", $"/sessions/{other}/message" })
            Assert.True((await Api(guest, denied, "POST", "{}")).Status == 403, denied);
        Assert.Equal(403, (await Api(guest, $"/sessions/{chat}/message", "POST", """{"text":"/stop"}""")).Status);
        Assert.Equal(202, (await Api(guest, $"/sessions/{chat}/message", "POST", """{"text":"From Dev"}""")).Status);
        using (var live = new ClientWebSocket())
        using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15)))
        {
            live.Options.SetRequestHeader("Host", Tenant);
            live.Options.SetRequestHeader("Cookie", "foxwarm_token=" + guest);
            await live.ConnectAsync(new Uri($"ws://127.0.0.1:{replica.FrontPort}/base/api/webui/stream"), timeout.Token);
            var subscribe = """{"type":"set-subscriptions","revision":1,"sessionListActive":false,"sessionListIds":[],"sessionIds":["shared-chat"]}""";
            await live.SendAsync(Encoding.UTF8.GetBytes(subscribe), WebSocketMessageType.Text, true, timeout.Token);
            var frames = new byte[32768];
            var data = "";
            while (!data.Contains("subscriptions-applied"))
            {
                var frame = await live.ReceiveAsync(new ArraySegment<byte>(frames), timeout.Token);
                Assert.Equal(WebSocketMessageType.Text, frame.MessageType);
                data += Encoding.UTF8.GetString(frames, 0, frame.Count);
            }
            Assert.DoesNotContain(other, data);
            Assert.Equal(204, (await Api(first, members + "/" + guestId, "PATCH", """{"role":"guest","sessions":["main/*"]}""")).Status);
            try
            {
                while ((await live.ReceiveAsync(new ArraySegment<byte>(frames), timeout.Token)).MessageType != WebSocketMessageType.Close) { }
            }
            catch (WebSocketException) { }
        }
        Assert.Equal("main/*", (string?)Assert.Single((await Api(guest)).Json["sessions"]!.AsArray()));
        Assert.Equal(200, (await Api(guest, $"/sessions/{other}/history")).Status);
        var devCookie = developer.Cookie("__Host-foxwarm_account");
        var renewed = (string)(await Exchange((await Account("/api/spaces/alpha/enter", devCookie)).Grant)).Json["loginToken"]!;
        Assert.Equal(200, (await Api(renewed, $"/sessions/{other}/history")).Status);
        Assert.Equal(204, (await Api(first, members + "/" + guestId, "PATCH", """{"role":"admin"}""")).Status);
        Assert.Equal("admin", (string?)(await Api(renewed)).Json["role"]);
        Assert.Equal(200, (await Api(guest, members)).Status);
        Assert.Equal(204, (await Api(first, members + "/" + guestId, "PATCH", guestScope)).Status);
        Assert.Equal(403, (await Api(renewed, members)).Status);
        Assert.Equal(403, (await Api(guest, $"/sessions/{other}/history")).Status);
        Assert.Equal(200, (await Api(guest, $"/sessions/{chat}/history")).Status);
        foreach (var (source, handle) in new[] { ("github", "DEV"), ("google", "Guest@example.test") })
        {
            var duplicate = await Invite(source, handle);
            Assert.Equal(409, duplicate.Status);
            Assert.Equal("already_member", (string?)duplicate.Json["code"]);
        }
        var listed = (await Api(first, members)).Json;
        Assert.Equal(3, listed["members"]!.AsArray().Count);
        Assert.Empty(listed["invites"]!.AsArray());
        using var socket = new ClientWebSocket();
        socket.Options.SetRequestHeader("Host", Tenant);
        socket.Options.SetRequestHeader("Cookie", "foxwarm_token=" + second);
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await socket.ConnectAsync(new Uri($"ws://127.0.0.1:{replica.FrontPort}/base/api/webui/stream"), bound.Token);
        Assert.Equal(204, (await Api(first, members + "/" + visitorId, "DELETE")).Status);
        try
        {
            while ((await socket.ReceiveAsync(new ArraySegment<byte>(new byte[4096]), bound.Token)).MessageType != WebSocketMessageType.Close) { }
        }
        catch (WebSocketException) { }
        Assert.Equal(401, (await Api(second)).Status);
        Assert.Equal(401, (await Exchange(outstanding.Grant)).Status);
        Assert.Equal(assistant, (string?)(await PersonalAgent())["id"]);
        Assert.Equal(200, (await Api(first)).Status);
    }
}
