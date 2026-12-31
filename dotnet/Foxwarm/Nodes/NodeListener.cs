using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json.Nodes;

namespace Foxwarm.Nodes;

/// <summary>
/// What New nodes tells the operator about Main's own listener: whether only this computer can
/// connect, whether <c>bot.httpHost</c> can change that, and this computer's network addresses
/// for another computer to use.
/// </summary>
/// <param name="BindAddress">The address Main listens on, as <see cref="HttpServerSettings.ListenAddress"/> gives it.</param>
/// <param name="Configurable">The listener follows <c>bot.httpHost</c> (not Desktop, which ignores it).</param>
/// <param name="Container">Main runs in a container, whose interface addresses other computers can't use.</param>
internal sealed record NodeListener(string BindAddress, bool Configurable, bool Container = false)
{
    /// <summary>
    /// Main runs in a container: Docker's <c>/.dockerenv</c>, Podman's <c>/run/.containerenv</c>,
    /// or the official image's entry point.
    /// </summary>
    internal static bool DetectContainer() =>
        File.Exists("/.dockerenv")
        || File.Exists("/run/.containerenv")
        || File.Exists("/usr/local/bin/foxwarm-entrypoint");

    private const int MaxAddresses = 3;

    // Container and virtual-machine bridges are addresses of this computer that another
    // computer normally can't reach.
    private static readonly string[] BridgePrefixes =
    [
        "docker",
        "br-",
        "veth",
        "virbr",
        "cni",
        "flannel",
        "podman",
        "lxcbr",
        "vmnet",
        "vboxnet",
    ];

    internal bool LocalOnly =>
        IPAddress.TryParse(BindAddress, out var address) && IPAddress.IsLoopback(address);

    /// <summary>One network interface as <see cref="NetworkAddresses"/> reads it.</summary>
    internal sealed record Interface(
        string Name,
        bool Up,
        bool Loopback,
        IReadOnlyList<IPAddress> Addresses,
        bool Gateway = false
    );

    /// <param name="publicAddress">The configured public <c>url</c>, which reaches Main through a proxy or tunnel.</param>
    internal JsonObject ToJson(string? publicAddress = null, Func<IEnumerable<Interface>>? interfaces = null) =>
        ToJson(publicAddress, NetworkAddresses(interfaces));

    internal JsonObject ToJson(string? publicAddress, IReadOnlyList<string> networkAddresses) =>
        new()
        {
            ["localOnly"] = LocalOnly,
            ["configurable"] = Configurable,
            ["container"] = Container,
            ["publicAddress"] = string.IsNullOrEmpty(publicAddress)
                ? null
                : publicAddress.TrimEnd('/'),
            ["networkAddresses"] = new JsonArray(
                networkAddresses
                    .Select(item => (JsonNode?)JsonValue.Create(item))
                    .ToArray()
            ),
        };

    /// <summary>
    /// Hosts another computer could use: the listen address itself when it is one specific
    /// address; otherwise (wildcard, or loopback, which <c>0.0.0.0</c> would open) the IPv4
    /// addresses of active non-loopback interfaces, without link-local and bridge addresses.
    /// Desktop can't open its listener and a container's addresses are its own, so they list none.
    /// </summary>
    /// <param name="usable">Keeps only the addresses Main serves now, where that isn't all of them.</param>
    internal IReadOnlyList<string> NetworkAddresses(
        Func<IEnumerable<Interface>>? interfaces = null,
        Func<string, bool>? usable = null
    ) => NetworkAddresses(HostAddresses(interfaces), usable);

    internal IReadOnlyList<string> NetworkAddresses(
        IReadOnlyList<HostAddress>? network,
        Func<string, bool>? usable = null
    )
    {
        if (!Configurable || Container)
            return [];
        if (
            IPAddress.TryParse(BindAddress, out var bound)
            && !IPAddress.IsLoopback(bound)
            && !bound.Equals(IPAddress.Any)
            && !bound.Equals(IPAddress.IPv6Any)
        )
            return [HttpServerSettings.UrlHost(BindAddress)];
        return (network ?? [])
            .Where(item => !item.Virtual && usable?.Invoke(item.Address) != false)
            .Select(item => item.Address)
            .Take(MaxAddresses)
            .ToArray();
    }

    /// <param name="Address">An IPv4 address <c>0.0.0.0</c> opens to others.</param>
    /// <param name="Public">Routable on the internet.</param>
    /// <param name="Virtual">On a bridge or tunnel another computer normally can't use.</param>
    internal sealed record HostAddress(string Address, bool Public, bool Virtual);

    /// <summary>
    /// This computer's own IPv4 addresses other than loopback and link-local ones, those on
    /// bridges included: a server can hold its public address on one. The network with a gateway
    /// comes first, since that is the one other computers are on. Null when the system couldn't
    /// say, which is no evidence that opening Main is safe.
    /// </summary>
    internal static IReadOnlyList<HostAddress>? HostAddresses(Func<IEnumerable<Interface>>? interfaces = null)
    {
        try
        {
            return (interfaces ?? SystemInterfaces)()
                .Where(item => item.Up && !item.Loopback)
                .OrderByDescending(item => item.Gateway)
                .SelectMany(item =>
                {
                    var bridge = BridgePrefixes.Any(prefix =>
                        item.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
                    );
                    return item.Addresses.Select(address => (address, bridge));
                })
                .Where(item =>
                    item.address.AddressFamily == AddressFamily.InterNetwork
                    && !IPAddress.IsLoopback(item.address)
                    && !item.address.ToString().StartsWith("169.254.", StringComparison.Ordinal)
                )
                .DistinctBy(item => item.address)
                .Select(item =>
                {
                    var bytes = item.address.GetAddressBytes();
                    // 198.18.0.0/15 isn't routed; proxy tools give it to their tunnel interface.
                    var tunnel = bytes is [198, 18 or 19, ..];
                    return new HostAddress(
                        item.address.ToString(),
                        Public: !tunnel && !Private(bytes),
                        Virtual: item.bridge || tunnel
                    );
                })
                .ToArray();
        }
        catch (NetworkInformationException)
        {
            return null;
        }
    }

    // RFC 1918, and the shared range that carriers and VPNs such as Tailscale use.
    private static bool Private(byte[] address) =>
        address switch
        {
            [10, ..] or [192, 168, ..] => true,
            [172, >= 16 and <= 31, ..] => true,
            [100, >= 64 and <= 127, ..] => true,
            _ => false,
        };

    private static IEnumerable<Interface> SystemInterfaces() =>
        NetworkInterface
            .GetAllNetworkInterfaces()
            .Select(item =>
            {
                var properties = item.GetIPProperties();
                return new Interface(
                    item.Name,
                    item.OperationalStatus == OperationalStatus.Up,
                    item.NetworkInterfaceType == NetworkInterfaceType.Loopback,
                    properties.UnicastAddresses.Select(address => address.Address).ToArray(),
                    properties.GatewayAddresses.Any(gateway =>
                        gateway.Address.AddressFamily == AddressFamily.InterNetwork
                        && !gateway.Address.Equals(IPAddress.Any)
                    )
                );
            });
}
