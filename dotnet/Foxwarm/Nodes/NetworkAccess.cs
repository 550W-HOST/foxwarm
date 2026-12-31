using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Nodes;

/// <summary>
/// The addresses Main listens on besides its startup listener, as Kestrel endpoint
/// configuration: Kestrel binds an added endpoint without touching the others.
/// </summary>
internal sealed class NetworkEndpoints : ConfigurationProvider, IConfigurationSource
{
    public IConfigurationProvider Build(IConfigurationBuilder builder) => this;

    internal void Set(IEnumerable<string> urls)
    {
        Data = urls.ToDictionary(
            url => $"Kestrel:Endpoints:Network {url.Replace(":", "_")}:Url",
            string? (url) => url,
            StringComparer.OrdinalIgnoreCase
        );
        OnReload();
    }
}

/// <summary>
/// "Allow other devices to connect" in New nodes. Turning it on listens on this computer's
/// network addresses at once and saves <c>bot.httpHost: 0.0.0.0</c>, which the next start
/// uses. Turning it off only saves the loopback address: closing the listener now would drop
/// connections in use.
/// </summary>
/// <param name="urls">The addresses the server is bound to.</param>
internal sealed class NetworkAccess(
    ModelConfiguration configuration,
    NodeListener listener,
    NetworkEndpoints endpoints,
    int port,
    Func<IEnumerable<string>> urls,
    Func<IEnumerable<NodeListener.Interface>>? interfaces = null
)
{
    private static readonly TimeSpan BindTimeout = TimeSpan.FromSeconds(3);
    private readonly SemaphoreSlim gate = new(1);
    private volatile bool opened;

    private string? ConfiguredUrl => Sessions.SessionWait.Text(configuration.AppConfiguration["url"]);

    /// <summary>Other devices can connect now.</summary>
    private bool Open => opened || !listener.LocalOnly;

    /// <summary>
    /// The switch is for an installation whose listener follows <c>bot.httpHost</c> and that
    /// is reached directly: not Desktop, a container, a configured public address, a computer
    /// on a public network, or a listener on one chosen address.
    /// </summary>
    private bool Offered =>
        listener.Configurable
        && !listener.Container
        && (!Uri.TryCreate(ConfiguredUrl, UriKind.Absolute, out var url) || url.IsLoopback)
        && !listener.PublicNetwork(interfaces)
        && (
            listener.LocalOnly
            || Sessions.SessionWait.Text(configuration.AppConfiguration["bot"]?["httpHost"])
                == HttpServerSettings.WildcardAddress
        );

    internal JsonObject ToJson()
    {
        var json = listener.ToJson(ConfiguredUrl, interfaces);
        json["localOnly"] = !Open;
        json["publicNetwork"] = listener.PublicNetwork(interfaces);
        json["networkAccess"] = Offered
            ? new JsonObject
            {
                ["open"] = Open,
                ["saved"] = configuration.SavedListenAddress() is { } saved
                    ? saved == HttpServerSettings.WildcardAddress
                    : Open,
            }
            : null;
        return json;
    }

    /// <summary>
    /// The address a new Node starts from when the browser shows a loopback one, which only
    /// works on this computer: this computer's first network address, once Main accepts it.
    /// </summary>
    internal string? ReachableAddress(string? browserAddress) =>
        Open
        && Uri.TryCreate(browserAddress, UriKind.Absolute, out var url)
        && url.IsLoopback
        && listener.NetworkAddresses(interfaces).FirstOrDefault() is { } host
            ? Url(host)
            : browserAddress;

    /// <summary>
    /// Saves the choice. Returns the address Main couldn't listen on, in which case nothing
    /// was saved: the same address would also stop the next start.
    /// </summary>
    internal async Task<string?> SetAsync(bool allow)
    {
        await gate.WaitAsync();
        try
        {
            if (!Offered)
                throw new InvalidDataException("This installation's listener can't be changed here.");
            if (!allow)
            {
                await configuration.SaveListenAddressAsync(
                    listener.LocalOnly ? listener.BindAddress : "127.0.0.1"
                );
                return null;
            }
            var addresses = listener.OpenableAddresses(interfaces).Select(Url).ToArray();
            if (addresses.Length > 0 && await ListenAsync(addresses) is { } failed)
                return failed;
            try
            {
                await configuration.SaveListenAddressAsync(HttpServerSettings.WildcardAddress);
            }
            catch when (!opened)
            {
                endpoints.Set([]);
                throw;
            }
            if (addresses.Length > 0)
            {
                opened = true;
                configuration.OpenedListenAddress = HttpServerSettings.WildcardAddress;
            }
            return null;
        }
        finally
        {
            gate.Release();
        }
    }

    // Kestrel applies the added endpoints in the background and only logs a failed one, so
    // success is the address appearing among the server's bound addresses.
    private async Task<string?> ListenAsync(string[] addresses)
    {
        var before = urls().ToArray();
        endpoints.Set(addresses);
        var deadline = DateTime.UtcNow + BindTimeout;
        string? missing;
        while ((missing = addresses.FirstOrDefault(address => !urls().Contains(address))) is not null)
        {
            if (DateTime.UtcNow > deadline)
            {
                endpoints.Set(addresses.Where(before.Contains));
                return new Uri(missing).Authority;
            }
            await Task.Delay(50);
        }
        return null;
    }

    private string Url(string host) => $"http://{host}:{port}";
}
