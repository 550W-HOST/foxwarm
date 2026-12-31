using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;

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

        internal static async Task<Fixture> Start()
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
                """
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
