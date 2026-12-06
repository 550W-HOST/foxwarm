using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class WebUiResourceBoundaryTests
{
    [Theory]
    [InlineData("delete")]
    [InlineData("move")]
    [InlineData("scope")]
    public async Task A_selected_request_can_finish_before_topology_or_scope_revocation_aborts_it(
        string operation
    )
    {
        var selected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var resume = new ManualResetEventSlim();
        await using var f = await Fixture.Create(() =>
        {
            selected.TrySetResult();
            Assert.True(resume.Wait(TimeSpan.FromSeconds(10)));
        });
        using var heldRequest = new HttpRequestMessage(
            HttpMethod.Get,
            "api/sessions/asset-owner/history"
        );
        heldRequest.Headers.Add("X-Lifetime-Hold", "yes");
        var reading = f.Viewer.SendAsync(heldRequest);
        await f.LifetimeReached.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var changing = Task.Run(async () =>
        {
            if (operation == "move")
            {
                var owner = (await f.Runtime.GetOwnerAsync("asset-owner"))!;
                await f.Manager.MoveIdentityAsync(
                    owner,
                    new JsonObject { ["newSessionId"] = "moved" }
                );
            }
            else
            {
                using var response =
                    operation == "delete"
                        ? await f.Admin.DeleteAsync("api/sessions/asset-owner")
                        : await f.Admin.PostAsJsonAsync(
                            "api/setup/config",
                            new { yaml = Fixture.AppYaml("[survivor]") }
                        );
                var body = await response.Content.ReadAsStringAsync();
                Assert.True(
                    response.StatusCode == HttpStatusCode.OK,
                    $"{operation}: {(int)response.StatusCode} {body}"
                );
                Assert.DoesNotContain(
                    "access.connections",
                    JsonNode.Parse(body)?["notApplied"]?.ToString() ?? ""
                );
            }
        });
        try
        {
            await selected.Task.WaitAsync(TimeSpan.FromSeconds(10));
            // Identity settlement keeps its claim while the selected revocation runs.
            Assert.False(changing.IsCompleted);
            // The real topology/configuration callback has captured this request. Let its
            // HTTP pipeline finish and Kestrel dispose the context before that callback resumes.
            f.FinishLifetime.TrySetResult();
            using var response = await reading.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            await WaitForContextDisposal(f.LifetimeContext!);
        }
        finally
        {
            f.FinishLifetime.TrySetResult();
            resume.Set();
        }
        await changing.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(
            HttpStatusCode.OK,
            (await f.Viewer.GetAsync("api/sessions/survivor/history")).StatusCode
        );
        if (operation == "delete")
            Assert.Null(f.Runtime.Catalog.Get("asset-owner"));
        if (operation == "move")
            Assert.Equal(
                "moved",
                SessionCatalog.Text(f.Runtime.Catalog.Resolve("asset-owner")["sessionId"])
            );
    }

    private static async Task WaitForContextDisposal(HttpContext context)
    {
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (true)
        {
            try
            {
                _ = context.Features;
            }
            catch (ObjectDisposedException)
            {
                return;
            }
            // Kestrel has no request-factory disposal notification for application middleware.
            await Task.Delay(1, stop.Token);
        }
    }

    private sealed class Fixture : IAsyncDisposable
    {
        private readonly TempDirectory temp = new();
        internal SessionManager Manager = null!;
        internal SessionRuntime Runtime = null!;
        private Foxwarm.Terminal.TerminalRegistry terminals = null!;
        private HttpServer server = null!;
        private WebUiAccess? lifetimeAccess;
        internal readonly TaskCompletionSource LifetimeReached = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal readonly TaskCompletionSource FinishLifetime = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        internal HttpContext? LifetimeContext;
        internal HttpClient Admin = null!, Viewer = null!;

        internal static string AppYaml(string viewerBindings) =>
            "vector: false\ndbWorkers: false\naccess:\n  identities:\n"
            + "    viewer:\n      token: synthetic-resource-viewer\n      surfaces:\n        webui: {sessions: "
            + viewerBindings
            + "}\n";

        internal static async Task<Fixture> Create(Action beforeRequestAbort)
        {
            var f = new Fixture();
            var data = Path.Combine(f.temp.Path, "data");
            var work = Path.Combine(f.temp.Path, "work");
            Directory.CreateDirectory(Path.Combine(data, "state"));
            Directory.CreateDirectory(work);
            await File.WriteAllTextAsync(
                Path.Combine(data, "state", "config.yaml"),
                AppYaml("[asset-owner, survivor]")
            );
            await File.WriteAllTextAsync(
                Path.Combine(data, "state", "models.yaml"),
                "default: local/wire\nproviders:\n  local: {providerType: openai-responses, baseUrl: 'http://127.0.0.1:1', models: [wire]}\n"
            );
            var configuration = new ModelConfiguration(
                HostPaths.ForDataRoot(data, f.temp.Path, environment: _ => null)
            );
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "wire",
                "local/wire",
                "synthetic",
                "",
                713
            );
            f.Manager = new SessionManager(data, work, options, configuration.Models);
            await f.Manager.LoadMainHostAsync();
            var owner = await f.Manager.CreateNamedAsync("main", "asset-owner", null, null);
            var survivor = await f.Manager.CreateNamedAsync("main", "survivor", null, null);
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            survivor.Registry.TriggerOverride = _ => Task.CompletedTask;
            f.terminals = new Foxwarm.Terminal.TerminalRegistry(data, default);
            f.Runtime = new SessionRuntime(f.Manager);
            // Register first so its captured request can outlive dictionary removal while
            // the ordinary HTTP server continues completing that same request.
            f.lifetimeAccess = new WebUiAccess(f.Runtime, configuration.Access)
            {
                BeforeRequestAbort = beforeRequestAbort,
            };
            f.lifetimeAccess.Start();
            f.server = new HttpServer(
                [],
                0,
                "synthetic-resource-admin",
                null,
                f.Manager,
                f.terminals,
                webUiEnabled: true
            );
            f.server.App.Use(
                async (context, next) =>
                {
                    if (context.Request.Headers["X-Lifetime-Hold"] == "yes")
                    {
                        var request = f.lifetimeAccess!.Authenticate(context)!;
                        request.Bind("asset-owner");
                        using var tracked = f.lifetimeAccess.Track(context, request);
                        await next();
                        f.LifetimeContext = context;
                        f.LifetimeReached.TrySetResult();
                        await f.FinishLifetime.Task;
                        return;
                    }
                    await next();
                }
            );
            new WebUIChannel(
                f.Manager,
                f.Runtime,
                new MessageRouter(f.Runtime),
                f.terminals,
                f.server.Downloads
            ).Register(f.server.App);
            await f.server.App.StartAsync();
            HttpClient Client(string token)
            {
                var client = new HttpClient(new HttpClientHandler { UseCookies = false })
                {
                    BaseAddress = new Uri(f.server.App.Urls.Single() + "/"),
                };
                client.DefaultRequestHeaders.Authorization = new("Bearer", token);
                return client;
            }
            f.Admin = Client("synthetic-resource-admin");
            f.Viewer = Client("synthetic-resource-viewer");
            return f;
        }

        public async ValueTask DisposeAsync()
        {
            FinishLifetime.TrySetResult();
            lifetimeAccess?.Dispose();
            Admin?.Dispose();
            Viewer?.Dispose();
            if (server is not null)
            {
                await server.App.StopAsync();
                await server.App.DisposeAsync();
            }
            if (terminals is not null)
                await terminals.DisposeAsync();
            if (Manager is not null)
                await Manager.DisposeAsync();
            temp.Dispose();
        }
    }
}
