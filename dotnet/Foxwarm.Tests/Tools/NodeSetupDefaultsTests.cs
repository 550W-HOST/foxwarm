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
        var unreported = new JsonObject { ["nodeType"] = "cli-node" };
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
    }

    [Fact]
    public void TheCommandsResponseDescribesTheListener()
    {
        var json = new NodeListener("127.0.0.1", Configurable: true).ToJson(() =>
            [Interface("eth0", "192.168.1.20")]
        );
        Assert.True(json["localOnly"]!.GetValue<bool>());
        Assert.True(json["configurable"]!.GetValue<bool>());
        Assert.Equal("192.168.1.20", json["networkAddresses"]![0]!.GetValue<string>());
        Assert.Single(json["networkAddresses"]!.AsArray());
    }
}
