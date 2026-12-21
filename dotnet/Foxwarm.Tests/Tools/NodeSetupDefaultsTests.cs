using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;

namespace Foxwarm.Tests;

/// <summary>
/// What New nodes starts from: the installation directory a command uses when the operator
/// gives none, and the description of Main's own listener with this computer's addresses.
/// </summary>
public sealed class NodeSetupDefaultsTests
{
    private static NodeListener.Interface Interface(string name, params string[] addresses) =>
        new(name, Up: true, Loopback: false, addresses.Select(IPAddress.Parse).ToArray());

    [Fact]
    public void LinuxAndMacCommandsDefaultToTheHomeDirectory()
    {
        Assert.Equal("~/foxwarm-node", NodeBootstrap.LinuxInstallDirectory);
        Assert.Equal("~/foxwarm-node", NodeBootstrap.MacInstallDirectory);
    }

    [Fact]
    public void ReconnectingANodeWithoutLaunchFactsKeepsTheEarlierLinuxDirectory()
    {
        var bootstrap = new NodeBootstrap(null!, PublicWebAddress.Capture(3001));
        // It connected before launch facts were reported.
        var unreported = new JsonObject { ["nodeType"] = "cli-node", ["lastSeenAt"] = 1 };
        Assert.Equal(
            "/opt/foxwarm-node",
            bootstrap.ExistingLaunch(unreported, new JsonObject())["installDir"]!.GetValue<string>()
        );
        // Another launcher starts from that method's current default.
        Assert.Equal(
            "~/foxwarm-node",
            bootstrap.ExistingLaunch(
                unreported,
                new JsonObject { ["method"] = "bareMetalInstall" }
            )["installDir"]!.GetValue<string>()
        );
        // A Node created now that hasn't connected yet uses the current default.
        var created = new JsonObject { ["nodeType"] = "cli-node", ["createdAt"] = 1 };
        Assert.Equal(
            "~/foxwarm-node",
            bootstrap.ExistingLaunch(created, new JsonObject())["installDir"]!.GetValue<string>()
        );
        // Reported facts name the directory the Node actually uses.
        var reported = new JsonObject
        {
            ["nodeType"] = "cli-node",
            ["launchInfo"] = new JsonObject
            {
                ["method"] = "bareMetal",
                ["installDir"] = "/srv/node",
            },
        };
        Assert.Equal(
            "/srv/node",
            bootstrap.ExistingLaunch(reported, new JsonObject())["installDir"]!.GetValue<string>()
        );
    }

    [Fact]
    public void ReconnectOffersTheAddressTheNodeLastConnectedWith()
    {
        var bootstrap = new NodeBootstrap(null!, PublicWebAddress.Capture(3001));
        JsonObject Record(string? main) =>
            new()
            {
                ["nodeType"] = "cli-node",
                ["launchInfo"] = NodeBootstrap.LaunchInfo(
                    new JsonObject
                    {
                        ["method"] = "bareMetal",
                        ["installDir"] = "/srv/node",
                        ["mainUrl"] = main,
                    }
                ),
            };
        Assert.Equal(
            "http://192.168.1.20:3001/app",
            NodeBootstrap.ReportedMainUrl(Record("http://192.168.1.20:3001/app/"))
        );
        // A WebSocket form maps to its HTTP address; an unusable one is no address.
        Assert.Equal(
            "https://foxwarm.example.com",
            NodeBootstrap.ReportedMainUrl(Record("wss://foxwarm.example.com"))
        );
        Assert.Null(NodeBootstrap.ReportedMainUrl(Record("ftp://host")));
        Assert.Null(NodeBootstrap.ReportedMainUrl(Record(null)));
        // The address is the command's base URL, not a launcher field.
        var launch = bootstrap.ExistingLaunch(Record("http://192.168.1.20:3001"), new JsonObject());
        Assert.Null(launch["mainUrl"]);
        Assert.Equal("/srv/node", launch["installDir"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("127.0.0.1", true)]
    [InlineData("::1", true)]
    [InlineData("0.0.0.0", false)]
    [InlineData("::", false)]
    [InlineData("192.168.1.20", false)]
    public void TheListenerIsLocalOnlyOnLoopback(string bindAddress, bool localOnly) =>
        Assert.Equal(localOnly, new NodeListener(bindAddress, Configurable: true).LocalOnly);

    [Fact]
    public void NetworkAddressesAreActiveNonLoopbackIPv4WithoutBridges()
    {
        var interfaces = new[]
        {
            new NodeListener.Interface("lo", Up: true, Loopback: true, [IPAddress.Loopback]),
            Interface("eth0", "192.168.1.20", "fe80::1", "169.254.3.4"),
            Interface("docker0", "172.17.0.1"),
            Interface("br-1a2b", "172.18.0.1"),
            new NodeListener.Interface(
                "wlan0",
                Up: false,
                Loopback: false,
                [IPAddress.Parse("10.1.1.1")]
            ),
            Interface("tailscale0", "100.64.0.7", "192.168.1.20"),
            Interface("eth1", "10.0.0.5"),
            Interface("eth2", "10.0.0.6"),
        };
        var listener = new NodeListener("127.0.0.1", Configurable: true);
        Assert.Equal(
            ["192.168.1.20", "100.64.0.7", "10.0.0.5"],
            listener.NetworkAddresses(() => interfaces)
        );
        // A listener on one specific address is reached only there.
        Assert.Equal(
            ["192.168.1.20"],
            new NodeListener("192.168.1.20", Configurable: true).NetworkAddresses(() => interfaces)
        );
        Assert.Equal(
            ["[fd00::5]"],
            new NodeListener("fd00::5", Configurable: true).NetworkAddresses(() => interfaces)
        );
        // Desktop can't open its listener to other devices, so it offers none.
        Assert.Empty(
            new NodeListener("127.0.0.1", Configurable: false).NetworkAddresses(() => interfaces)
        );
        // A container's interfaces are its own; other computers use its host's address.
        Assert.Empty(
            new NodeListener("0.0.0.0", Configurable: true, Container: true).NetworkAddresses(() =>
                interfaces
            )
        );
    }

    [Fact]
    public void TheCommandsResponseDescribesTheListener()
    {
        var json = new NodeListener("127.0.0.1", Configurable: true).ToJson(interfaces: () =>
            [Interface("eth0", "192.168.1.20")]
        );
        Assert.True(json["localOnly"]!.GetValue<bool>());
        Assert.True(json["configurable"]!.GetValue<bool>());
        Assert.False(json["container"]!.GetValue<bool>());
        Assert.Null(json["publicAddress"]);
        Assert.Equal("192.168.1.20", json["networkAddresses"]![0]!.GetValue<string>());
        Assert.Single(json["networkAddresses"]!.AsArray());
        // Behind a proxy or tunnel, the configured public address is the one to use.
        var proxied = new NodeListener("127.0.0.1", Configurable: true).ToJson(
            "https://foxwarm.example.com/app/",
            () => []
        );
        Assert.Equal(
            "https://foxwarm.example.com/app",
            proxied["publicAddress"]!.GetValue<string>()
        );
    }
}
