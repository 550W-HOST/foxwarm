using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.Extensions.Configuration;

namespace Foxwarm.Tests;

// HttpServer composition (startup phases, configuration watching) and the shutdown refusal.
public sealed class MainHttpLifecycleTests
{
    private sealed class Fixture : IAsyncDisposable
    {
        private readonly TempDirectory temp = new();
        internal SessionManager Manager = null!;
        internal Foxwarm.Terminal.TerminalRegistry Terminals = null!;
        internal string Data => Path.Combine(temp.Path, "data");

        internal async Task LoadAsync()
        {
            Directory.CreateDirectory(Path.Combine(Data, "state"));
            await File.WriteAllTextAsync(
                Path.Combine(Data, "state", "config.yaml"),
                "vector: false\ndbWorkers: false\n"
            );
            var config = new ModelConfiguration(Data);
            Manager = new SessionManager(
                Data,
                Path.Combine(temp.Path, "work"),
                new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713),
                config.Models
            );
            await Manager.LoadMainHostAsync();
            Terminals = new Foxwarm.Terminal.TerminalRegistry(Data, default);
        }

        internal HttpServer Server(MainPhaseTimeline? phases = null) =>
            new(
                [],
                0,
                "synthetic-admin",
                null,
                Manager,
                Terminals,
                webUiEnabled: true,
                phases: phases
            );

        public async ValueTask DisposeAsync()
        {
            if (Terminals is not null)
                await Terminals.DisposeAsync();
            if (Manager is not null)
            {
                await Manager.ShutdownAsync();
                await Manager.DisposeAsync();
            }
            temp.Dispose();
        }
    }

    [Fact]
    public async Task Construction_marks_its_own_startup_phases_and_does_not_watch_configuration()
    {
        await using var f = new Fixture();
        await f.LoadAsync();
        var phases = MainPhaseTimeline.StartNow();
        phases.Mark("before");
        var server = f.Server(phases);
        try
        {
            // The constructor splits its time into several named phases of its own.
            var entries = phases.Format().Split(", ");
            Assert.True(entries.Length >= 4, phases.Format());
            // Reload-on-change would watch the content root (the installation root) recursively.
            var files = ((IConfigurationRoot)server.App.Configuration)
                .Providers.OfType<FileConfigurationProvider>()
                .ToArray();
            Assert.NotEmpty(files);
            Assert.All(files, provider => Assert.False(provider.Source.ReloadOnChange));
        }
        finally
        {
            await server.InboundMcp.DisposeAsync();
            await server.App.DisposeAsync();
        }
    }

    [Fact]
    public async Task Sidebar_refresh_reads_and_invalidation_do_not_queue_behind_a_preparing_writer()
    {
        await using var f = new Fixture();
        await f.LoadAsync();
        await f.Manager.CreateNamedAsync("main", "chat", null, null);
        var server = f.Server();
        var runtime = new SessionRuntime(f.Manager);
        new WebUIChannel(f.Manager, runtime, new MessageRouter(runtime), f.Terminals, server.Downloads)
            .Register(server.App);
        await using var app = server.App;
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        client.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
        var catalog = f.Manager.Catalog.File();
        var revision = runtime.PresentationRevision;
        using var entered = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        catalog.BeforePresentationMutation = _ =>
        {
            entered.Set();
            if (!release.Wait(TimeSpan.FromSeconds(20))) throw new TimeoutException();
            return null!;
        };
        var writer = Task.Factory.StartNew(() => catalog.Pin("chat", true), TaskCreationOptions.LongRunning);
        try
        {
            Assert.True(entered.Wait(TimeSpan.FromSeconds(5)));
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var ids = new { ids = new[] { "chat" } };
            var reads = new[]
            {
                client.PostAsJsonAsync("/api/session-list/by-id", ids, deadline.Token),
                client.PostAsJsonAsync("/api/session-list/descendant-activity", ids, deadline.Token),
                client.GetAsync("/api/session-list/architecture", deadline.Token),
                client.GetAsync("/api/session-list/search?q=chat", deadline.Token),
            };
            Assert.Equal(revision, await Task.Run(() => runtime.PresentationRevision).WaitAsync(deadline.Token));
            foreach (var response in await Task.WhenAll(reads))
            {
                using (response)
                {
                    response.EnsureSuccessStatusCode();
                    var timing = string.Join(",", response.Headers.GetValues("Server-Timing"));
                    Assert.Contains("catalog-snapshot;dur=", timing);
                    Assert.Contains("catalog-read;dur=", timing);
                    Assert.Contains("catalog-wait;dur=", timing);
                }
            }
            Assert.False(writer.IsCompleted);
        }
        finally
        {
            release.Set();
            await writer;
            catalog.BeforePresentationMutation = null;
        }
        Assert.NotEqual(revision, runtime.PresentationRevision);
        await app.StopAsync();
    }

    [Fact]
    public async Task Trace_headers_cover_denials_and_authenticated_list_reads()
    {
        await using var f = new Fixture();
        await f.LoadAsync();
        await f.Manager.CreateNamedAsync("main", "chat", null, null);
        var server = f.Server();
        var runtime = new SessionRuntime(f.Manager);
        new WebUIChannel(f.Manager, runtime, new MessageRouter(runtime), f.Terminals, server.Downloads)
            .Register(server.App);
        await using var app = server.App;
        await app.StartAsync();
        using var client = new HttpClient { BaseAddress = new Uri(app.Urls.Single()) };
        using var denied = await client.GetAsync("/api/session-list/sidebar");
        Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);
        var id = Assert.Single(denied.Headers.GetValues("X-Foxwarm-Trace-Id"));
        Assert.Matches("^[0-9a-f]{32}$", id);
        Assert.Matches(@"^server;dur=[0-9.]+$", Assert.Single(denied.Headers.GetValues("Server-Timing")));
        client.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
        using var page = await client.GetAsync("/api/session-list/sidebar");
        page.EnsureSuccessStatusCode();
        Assert.NotEqual(id, Assert.Single(page.Headers.GetValues("X-Foxwarm-Trace-Id")));
        var timing = string.Join(",", page.Headers.GetValues("Server-Timing"));
        Assert.Contains("catalog-wait;dur=", timing);
        Assert.Contains("children;dur=", timing);
        Assert.Contains("write;dur=", timing);
        await app.StopAsync();
    }

    [Fact]
    public async Task Session_requests_refused_because_Main_is_stopping_get_a_retryable_503()
    {
        await using var f = new Fixture();
        await f.LoadAsync();
        await f.Manager.CreateNamedAsync("main", "chat", null, null);
        var server = f.Server();
        var runtime = new SessionRuntime(f.Manager);
        new WebUIChannel(
            f.Manager,
            runtime,
            new MessageRouter(runtime),
            f.Terminals,
            server.Downloads
        ).Register(server.App);
        await server.App.StartAsync();
        using var admin = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        admin.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
        try
        {
            using (var before = await admin.GetAsync("/api/sessions/chat/history"))
                Assert.Equal(HttpStatusCode.OK, before.StatusCode);
            f.Manager.BeginShutdown();
            foreach (var id in new[] { "chat", "never-loaded" })
            {
                using var response = await admin.GetAsync($"/api/sessions/{id}/history");
                Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
                Assert.True(response.Headers.RetryAfter?.Delta > TimeSpan.Zero);
                var body = await response.Content.ReadFromJsonAsync<JsonObject>();
                Assert.Equal(true, body?["retryable"]?.GetValue<bool>());
                Assert.False(string.IsNullOrEmpty(body?["code"]?.GetValue<string>()));
            }
        }
        finally
        {
            await server.App.StopAsync();
            await server.InboundMcp.DisposeAsync();
            await server.App.DisposeAsync();
        }
    }
}
