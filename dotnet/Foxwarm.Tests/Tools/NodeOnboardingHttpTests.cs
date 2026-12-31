using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;

namespace Foxwarm.Tests;

public sealed partial class NodeOnboardingHttpTests
{
    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal MainHost Host = null!;
        internal HttpClient Admin = null!;
        internal string Data => Path.Combine(Temp.Path, "data");
        internal string RegistryPath => Path.Combine(Data, "state", "nodes.json");
        internal SessionManager Sessions =>
            (SessionManager)
                typeof(MainHost)
                    .GetField("sessions", BindingFlags.Instance | BindingFlags.NonPublic)!
                    .GetValue(Host)!;
        internal NodeConnectionHub Hub => Sessions.Nodes;

        internal static async Task<Fixture> Start(string yaml = "")
        {
            var fixture = new Fixture();
            Directory.CreateDirectory(Path.Combine(fixture.Data, "state"));
            await File.WriteAllTextAsync(
                Path.Combine(fixture.Data, "state", "config.yaml"),
                """
                vector: {enabled: false}
                bot: {enableWebUI: true, enableTrigger: false}
                access:
                  identities:
                    reader:
                      token: synthetic-onboarding-reader
                      surfaces: {webui: {sessions: [main]}}

                """ + yaml
            );
            var configuration = new ModelConfiguration(
                HostPaths.ForDataRoot(fixture.Data, fixture.Temp.Path, environment: _ => null)
            );
            var settings = await HttpServerSettings.CaptureDesktopAsync(fixture.Data);
            fixture.Host = await MainHost.CreateAsync([], configuration, settings);
            await fixture.Host.StartAsync();
            fixture.Admin = new HttpClient { BaseAddress = new Uri(settings.Address.BaseUrl) };
            fixture.Admin.DefaultRequestHeaders.Authorization = new("Bearer", settings.Token);
            return fixture;
        }

        internal async Task<JsonObject> Post(
            string action,
            object body,
            HttpStatusCode expected = HttpStatusCode.OK
        )
        {
            using var response = await Admin.PostAsJsonAsync(
                "api/nodes/onboarding/" + action,
                body
            );
            Assert.Equal(expected, response.StatusCode);
            Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
            return (await response.Content.ReadFromJsonAsync<JsonObject>())!;
        }

        internal void ObserveWrite(Action<AtomicJsonWriteStage>? hook)
        {
            Hub.Registry.WriteStage = hook;
        }

        public async ValueTask DisposeAsync()
        {
            Admin.Dispose();
            await Host.DisposeAsync();
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Only_an_administrator_reads_or_changes_network_access()
    {
        await using var fixture = await Fixture.Start();
        using var reader = new HttpClient { BaseAddress = fixture.Admin.BaseAddress };
        reader.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-onboarding-reader");
        using var read = await reader.GetAsync("api/nodes/onboarding/listener");
        Assert.False(read.IsSuccessStatusCode);
        using var change = await reader.PostAsJsonAsync("api/nodes/onboarding/network-access", new { allow = true });
        Assert.False(change.IsSuccessStatusCode);
        // The commands response carries the same facts, this computer's public addresses included.
        using var commands = await reader.PostAsJsonAsync("api/nodes/onboarding/commands", new { fallbackUrl = "http://127.0.0.1" });
        Assert.False(commands.IsSuccessStatusCode);
        // Desktop always listens on loopback.
        await fixture.Post("network-access", new { allow = true }, HttpStatusCode.BadRequest);
        await fixture.Post("network-access", new { }, HttpStatusCode.BadRequest);
    }

    [Theory]
    // Main open to the network, with and without a network address of this computer.
    [InlineData("http://127.0.0.1:3001/proof", true, "0.0.0.0", "http://127.0.0.1:3001/proof", "http://192.168.1.20:3001")]
    [InlineData("http://127.0.0.1:3001/proof", false, "0.0.0.0", "http://127.0.0.1:3001/proof", "http://127.0.0.1:3001/proof")]
    [InlineData(null, true, "0.0.0.0", "http://192.168.1.20:3001", "http://192.168.1.20:3001")]
    [InlineData(null, false, "0.0.0.0", "http://127.0.0.1:3001", "http://127.0.0.1:3001")]
    // Main accepts only this computer.
    [InlineData("http://127.0.0.1:3001/proof", true, "127.0.0.1", "http://127.0.0.1:3001/proof", "http://127.0.0.1:3001/proof")]
    [InlineData(null, true, "127.0.0.1", "http://127.0.0.1:3001", "http://127.0.0.1:3001")]
    public async Task A_configured_address_is_used_as_it_is_except_for_another_computer(
        string? configured,
        bool network,
        string bind,
        string command,
        string elsewhere
    )
    {
        const string browser = "http://127.0.0.1:3001";
        await using var fixture = await Fixture.Start(configured is null ? "" : $"url: {configured}\n");
        NodeListener.Interface[] interfaces = network
            ? [new("eth0", Up: true, Loopback: false, [IPAddress.Parse("192.168.1.20")])]
            : [];
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        NodeRoutes.Register(
            app,
            fixture.Sessions,
            new PublicWebAddress(browser, "", "/", Secure: false),
            networkAccess: new(
                fixture.Sessions.Models.ConfigurationOwner!,
                new(bind, Configurable: true),
                new(),
                3001,
                () => [],
                () => interfaces
            )
        );
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        async Task<JsonObject> Post(string action, object body)
        {
            using var response = await client.PostAsJsonAsync("api/nodes/onboarding/" + action, body);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            return (await response.Content.ReadFromJsonAsync<JsonObject>())!;
        }

        var here = configured ?? browser;
        Assert.Equal(here, (await Post("browser", new { fallbackUrl = browser }))["baseUrl"]!.GetValue<string>());
        var commands = await Post("commands", new { fallbackUrl = browser });
        Assert.Equal(command, commands["baseUrl"]!.GetValue<string>());
        Assert.Contains(command + "/node/run.sh", commands["commands"]!["bareMetal"]!.GetValue<string>());
        Assert.Equal(here, commands["hereUrl"]!.GetValue<string>());
        Assert.Equal(elsewhere, commands["elsewhereUrl"]!.GetValue<string>());
        var created = await Post("create", new { fallbackUrl = browser, nodeId = "new-node" });
        Assert.Equal(here, created["baseUrl"]!.GetValue<string>());
        var restart = await Post("../new-node/restart-command", new { fallbackUrl = browser });
        Assert.Equal(command, restart["baseUrl"]!.GetValue<string>());
    }

    [Fact]
    public async Task Explicit_creation_and_regeneration_share_persisted_credentials_for_every_original_launcher()
    {
        await using var fixture = await Fixture.Start();
        const string url = "https://example.invalid/mount'path/$literal";
        var pairing = await fixture.Post("commands", new { baseUrl = url });
        Assert.Contains("--pairing=", pairing["commands"]!["bareMetal"]!.GetValue<string>());
        Assert.Empty(fixture.Hub.Registry.ListApproved());
        var directOnly = await fixture.Post(
            "commands",
            new { baseUrl = url, authToken = "literal'$credential" }
        );
        Assert.Contains(
            "--auth-token='literal'\"'\"'$credential'",
            directOnly["commands"]!["interactive"]!.GetValue<string>()
        );
        Assert.Contains(
            "-AuthToken 'literal''$credential'",
            directOnly["commands"]!["windows"]!.GetValue<string>()
        );
        Assert.Contains(
            "NODE_AUTH_TOKEN='literal\\'$credential'",
            directOnly["commands"]!["manualCompose"]!.GetValue<string>()
        );
        Assert.Empty(fixture.Hub.Registry.ListApproved());

        var created = await fixture.Post(
            "create",
            new
            {
                baseUrl = url,
                nodeId = "owned-node",
                installDir = "/opt/node's directory",
            }
        );
        var token = created["authToken"]!.GetValue<string>();
        Assert.Equal(url, created["baseUrl"]!.GetValue<string>());
        var androidPairing = created["androidPairing"]!.AsObject();
        Assert.Equal("foxwarm-node", androidPairing["type"]!.GetValue<string>());
        Assert.Equal(1, androidPairing["version"]!.GetValue<int>());
        Assert.Equal(url, androidPairing["baseUrl"]!.GetValue<string>());
        Assert.Equal("owned-node", androidPairing["nodeId"]!.GetValue<string>());
        Assert.Equal(token, androidPairing["authToken"]!.GetValue<string>());
        var commands = created["commands"]!.AsObject();
        Assert.Equal(11, commands.Count);
        foreach (var command in commands)
        {
            var text = command.Value!.GetValue<string>();
            Assert.Contains(token, text);
            Assert.DoesNotContain(fixture.Hub.Registry.PairingToken, text);
            Assert.DoesNotContain("--pairing=", text);
            Assert.DoesNotContain("-Pairing ", text);
        }
        foreach (
            var method in new[]
            {
                "bareMetal",
                "bareMetalBackground",
                "bareMetalInstall",
                "macos",
                "macosBackground",
                "docker",
                "interactive",
            }
        )
            Assert.Contains("--auth-token='" + token + "'", commands[method]!.GetValue<string>());
        Assert.Contains("-AuthToken '" + token + "'", commands["windows"]!.GetValue<string>());
        Assert.Contains("NODE_AUTH_TOKEN='" + token + "'", commands["shell"]!.GetValue<string>());
        Assert.Contains(
            "NODE_AUTH_TOKEN='" + token + "'",
            commands["manualCompose"]!.GetValue<string>()
        );
        Assert.Contains("NODE_PAIRING_TOKEN=''", commands["manualCompose"]!.GetValue<string>());
        var regenerated = await fixture.Post(
            "commands",
            new
            {
                baseUrl = url,
                nodeId = "owned-node",
                authToken = token,
                installDir = "/opt/changed directory",
            }
        );
        foreach (var method in new[] { "bareMetal", "macos", "macosBackground" })
            Assert.Contains(
                "--dir='/opt/changed directory'",
                regenerated["commands"]![method]!.GetValue<string>()
            );
        Assert.True(fixture.Hub.Registry.Authenticate("owned-node", token));
        Assert.Single(fixture.Hub.Registry.ListApproved());
        Assert.Empty(fixture.Hub.Registry.ListPending());
        var persisted = await File.ReadAllTextAsync(fixture.RegistryPath);
        Assert.DoesNotContain(token, persisted);
        Assert.Contains("tokenHash", persisted);
        Assert.True(new ApprovedNodeRegistry(fixture.Data).Authenticate("owned-node", token));
        Assert.False(new ApprovedNodeRegistry(fixture.Data).Authenticate("owned-node", "wrong"));
        var summaries = await fixture.Admin.GetStringAsync("api/nodes");
        var pending = await fixture.Admin.GetStringAsync("api/nodes/onboarding/pending");
        foreach (var text in new[] { summaries, pending })
        {
            Assert.DoesNotContain(token, text);
            Assert.DoesNotContain("tokenHash", text);
            Assert.DoesNotContain("authToken", text);
        }
        var shell = await fixture.Post(
            "create-shell",
            new { baseUrl = url, nodeId = "owned-shell" }
        );
        Assert.Equal(
            new[] { "command", "nodeId" },
            shell.Select(pair => pair.Key).Order().ToArray()
        );
        Assert.Contains("NODE_AUTH_TOKEN=", shell["command"]!.GetValue<string>());
    }
}
