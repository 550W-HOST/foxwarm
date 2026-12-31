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
    internal JsonObject ToJson(
        string? publicAddress = null,
        Func<IEnumerable<Interface>>? interfaces = null
    ) =>
        new()
        {
            ["localOnly"] = LocalOnly,
            ["configurable"] = Configurable,
            ["container"] = Container,
            ["publicAddress"] = string.IsNullOrEmpty(publicAddress)
                ? null
                : publicAddress.TrimEnd('/'),
            ["networkAddresses"] = new JsonArray(
                NetworkAddresses(interfaces)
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
    internal IReadOnlyList<string> NetworkAddresses(Func<IEnumerable<Interface>>? interfaces = null)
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
        return Addresses(interfaces).Select(address => address.ToString()).Take(MaxAddresses).ToArray();
    }

    /// <summary>
    /// Every address <c>0.0.0.0</c> would open to other computers, including those beyond the
    /// few <see cref="NetworkAddresses"/> suggests.
    /// </summary>
    internal IReadOnlyList<string> OpenableAddresses(Func<IEnumerable<Interface>>? interfaces = null) =>
        LocalOnly && Configurable && !Container
            ? Addresses(interfaces).Select(address => address.ToString()).ToArray()
            : [];

    /// <summary>
    /// This computer has a public IPv4 address of its own, as many cloud servers do: listening
    /// on every address would put an unencrypted Main on the internet.
    /// </summary>
    internal bool PublicNetwork(Func<IEnumerable<Interface>>? interfaces = null) =>
        Configurable && !Container && Addresses(interfaces).Any(address => !Private(address));

    // RFC 1918, and the shared range that carriers and VPNs such as Tailscale use.
    private static bool Private(IPAddress address) =>
        address.GetAddressBytes() switch
        {
            [10, ..] or [192, 168, ..] => true,
            [172, >= 16 and <= 31, ..] => true,
            [100, >= 64 and <= 127, ..] => true,
            _ => false,
        };

    private static IPAddress[] Addresses(Func<IEnumerable<Interface>>? interfaces)
    {
        try
        {
            return (interfaces ?? SystemInterfaces)()
                .Where(item =>
                    item.Up
                    && !item.Loopback
                    && !BridgePrefixes.Any(prefix =>
                        item.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
                    )
                )
                // The network with a gateway is the one other computers are on, before virtual
                // switches and VPNs.
                .OrderByDescending(item => item.Gateway)
                .SelectMany(item => item.Addresses)
                .Where(address =>
                    address.AddressFamily == AddressFamily.InterNetwork
                    && !IPAddress.IsLoopback(address)
                    && !address.ToString().StartsWith("169.254.", StringComparison.Ordinal)
                )
                .Distinct()
                .ToArray();
        }
        catch (NetworkInformationException)
        {
            return [];
        }
    }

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
