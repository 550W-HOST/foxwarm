using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Telemetry;
using Foxwarm.Terminal;

namespace Foxwarm;

// The console and desktop own the same in-process host and shutdown order.
internal sealed class MainHost : IAsyncDisposable
{
    private readonly SessionManager sessions;
    private readonly TerminalRegistry terminals;
    private readonly McpInboundHttp? inboundMcp;
    private readonly IHost host;
    private readonly MainLog? log;
    private readonly FoxwarmTraces? traces;
    private readonly LogRotation rotation;

    // Phase timings for the Main log; only hosts that capture it keep them.
    private readonly MainPhaseTimeline? startup;
    private MainPhaseTimeline? shutdownPhases;
    internal WebApplication App =>
        host as WebApplication
        ?? throw new InvalidOperationException("HTTP is disabled for this host.");
    internal IHostApplicationLifetime Lifetime =>
        host.Services.GetRequiredService<IHostApplicationLifetime>();
    internal bool HttpEnabled => host is WebApplication;
    internal SessionManager Sessions => sessions;

    /// <summary>Main-local Sessions with a running turn (the Desktop's stop confirmation).</summary>
    internal int RunningSessionCount() =>
        sessions.LocalProjections().Count(row => SessionCatalog.Flag(row["busy"]));

    internal async Task StartAsync()
    {
        try
        {
            await StartCoreAsync();
        }
        catch (Exception error)
        {
            MainLog.Fatal("host start", error);
            throw;
        }
    }

    private async Task StartCoreAsync()
    {
        await host.StartAsync();
        if (sessions.ManagedChannels is { } channels)
        {
            if (Lifetime.ApplicationStopping.IsCancellationRequested)
                await channels.StopIngressAsync();
            else
                // ManagedChannels retains these initializers and retries through stop/drain.
                _ = channels.StartInitialAsync();
        }
        rotation.Start();
    }

    private readonly CancellationTokenRegistration channelStopping;
    private readonly object lifecycle = new();
    private Task? disposal;

    private MainHost(
        SessionManager sessions,
        TerminalRegistry terminals,
        IHost host,
        McpInboundHttp? inboundMcp,
        MainLog? log,
        FoxwarmTraces? traces,
        string dataRoot,
        MainPhaseTimeline? startup
    )
    {
        this.sessions = sessions;
        this.terminals = terminals;
        this.inboundMcp = inboundMcp;
        this.host = host;
        this.log = log;
        this.traces = traces;
        this.startup = log is null ? null : startup;
        if (sessions.ManagedChannels is { } channels)
            channelStopping = Lifetime.ApplicationStopping.Register(() =>
            {
                // Close publication synchronously; the managed owner retains and joins cleanup.
                _ = channels.StopIngressAsync();
            });
        rotation = new LogRotation(Path.Combine(dataRoot, "state", "logs"), sessions.ExecLogRoots);
        if (log is not null)
            Lifetime.ApplicationStarted.Register(() =>
            {
                Console.WriteLine(
                    HttpEnabled
                        ? "Main HTTP listening: " + string.Join(", ", App.Urls)
                        : "Main started without HTTP."
                );
                if (this.startup is { } phases)
                {
                    phases.Mark("hostStart");
                    Console.WriteLine("Main startup phases (ms): " + phases.Format() + ".");
                }
            });
    }

    // The first observed stop request or disposal starts the shutdown timeline.
    private MainPhaseTimeline? BeginShutdownTiming(string trigger)
    {
        if (log is null)
            return null;
        var created = MainPhaseTimeline.StartNow();
        if (Interlocked.CompareExchange(ref shutdownPhases, created, null) is { } existing)
            return existing;
        Console.WriteLine($"Main shutdown started ({trigger}).");
        return created;
    }

    internal static Task<MainHost> CreateAsync(
        string[] args,
        ModelConfiguration configuration,
        HttpServerSettings http,
        string? distRoot = null,
        bool captureDiagnostics = false,
        MainPhaseTimeline? startup = null,
        Foxwarm.Nodes.INodeHostTools? hostTools = null
    ) =>
        CreateAsync(
            args,
            configuration.Paths.DataRoot,
            configuration.Paths.AgentsRoot,
            configuration,
            http,
            distRoot,
            configuration.Paths,
            captureDiagnostics: captureDiagnostics,
            startup: startup,
            hostTools: hostTools
        );

    internal static async Task<MainHost> CreateAsync(
        string[] args,
        string dataRoot,
        string workspaceRoot,
        ModelConfiguration configuration,
        HttpServerSettings http,
        string? distRoot,
        HostPaths? paths = null,
        Foxwarm.Channels.ChannelTransportDependencies? channelDependencies = null,
        bool captureDiagnostics = false,
        MainPhaseTimeline? startup = null,
        // Tools the embedding host adds to master: the Desktop app's desktop_* tools.
        Foxwarm.Nodes.INodeHostTools? hostTools = null
    )
    {
        // An entry that started timing earlier (process start, lock) passes its timeline.
        var phases = captureDiagnostics ? startup ?? MainPhaseTimeline.StartNow() : null;
        if (http.HttpEnabled)
            configuration.Access.ReserveInstanceToken(http.Token);
        configuration.Secrets.Open();
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1/v1"),
            "",
            "",
            "",
            "",
            configuration.MaxOutput
        );
        var log = captureDiagnostics ? new MainLog(configuration) : null;
        SessionManager sessions;
        FoxwarmTraces? traces = null;
        try
        {
            traces = FoxwarmTraces.Open(configuration);
            sessions = new SessionManager(
                dataRoot,
                workspaceRoot,
                options,
                configuration.Models,
                paths?.SkillsRoot,
                paths,
                traces: traces
            );
            if (hostTools is not null)
                sessions.AddHostTools(hostTools);
        }
        catch (Exception error)
        {
            MainLog.Fatal("Session construction", error);
            traces?.Dispose();
            log?.Dispose();
            throw;
        }
        phases?.Mark("construction");
        if (
            log is not null
            && configuration
                .AppConfiguration["bot"]
                ?["enableTUI"]?.ToString()
                .Equals("true", StringComparison.OrdinalIgnoreCase) == true
        )
            Console.Error.WriteLine(
                "Configured bot.enableTUI is ignored: Main TUI is not implemented by the managed host."
            );
        TerminalRegistry? terminals = null;
        HttpServer? server = null;
        IHost? headless = null;
        try
        {
            await sessions.LoadMainHostAsync(phases);
            terminals = new TerminalRegistry(dataRoot, CancellationToken.None);
            phases?.Mark("terminals");
            var runtime = new SessionRuntime(sessions);
            var router = new MessageRouter(runtime);
            sessions.InitializeChannels(router, configuration, channelDependencies);
            phases?.Mark("channels");
            if (!http.HttpEnabled)
            {
                var builder = Host.CreateApplicationBuilder(
                    new HostApplicationBuilderSettings
                    {
                        Args = HttpServer.HostArguments(args),
                        ContentRootPath = paths?.ApplicationRoot ?? AppContext.BaseDirectory,
                    }
                );
                builder.Logging.ClearProviders();
                headless = builder.Build();
                headless
                    .Services.GetRequiredService<IHostApplicationLifetime>()
                    .ApplicationStopping.Register(sessions.BeginShutdown);
                return new MainHost(sessions, terminals, headless, null, log, traces, dataRoot, phases);
            }
            server = new HttpServer(
                args,
                http.Port,
                http.Token,
                distRoot,
                sessions,
                terminals,
                http.Address,
                http.WebUiEnabled,
                http.BindAddress,
                http.Desktop,
                phases
            );
            if (server.WebUiEnabled)
            {
                new WebUIChannel(sessions, runtime, router, terminals, server.Downloads).Register(
                    server.App
                );
                Console.WriteLine("WebUI transport registered.");
                phases?.Mark("webui");
            }
            return new MainHost(
                sessions,
                terminals,
                server.App,
                server.InboundMcp,
                log,
                traces,
                dataRoot,
                phases
            );
        }
        catch (Exception error)
        {
            MainLog.Fatal("host composition", error);
            using var traceOwner = traces;
            sessions.BeginShutdown();
            if (sessions.ManagedChannels is { } channels)
                await channels.DisposeAsync();
            await sessions.ShutdownAsync();
            if (server is not null)
            {
                await server.InboundMcp.DisposeAsync();
                await server.App.DisposeAsync();
            }
            headless?.Dispose();
            if (terminals is not null)
                await terminals.DisposeAsync();
            await sessions.DisposeAsync();
            log?.Dispose();
            throw;
        }
    }

    internal async Task WaitForShutdownAsync()
    {
        var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // Registered after the host's own stopping callbacks, so this one runs first.
        using var registration = Lifetime.ApplicationStopping.Register(() =>
        {
            BeginShutdownTiming("stop requested");
            stopping.TrySetResult();
        });
        await stopping.Task.ConfigureAwait(false);
    }

    public ValueTask DisposeAsync()
    {
        lock (lifecycle)
            return new(disposal ??= DisposeCoreAsync());
    }

    private async Task DisposeCoreAsync()
    {
        using var traceOwner = traces;
        var phases = BeginShutdownTiming(
            Lifetime.ApplicationStopping.IsCancellationRequested
                ? "stop requested"
                : "host disposal"
        );
        phases?.Mark("handoff");
        sessions.BeginShutdown();
        if (sessions.ManagedChannels is { } channels)
            await channels.StopIngressAsync();
        phases?.Mark("ingress");
        if (inboundMcp is not null)
            await inboundMcp.DisposeAsync().ConfigureAwait(false);
        phases?.Mark("inboundMcp");
        try
        {
            // Do not let RunAsync dispose ASP.NET (including Node sockets) first.
            await sessions.ShutdownAsync(phases).ConfigureAwait(false);
            // Any remainder when another caller had already started Session shutdown.
            phases?.Mark("sessionShutdown");
        }
        catch (SessionTurnDrainException error)
        {
            // Cross-platform, Main-only crash-like exit. No dependency teardown
            // or process-tree kill beneath cancellation-ignoring accepted work.
            Environment.FailFast("Accepted Session owners did not settle during shutdown.", error);
            throw;
        }
        if (sessions.ManagedChannels is { } managed)
            await managed.DisposeAsync();
        phases?.Mark("channels");
        await terminals.DisposeAsync().ConfigureAwait(false);
        phases?.Mark("terminals");
        await host.StopAsync().ConfigureAwait(false);
        phases?.Mark("httpStop");
        if (host is IAsyncDisposable asyncHost)
            await asyncHost.DisposeAsync().ConfigureAwait(false);
        else
            host.Dispose();
        phases?.Mark("hostDispose");
        await rotation.DisposeAsync().ConfigureAwait(false);
        channelStopping.Dispose();
        phases?.Mark("logRotation");
        await sessions.DisposeAsync(phases).ConfigureAwait(false);
        sessions.Secrets?.Dispose();
        phases?.Mark("secrets");
        if (phases is not null)
            Console.WriteLine("Main shutdown phases (ms): " + phases.Format() + ".");
        if (log is not null)
            Console.WriteLine("Main stopped.");
        log?.Dispose();
    }
}
