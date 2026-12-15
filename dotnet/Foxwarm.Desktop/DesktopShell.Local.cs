using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Microsoft.Web.WebView2.Core;

namespace Foxwarm.Desktop;

// The local instance: Main in this process, started when a window shows it and stopped from the
// menu of any window.
internal sealed partial class DesktopShell
{
    private MainHost? host;
    // Held while local Main runs in this process; released after it is disposed, so a later start can take it.
    private InstallationLock? localLock;
    // The current start of local Main: its endpoint, or null after a failed start. Null while stopped.
    private Task<Uri?>? local;
    // Posting the token and setting the sign-in cookie, once per start.
    private Task? localSignIn;
    // A stop in progress; a window that asks for the local instance meanwhile waits for it.
    private Task? localStop;
    // Main being drained and disposed; the installation lock is released only after it.
    private Task? localDisposal;
    private string localToken = "";
    private bool stoppingLocal;
    // The local endpoint of the last start; Main keeps its port across restarts.
    private Uri? localEndpoint;

    internal string LocalError { get; private set; } = "";

    /// <summary>Whether local Main runs (the menus offer to stop it).</summary>
    internal bool LocalRunning => host is not null && !stoppingLocal;

    /// <summary>Whether local Main has started and isn't stopping, so a window can open it right away.</summary>
    internal bool LocalReady =>
        local is { IsCompletedSuccessfully: true } started && started.Result is not null && !stoppingLocal;

    internal bool IsLocal(Uri scope) => scope == localEndpoint;

    /// <summary>
    /// Starts local Main unless it runs or is starting; a failed start is kept until
    /// <paramref name="retry"/>. With a web view of the profile, the first caller after a start
    /// also signs the profile in. A start that succeeds reopens the windows that show the local
    /// instance as stopped or failed.
    /// </summary>
    internal async Task<Uri?> EnsureLocalAsync(CoreWebView2? core, bool retry = false)
    {
        while (localStop is { IsCompleted: false } stopping)
            await stopping;
        // Exit began while this start waited for a stop: Main must not start again.
        if (Exiting)
            return null;
        if (retry && local is { IsCompleted: true } previous && await previous is null)
            local = null;
        var starting = local is null;
        var endpoint = await (local ??= StartLocalAsync());
        if (endpoint is null)
            return null;
        if (core is not null)
        {
            var signIn = localSignIn ??= AuthenticateAsync(core, endpoint, localToken);
            try
            {
                await signIn;
            }
            catch
            {
                if (localSignIn == signIn)
                    localSignIn = null;
                throw;
            }
        }
        if (starting)
            foreach (var window in windows.ToArray())
                if (window.WaitingForLocal)
                    _ = window.SwitchAsync(null);
        return endpoint;
    }

    private async Task<Uri?> StartLocalAsync()
    {
        try
        {
            var startup = MainPhaseTimeline.StartNow();
            var paths = HostPaths.ForDataRoot(data);
            localLock ??= InstallationLock.Acquire(paths.DataRoot);
            startup.Mark("lock");
            var configuration = new ModelConfiguration(paths);
            var dist = HttpAssets.WebUiDirectory(configuration.Paths);
            if (dist is null)
                throw new InvalidDataException(
                    "The WebUI is missing. Extract the complete Foxwarm ZIP and try again."
                );
            var http = await HttpServerSettings.CaptureDesktopAsync(data);
            startup.Mark("configuration");
            var started = await Task.Run(async () =>
            {
                var embedded = await MainHost.CreateAsync(
                    [],
                    configuration,
                    http,
                    dist,
                    captureDiagnostics: true,
                    startup: startup,
                    hostTools: desktop
                );
                try
                {
                    await embedded.StartAsync();
                    return embedded;
                }
                catch
                {
                    await embedded.DisposeAsync();
                    throw;
                }
            });
            host = started;
            localToken = http.Token;
            localSignIn = null;
            _ = ObserveHostAsync(started);
            var endpoint = new Uri(http.Address.BaseUrl);
            localEndpoint = endpoint;
            await File.WriteAllTextAsync(
                Path.Combine(data, "state", "desktop-port"),
                endpoint.Port.ToString(System.Globalization.CultureInfo.InvariantCulture)
            );
            return endpoint;
        }
        catch (Exception error)
        {
            LocalError = error.Message;
            if (host is { } failed)
            {
                host = null;
                await failed.DisposeAsync();
            }
            ReleaseLocalLock();
            return null;
        }
    }

    // Main stopping on its own (an administrative shutdown) still ends the app.
    private async Task ObserveHostAsync(MainHost running)
    {
        await running.WaitForShutdownAsync();
        if (!Exiting && !stoppingLocal && ReferenceEquals(host, running))
            ExitApplication();
    }

    /// <summary>
    /// Stops local Main after the confirmation in <paramref name="asking"/>, which names the
    /// other windows that show the local instance. Every such window then shows it as stopped;
    /// a window that selects the local instance starts it again.
    /// </summary>
    internal async Task StopLocalAsync(DesktopWindow asking)
    {
        if (host is not { } running || stoppingLocal || Exiting)
            return;
        var others = windows.Count(window => window != asking && window.Instance is null);
        var detail = DesktopInstances.StopLocalText(running.RunningSessionCount(), others, asking.Instance is null);
        if (!await asking.ConfirmStopAsync(detail) || !ReferenceEquals(host, running) || stoppingLocal || Exiting)
            return;
        await StopLocalCoreAsync();
    }

    /// <summary>
    /// After the web view of a window that shows the local instance failed to start: local Main
    /// stops through the ordinary stop when no window with a working web view shows it. A failed
    /// window on a remote never stops it, nor does one while other windows keep it.
    /// </summary>
    private async Task StopUnusedLocalAsync(DesktopWindow failed)
    {
        if (
            failed.Instance is not null
            || host is null
            || stoppingLocal
            || Exiting
            || windows.Any(window => !window.ViewFailed && window.Instance is null)
        )
            return;
        await StopLocalCoreAsync();
    }

    // Every window that shows the local instance shows it as stopping and then stopped (a window
    // whose web view failed keeps its message); a window that selects it meanwhile waits for the stop.
    private async Task StopLocalCoreAsync()
    {
        stoppingLocal = true;
        var stopped = new TaskCompletionSource();
        localStop = stopped.Task;
        try
        {
            var showing = windows
                .Where(window => !window.ViewFailed && window.Instance is null)
                .Select(window => (Window: window, Generation: window.BeginLocalStop()))
                .ToArray();
            await StopLocalHostAsync();
            foreach (var (window, generation) in showing)
                window.LocalStopped(generation);
        }
        finally
        {
            stoppingLocal = false;
            stopped.SetResult();
        }
    }

    private async Task StopLocalHostAsync()
    {
        // A start in progress (Quit during a switch) finishes first, so its Main is drained too.
        if (local is { IsCompleted: false } pending)
            await pending;
        // So does a stop that is still draining Main (Exit during Stop): the lock stays held until then.
        while (localDisposal is { IsCompleted: false } draining)
            await draining;
        var running = host;
        host = null;
        local = null;
        localSignIn = null;
        if (running is not null)
        {
            // Off the UI thread: Main's drain runs synchronously up to its first wait, which can
            // include saving Sessions, and the windows stay responsive meanwhile. Exit waits for it above.
            var disposal = Task.Run(async () => await running.DisposeAsync());
            localDisposal = disposal;
            await disposal;
        }
        ReleaseLocalLock();
    }

    private void ReleaseLocalLock()
    {
        localLock?.Dispose();
        localLock = null;
    }

    private static async Task AuthenticateAsync(CoreWebView2 core, Uri endpoint, string token)
    {
        using var handler = new HttpClientHandler
        {
            UseCookies = false,
            AllowAutoRedirect = false,
            UseProxy = false,
        };
        using var client = new HttpClient(handler) { BaseAddress = endpoint };
        using var response = await client.PostAsJsonAsync(
            "api/auth", new JsonObject { ["token"] = token }, MainJsonContext.Text.JsonObject
        );
        response.EnsureSuccessStatusCode();
        var auth = DesktopAuthCookie.For(endpoint, token, DateTimeOffset.UtcNow);
        var cookie = core.CookieManager.CreateCookie(
            DesktopAuthCookie.Name,
            auth.Value,
            auth.Domain,
            auth.Path
        );
        cookie.IsHttpOnly = true;
        cookie.IsSecure = auth.Secure;
        cookie.SameSite = Enum.Parse<CoreWebView2CookieSameSiteKind>(DesktopAuthCookie.SameSite);
        cookie.Expires = auth.Expires.ToUnixTimeSeconds();
        core.CookieManager.AddOrUpdateCookie(cookie);
    }
}
