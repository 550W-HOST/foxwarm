using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.ChatGpt;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Storage;

namespace Foxwarm.Tests;

public sealed class ChatGptAccountTests
{
    private sealed class Clock : TimeProvider
    {
        internal TimeSpan Offset { get; set; }

        public override DateTimeOffset GetUtcNow() => DateTimeOffset.UtcNow + Offset;
    }

    private static string State(ChatGptAccount account) =>
        account.Status()["state"]!.GetValue<string>();

    private static string? Failure(ChatGptAccount account) =>
        account.Status()["signIn"]?["failure"]?.GetValue<string>();

    [Fact]
    public async Task A_sign_in_registers_once_keeps_sealed_tokens_and_survives_a_restart()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        var account = peer.Account(temp.Path);
        Assert.Equal("signed-out", State(account));

        var begun = account.BeginSignIn("http://127.0.0.1:3001/", false);
        Assert.False(begun["paste"]!.GetValue<bool>());
        Assert.Contains(
            "redirect_uri=http://127.0.0.1:3001/auth/callback",
            Uri.UnescapeDataString(begun["authorizationUrl"]!.GetValue<string>())
        );
        await account.CompletePastedAsync(await peer.BrowseAsync(begun));

        var status = account.Status();
        Assert.Equal("connected", status["state"]!.GetValue<string>());
        Assert.Equal("done", status["signIn"]!["phase"]!.GetValue<string>());
        Assert.Equal("you@example.com", status["email"]!.GetValue<string>());
        Assert.Equal(
            ["gpt-6.3-astra", "gpt-6.2-sol"],
            status["models"]!.AsArray().Select(model => model!["id"]!.GetValue<string>())
        );
        Assert.Equal(500000, status["models"]![0]!["contextLimit"]!.GetValue<int>());
        Assert.DoesNotContain("cgpt-", status.ToJsonString());

        var file = Path.Combine(temp.Path, "state", "chatgpt-account.json");
        Assert.DoesNotContain("cgpt-", await File.ReadAllTextAsync(file));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(
                UnixFileMode.UserRead | UnixFileMode.UserWrite,
                File.GetUnixFileMode(file)
            );

        var token = await account.AccessAsync(default);
        var restarted = peer.Account(temp.Path);
        Assert.Equal(token, await restarted.AccessAsync(default));

        // The first sign-in names the app; the next one reuses the registration and its hints.
        await peer.SignInAsync(restarted);
        var authorizations = (await peer.StateAsync())["authorizations"]!.AsArray();
        Assert.Equal("dynamic_agent_client", authorizations[0]!["client_id"]!.GetValue<string>());
        Assert.Equal("Foxwarm", authorizations[0]!["agent_name_hint"]!.GetValue<string>());
        Assert.Equal("oaiapp_fixture_1", authorizations[1]!["client_id"]!.GetValue<string>());
        Assert.Null(authorizations[1]!["agent_name_hint"]);
        Assert.NotNull(authorizations[1]!["id_token_hint"]);
        Assert.Equal(
            authorizations[0]!["ext_agent_host_id"]!.GetValue<string>(),
            authorizations[1]!["ext_agent_host_id"]!.GetValue<string>()
        );
    }

    [Theory]
    [InlineData("http://127.0.0.1:3001/", false)]
    [InlineData("http://localhost:8080/", false)]
    [InlineData("http://localhost:8080/foxwarm/", true)]
    [InlineData("https://localhost:3001/", true)]
    [InlineData("http://192.168.1.4:3001/", true)]
    [InlineData("https://fox.example/", true)]
    [InlineData(null, true)]
    public async Task Only_a_page_at_this_Mains_loopback_root_gets_the_automatic_callback(
        string? page,
        bool paste
    )
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        Assert.Equal(
            paste,
            peer.Account(temp.Path).BeginSignIn(page, false)["paste"]!.GetValue<bool>()
        );
    }

    [Fact]
    public async Task Refusals_wrong_addresses_and_cancelled_attempts_change_nothing()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        var clock = new Clock();
        var account = peer.Account(temp.Path, clock);

        var begun = account.BeginSignIn(null, false);
        foreach (
            var wrong in new[]
            {
                null,
                "https://chatgpt.com/",
                "http://127.0.0.1:18455/auth/callback?code=x&state=other",
            }
        )
            Assert.Equal(
                "address",
                (
                    await Assert.ThrowsAsync<ChatGptException>(() =>
                        account.CompletePastedAsync(wrong)
                    )
                ).Code
            );
        Assert.Equal("waiting", account.Status()["signIn"]!["phase"]!.GetValue<string>());

        // A callback that arrives after Cancel, or for a replaced attempt, does nothing.
        var late = await peer.BrowseAsync(begun);
        account.CancelSignIn();
        await Assert.ThrowsAsync<ChatGptException>(() => account.CompletePastedAsync(late));
        account.BeginSignIn(null, false);
        await Assert.ThrowsAsync<ChatGptException>(() => account.CompletePastedAsync(late));

        clock.Offset = TimeSpan.FromMinutes(11);
        Assert.Equal("expired", Failure(account));
        clock.Offset = default;

        await peer.SetAsync(new() { ["decision"] = "decline" });
        await peer.SignInAsync(account);
        Assert.Equal("declined", Failure(account));

        await peer.SetAsync(new() { ["decision"] = "approve", ["wrongNonce"] = true });
        await peer.SignInAsync(account);
        Assert.Equal("identity", Failure(account));
        await peer.SetAsync(new() { ["wrongNonce"] = false, ["wrongSignature"] = true });
        await peer.SignInAsync(account);
        Assert.Equal("identity", Failure(account));

        Assert.Equal("signed-out", State(account));
        Assert.False(account.Connected);
    }

    [Fact]
    public async Task Cancelling_while_the_code_is_exchanged_doesnt_sign_in()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        await peer.SetAsync(new() { ["exchangeDelayMs"] = 300 });
        var account = peer.Account(temp.Path);
        var running = peer.SignInAsync(account);
        while (await peer.CountAsync("exchanges") == 0)
            await Task.Delay(10);
        account.CancelSignIn();
        await running;
        Assert.Equal("signed-out", State(account));
    }

    [Fact]
    public async Task Identity_without_the_plan_asks_for_consent_again_and_another_account_needs_its_own_registration()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        var account = peer.Account(temp.Path);
        await peer.SetAsync(new() { ["decision"] = "identity" });
        await peer.SignInAsync(account);
        Assert.Equal("no-plan", State(account));
        Assert.Equal("no-plan", Failure(account));
        await Assert.ThrowsAsync<ChatGptException>(() => account.AccessAsync(default));

        await peer.SetAsync(new() { ["decision"] = "approve" });
        await peer.SignInAsync(account);
        Assert.Equal("connected", State(account));
        var retry = (await peer.StateAsync())["authorizations"]![1]!;
        Assert.Equal("consent", retry["prompt"]!.GetValue<string>());
        Assert.Equal("oaiapp_fixture_1", retry["client_id"]!.GetValue<string>());

        // The saved registration belongs to one account; another one replaces it only on request.
        await peer.SetAsync(new() { ["subject"] = "user-2", ["email"] = "other@example.com" });
        await peer.SignInAsync(account);
        Assert.Equal("other-account", Failure(account));
        Assert.Equal("you@example.com", account.Status()["email"]!.GetValue<string>());
        await peer.SignInAsync(account, another: true);
        Assert.Equal("connected", State(account));
        Assert.Equal("other@example.com", account.Status()["email"]!.GetValue<string>());
        Assert.Equal(2, await peer.CountAsync("clients"));
    }

    [Fact]
    public async Task Concurrent_requests_share_one_renewal_that_a_stopped_request_doesnt_cancel()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        var clock = new Clock();
        var account = peer.Account(temp.Path, clock);
        await peer.SignInAsync(account);
        var first = await account.AccessAsync(default);
        await peer.SetAsync(
            new()
            {
                ["refreshDelayMs"] = 200,
                ["tokenSeconds"] = 9000,
                ["renewSeconds"] = 8000,
            }
        );
        clock.Offset = TimeSpan.FromMinutes(55);

        using var stop = new CancellationTokenSource();
        var stopped = account.AccessAsync(stop.Token);
        var waiting = Enumerable.Range(0, 8).Select(_ => account.AccessAsync(default)).ToArray();
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => stopped);
        var renewed = Assert.Single((await Task.WhenAll(waiting)).Distinct());
        Assert.NotEqual(first, renewed);
        Assert.Equal(1, await peer.CountAsync("refreshes"));

        // The rotated token was saved before use.
        Assert.Equal(renewed, await peer.Account(temp.Path, clock).AccessAsync(default));
        // A request rejected with the old token gets the new one without another renewal.
        Assert.Equal(renewed, await account.ReplaceAsync(first, default));
        Assert.Equal(1, await peer.CountAsync("refreshes"));
    }

    [Fact]
    public async Task An_outage_keeps_the_sign_in_and_a_terminal_error_ends_it()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        var clock = new Clock();
        var account = peer.Account(temp.Path, clock);
        await peer.SignInAsync(account);
        var token = await account.AccessAsync(default);

        await peer.SetAsync(new() { ["refreshStatus"] = 503 });
        clock.Offset = TimeSpan.FromMinutes(55);
        Assert.Equal(token, await account.AccessAsync(default));
        // It isn't retried by every request while the token still works.
        Assert.Equal(token, await account.AccessAsync(default));
        Assert.Equal(1, await peer.CountAsync("refreshes"));
        clock.Offset = TimeSpan.FromMinutes(61);
        await Assert.ThrowsAsync<HttpRequestException>(() => account.AccessAsync(default));
        Assert.Equal("connected", State(account));

        await peer.SetAsync(new() { ["refreshStatus"] = 400, ["refreshError"] = "invalid_grant" });
        var ended = await Assert.ThrowsAsync<ChatGptException>(() => account.AccessAsync(default));
        Assert.Equal(ChatGptException.SignInRequired, ended.Code);
        Assert.Equal("disconnected", State(account));
        Assert.Equal("disconnected", State(peer.Account(temp.Path, clock)));

        await peer.SetAsync(new() { ["refreshStatus"] = 0 });
        await peer.SignInAsync(account);
        Assert.Equal("connected", State(account));
    }

    [Fact]
    public async Task Sign_out_revokes_and_removes_the_tokens_but_keeps_the_registration()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        var account = peer.Account(temp.Path);
        await peer.SignInAsync(account);
        Assert.True(await account.SignOutAsync());
        Assert.Equal(1, await peer.CountAsync("revocations"));
        Assert.Equal("signed-out", State(account));
        Assert.Null(
            JsonNode.Parse(
                await File.ReadAllTextAsync(
                    Path.Combine(temp.Path, "state", "chatgpt-account.json")
                )
            )!["sealed"]
        );
        await peer.SignInAsync(account);
        Assert.Equal(1, await peer.CountAsync("clients"));
    }

    [Fact]
    public async Task Current_tokens_are_known_secrets()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        using var secrets = new InstanceSecrets(temp.Path);
        var account = new ChatGptAccount(
            new FileStateDocuments(temp.Path),
            secrets,
            peer.Endpoints
        );
        await peer.SignInAsync(account);
        Assert.True(secrets.Redactor.IsKnownValue(await account.AccessAsync(default)));
    }

    [Fact]
    public async Task The_public_callback_completes_only_the_waiting_sign_in_and_every_action_needs_an_administrator()
    {
        using var temp = new TempDirectory();
        await using var peer = await ChatGptPeer.StartAsync();
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(temp.Path, environment: _ => null),
            peer.Endpoints
        );
        var settings = (await HttpServerSettings.CaptureAsync(configuration, temp.Path)) with
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            Address = new("http://127.0.0.1", "", "/", false),
        };
        await using var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        var origin = new Uri(host.App.Urls.Single());
        using var browser = new HttpClient { BaseAddress = origin };
        using var admin = new HttpClient { BaseAddress = origin };
        admin.DefaultRequestHeaders.Authorization = new(
            "Bearer",
            (await File.ReadAllTextAsync(Path.Combine(temp.Path, "state", "token"))).Trim()
        );
        foreach (
            var path in new[]
            {
                "sign-in",
                "sign-in/complete",
                "sign-in/cancel",
                "sign-out",
                "models",
            }
        )
            Assert.Equal(
                HttpStatusCode.Unauthorized,
                (await browser.PostAsJsonAsync("/api/setup/chatgpt/" + path, new { })).StatusCode
            );
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await browser.GetAsync("/api/setup/chatgpt")).StatusCode
        );

        var forged = await browser.GetStringAsync("/auth/callback?code=secret-code&state=forged");
        Assert.Contains("Sign-in didn't finish", forged);
        Assert.DoesNotContain("secret-code", forged);
        Assert.Equal(0, await peer.CountAsync("exchanges"));

        var response = await admin.PostAsJsonAsync(
            "/api/setup/chatgpt/sign-in",
            new { pageUrl = origin.AbsoluteUri }
        );
        var begun = (await response.Content.ReadFromJsonAsync<JsonObject>())!;
        var callback = await peer.BrowseAsync(begun);
        Assert.StartsWith(origin.AbsoluteUri + "auth/callback?", callback);
        Assert.Contains("ChatGPT is connected", await browser.GetStringAsync(callback));
        // The state works once.
        Assert.Contains("Sign-in didn't finish", await browser.GetStringAsync(callback));
        Assert.Equal(1, await peer.CountAsync("exchanges"));

        var status = (await admin.GetFromJsonAsync<JsonObject>("/api/setup/chatgpt"))!;
        Assert.Equal("connected", status["state"]!.GetValue<string>());
        Assert.DoesNotContain("cgpt-", status.ToJsonString());
    }
}
