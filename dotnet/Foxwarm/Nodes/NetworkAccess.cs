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
    /// <summary>
    /// Why the switch couldn't change: <c>interfaces</c> (this computer's addresses can't be
    /// read), <c>address</c> (Main can't listen on <paramref name="Address"/>) or <c>save</c>
    /// (the config file can't be written).
    /// </summary>
    internal sealed record Failure(string Reason, string? Address = null)
    {
        internal JsonObject ToJson() => new() { ["reason"] = Reason, ["address"] = Address };
    }

    private static readonly TimeSpan BindTimeout = TimeSpan.FromSeconds(3);
    private readonly SemaphoreSlim gate = new(1);

    // The URLs the switch added to the startup listener. They stay until the restart.
    private volatile string[] added = [];

    private string? ConfiguredUrl => Sessions.SessionWait.Text(configuration.AppConfiguration["url"]);

    /// <summary>Other devices can connect now.</summary>
    private bool Open => added.Length > 0 || !listener.LocalOnly;

    /// <summary>
    /// The switch is for an installation whose listener follows <c>bot.httpHost</c> and that
    /// is reached directly: not Desktop, a container, a configured public address or a listener
    /// on one chosen address.
    /// </summary>
    /// <param name="closing">
    /// Whether it is about turning off. An installation that never set <c>bot.httpHost</c> listens
    /// on every address by default; it gets the switch only to close that.
    /// </param>
    private bool Switchable(bool closing) =>
        listener.Configurable
        && !listener.Container
        && (!Uri.TryCreate(ConfiguredUrl, UriKind.Absolute, out var url) || url.IsLoopback)
        && (
            listener.LocalOnly
            || Sessions.SessionWait.Text(configuration.AppConfiguration["bot"]?["httpHost"]) switch
            {
                HttpServerSettings.WildcardAddress => true,
                null => closing,
                _ => false,
            }
        );

    internal JsonObject ToJson()
    {
        var network = NodeListener.HostAddresses(interfaces);
        var publicAddresses = (network ?? []).Where(item => item.Public).Select(item => item.Address).ToArray();
        // A computer directly on the internet would put an unencrypted Main there: the switch can
        // then only be turned off, and there is none once Main accepts just this computer.
        var exposed = listener.Configurable && !listener.Container && publicAddresses.Length > 0;
        var address = configuration.SavedListenAddress();
        var saved = address is null ? Open : address == HttpServerSettings.WildcardAddress;
        // Closed in the file but not until the restart, whatever the network is by now.
        var closing = Open && IPAddress.TryParse(address, out var next) && IPAddress.IsLoopback(next);
        var served = ServedAddresses(network);
        var json = listener.ToJson(ConfiguredUrl, served);
        json["localOnly"] = !Open;
        json["publicNetwork"] = exposed;
        // Main's own unencrypted endpoints on the internet, where no credential should be sent.
        // Independent of the switch: a page opened from another device has none.
        json["publicAddresses"] = new JsonArray(publicAddresses.Select(item => (JsonNode)item).ToArray());
        json["port"] = port;
        json["networkAccess"] = Switchable(exposed || closing) && (!exposed || Open || saved)
            ? new JsonObject
            {
                ["open"] = Open,
                ["saved"] = saved,
                ["offOnly"] = exposed || !Switchable(closing: false),
                // The computer moved to another network since the switch was turned on.
                ["changed"] = !exposed && saved && added.Length > 0
                    && listener.NetworkAddresses(network).Any(item => !served.Contains(item)),
            }
            : null;
        return json;
    }

    // Addresses to suggest. Once the switch added listeners, only those Main really serves: the
    // computer can have moved to another network since. Never a public one.
    private IReadOnlyList<string> ServedAddresses(IReadOnlyList<NodeListener.HostAddress>? network)
    {
        network = network?.Where(item => !item.Public).ToArray();
        if (added.Length == 0)
            return listener.NetworkAddresses(network);
        var bound = urls().ToHashSet(StringComparer.Ordinal);
        return listener.NetworkAddresses(network, address => bound.Contains(Url(address)));
    }

    /// <summary>
    /// The address a new Node starts from when the browser shows a loopback one, which only
    /// works on this computer: the first network address Main serves.
    /// </summary>
    internal string? ReachableAddress(string? browserAddress) =>
        Open
        && Uri.TryCreate(browserAddress, UriKind.Absolute, out var url)
        && url.IsLoopback
        && ServedAddresses(NodeListener.HostAddresses(interfaces)).FirstOrDefault() is { } host
            ? Url(host)
            : browserAddress;

    /// <summary>
    /// The address for a Node that is on another computer for certain. A loopback one, configured
    /// or not, would be that computer itself, so a network address Main serves goes before it,
    /// then the address the browser uses from another device.
    /// </summary>
    internal string ElsewhereAddress(string address, string? browserAddress)
    {
        static bool Loopback(string? address) =>
            Uri.TryCreate(address, UriKind.Absolute, out var url) && url.IsLoopback;
        if (!Loopback(address))
            return address;
        var reachable = ReachableAddress(address)!;
        return Loopback(reachable) && !string.IsNullOrWhiteSpace(browserAddress) && !Loopback(browserAddress)
            ? browserAddress
            : reachable;
    }

    /// <summary>
    /// Saves the choice, or returns why it couldn't. A failure leaves the listeners as they
    /// were; <see cref="ToJson"/> has the setting the file really holds then.
    /// </summary>
    internal async Task<Failure?> SetAsync(bool allow)
    {
        await gate.WaitAsync();
        try
        {
            if (!Switchable(closing: !allow))
                throw new InvalidDataException("This installation's listener can't be changed here.");
            if (!allow)
                return await SaveAsync(listener.LocalOnly ? listener.BindAddress : "127.0.0.1");
            if (NodeListener.HostAddresses(interfaces) is not { } network)
                return new("interfaces");
            if (network.Any(item => item.Public))
                throw new InvalidDataException("This computer is directly on the internet.");
            if (!listener.LocalOnly)
                return await SaveAsync(HttpServerSettings.WildcardAddress);

            var previous = added;
            var wanted = network.Where(item => item.Active).Select(item => Url(item.Address)).ToArray();
            var all = previous.Union(wanted, StringComparer.Ordinal).ToArray();
            // An address that can't be used would also stop the next start.
            if (await ListenAsync(all, wanted) is { } missing)
            {
                endpoints.Set(previous);
                return new("address", new Uri(missing).Authority);
            }
            var kept = false;
            try
            {
                if (await SaveAsync(HttpServerSettings.WildcardAddress) is { } failure)
                    return failure;
                kept = true;
            }
            finally
            {
                if (!kept)
                    endpoints.Set(previous);
            }
            added = all;
            if (all.Length > 0)
                configuration.OpenedListenAddress = HttpServerSettings.WildcardAddress;
            return null;
        }
        finally
        {
            gate.Release();
        }
    }

    private async Task<Failure?> SaveAsync(string address)
    {
        try
        {
            await configuration.SaveListenAddressAsync(address);
            return null;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return new("save");
        }
    }

    // Kestrel applies the added endpoints in the background and only logs a failed one, so
    // success is the address appearing among the server's bound addresses. Endpoints that are
    // already bound aren't touched. Returns the first wanted one that is missing.
    private async Task<string?> ListenAsync(string[] all, string[] wanted)
    {
        endpoints.Set(all);
        var deadline = DateTime.UtcNow + BindTimeout;
        while (wanted.FirstOrDefault(address => !urls().Contains(address)) is { } missing)
        {
            if (DateTime.UtcNow > deadline)
                return missing;
            await Task.Delay(50);
        }
        return null;
    }

    private string Url(string host) => $"http://{host}:{port}";
}
