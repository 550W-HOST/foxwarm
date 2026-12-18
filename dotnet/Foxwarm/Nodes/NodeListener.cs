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
internal sealed record NodeListener(string BindAddress, bool Configurable)
{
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
        IReadOnlyList<IPAddress> Addresses
    );

    internal JsonObject ToJson(Func<IEnumerable<Interface>>? interfaces = null) =>
        new()
        {
            ["localOnly"] = LocalOnly,
            ["configurable"] = Configurable,
            ["networkAddresses"] = new JsonArray(
                NetworkAddresses(interfaces ?? SystemInterfaces)
                    .Select(item => (JsonNode?)JsonValue.Create(item))
                    .ToArray()
            ),
        };

    /// <summary>
    /// Hosts another computer could use: the listen address itself when it is one specific
    /// address; otherwise (wildcard, or loopback, which <c>0.0.0.0</c> would open) the IPv4
    /// addresses of active non-loopback interfaces, without link-local and bridge addresses.
    /// Desktop can't open its listener, so it lists none.
    /// </summary>
    internal IReadOnlyList<string> NetworkAddresses(Func<IEnumerable<Interface>> interfaces)
    {
        if (!Configurable)
            return [];
        if (
            IPAddress.TryParse(BindAddress, out var bound)
            && !IPAddress.IsLoopback(bound)
            && !bound.Equals(IPAddress.Any)
            && !bound.Equals(IPAddress.IPv6Any)
        )
            return [HttpServerSettings.UrlHost(BindAddress)];
        try
        {
            return interfaces()
                .Where(item =>
                    item.Up
                    && !item.Loopback
                    && !BridgePrefixes.Any(prefix =>
                        item.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
                    )
                )
                .SelectMany(item => item.Addresses)
                .Where(address =>
                    address.AddressFamily == AddressFamily.InterNetwork
                    && !IPAddress.IsLoopback(address)
                    && !address.ToString().StartsWith("169.254.", StringComparison.Ordinal)
                )
                .Select(address => address.ToString())
                .Distinct()
                .Take(MaxAddresses)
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
            .Select(item => new Interface(
                item.Name,
                item.OperationalStatus == OperationalStatus.Up,
                item.NetworkInterfaceType == NetworkInterfaceType.Loopback,
                item.GetIPProperties().UnicastAddresses.Select(address => address.Address).ToArray()
            ));
}
