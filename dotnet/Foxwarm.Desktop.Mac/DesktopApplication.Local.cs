using System.Net.Http.Json;
using System.Text.Json.Nodes;
using AppKit;
using Foundation;
using Foxwarm.DesktopControl;
using Foxwarm.Models;
using WebKit;

namespace Foxwarm.Desktop;

// The local instance: Main in this process, started when a window shows it and stopped from the
// menu of any window.
internal sealed partial class DesktopApplication
{
    private MainHost? host;
    // The desktop tools local Main's master offers ([D-desktop-local-desktop-tools]). They need a
    // desktop driver and macOS has none yet, so this is null: master offers no desktop tools and
    // the menu has no Allow desktop control.
    private DesktopTools? desktop;
    // Held while local Main runs in this process; released after it is disposed, so a later start can take it.
    private InstallationLock? localLock;
    // The current start of local Main: its endpoint, or null after a failed start. Null while stopped.
    private Task<Uri?>? local;
    // A stop in progress; a window that asks for the local instance meanwhile waits for it.
    private Task? localStop;
    // Main being drained and disposed; the installation lock is released only after it.
    private Task? localDisposal;
    private bool stoppingLocal;
    // The local endpoint of the last start; Main keeps its port across restarts.
    private Uri? localEndpoint;

    internal string LocalError { get; private set; } = "";

    /// <summary>Whether local Main runs (the menus offer to stop it).</summary>
    internal bool LocalRunning => host is not null && !stoppingLocal;

    /// <summary>Whether local Main has started and isn't stopping, so a window can open it right away.</summary>
    internal bool LocalReady =>
        local is { IsCompletedSuccessfully: true } started && started.Result is not null && !stoppingLocal;

    internal bool IsLocal(Uri target) => target == localEndpoint;

    /// <summary>
    /// Starts local Main unless it runs or is starting; a failed start is kept until
    /// <paramref name="retry"/>. A start that succeeds reopens the windows that show the local
    /// instance as stopped or failed.
    /// </summary>
    internal async Task<Uri?> EnsureLocalAsync(bool retry = false)
    {
        while (localStop is { IsCompleted: false } stopping)
            await stopping;
        // Quit began while this start waited for a stop: Main must not start again.
        if (Exiting)
            return null;
        if (retry && local is { IsCompleted: true } previous && await previous is null)
            local = null;
        var starting = local is null;
        var endpoint = await (local ??= StartLocalAsync());
        if (endpoint is not null && starting)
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
                throw new InvalidDataException("The WebUI is missing from the Foxwarm application.");
            var http = await HttpServerSettings.CaptureDesktopAsync(data);
            startup.Mark("configuration");
            var started = await Task.Run(async () =>
            {
                var result = await MainHost.CreateAsync(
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
                    await result.StartAsync();
                    return result;
                }
                catch
                {
                    await result.DisposeAsync();
                    throw;
                }
            });
            host = started;
            _ = ObserveHostAsync(started);
            var endpoint = new Uri(http.Address.BaseUrl);
            localEndpoint = endpoint;
            await File.WriteAllTextAsync(
                Path.Combine(data, "state", "desktop-port"),
                endpoint.Port.ToString(System.Globalization.CultureInfo.InvariantCulture)
            );
            await AuthenticateAsync(endpoint, http.Token);
            return endpoint;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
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

    private static async Task AuthenticateAsync(Uri endpoint, string token)
    {
        using var handler = new HttpClientHandler
        {
            UseCookies = false,
            AllowAutoRedirect = false,
            UseProxy = false,
        };
        using var client = new HttpClient(handler) { BaseAddress = endpoint };
        using var response = await client.PostAsJsonAsync(
            "api/auth",
            new JsonObject { ["token"] = token },
            MainJsonContext.Text.JsonObject
        );
        response.EnsureSuccessStatusCode();
        var auth = DesktopAuthCookie.For(endpoint, token, DateTimeOffset.UtcNow);
        using var properties = new NSMutableDictionary
        {
            [NSHttpCookie.KeyName] = new NSString(DesktopAuthCookie.Name),
            [NSHttpCookie.KeyValue] = new NSString(auth.Value),
            [NSHttpCookie.KeyDomain] = new NSString(auth.Domain),
            [NSHttpCookie.KeyPath] = new NSString(auth.Path),
            [NSHttpCookie.KeyExpires] = (NSDate)auth.Expires.UtcDateTime,
            // NSHTTPCookieSameSiteLax is "lax".
            [NSHttpCookie.KeySameSitePolicy] = new NSString(DesktopAuthCookie.SameSite.ToLowerInvariant()),
            [new NSString("HttpOnly")] = new NSString("TRUE"),
        };
        if (auth.Secure)
            properties[NSHttpCookie.KeySecure] = new NSString("TRUE");
        using var cookie = new NSHttpCookie(properties);
        await WKWebsiteDataStore.DefaultDataStore.HttpCookieStore.SetCookieAsync(cookie);
    }

    // Main stopping on its own (an administrative shutdown) still ends the app.
    private async Task ObserveHostAsync(MainHost running)
    {
        await running.WaitForShutdownAsync();
        NSApplication.SharedApplication.BeginInvokeOnMainThread(() =>
        {
            if (!Exiting && !stoppingLocal && ReferenceEquals(host, running))
                NSApplication.SharedApplication.Terminate(null);
        });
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
        if (!await ConfirmStopAsync(asking, detail) || !ReferenceEquals(host, running) || stoppingLocal || Exiting)
            return;
        stoppingLocal = true;
        var stopped = new TaskCompletionSource();
        localStop = stopped.Task;
        try
        {
            var showing = windows
                .Where(window => window.Instance is null)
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
        // So does a stop that is still draining Main (Quit during Stop): the lock stays held until then.
        while (localDisposal is { IsCompleted: false } draining)
            await draining;
        var running = host;
        host = null;
        local = null;
        if (running is not null)
        {
            // Off the UI thread: Main's drain runs synchronously up to its first wait, which can
            // include saving Sessions, and the windows stay responsive meanwhile. Quit waits for it above.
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
}
