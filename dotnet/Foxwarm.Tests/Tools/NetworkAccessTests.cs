using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Nodes;

namespace Foxwarm.Tests;

/// <summary>"Allow other devices to connect" and the restart instructions beside it.</summary>
public sealed class NetworkAccessTests : IDisposable
{
    private const string Local = "# mine\nbot:\n  # who can connect\n  httpHost: 127.0.0.1\n  httpPort: 3001\n";
    private readonly TempDirectory temp = new();
    private readonly NetworkEndpoints endpoints = new();
    private readonly List<string> bound = ["http://127.0.0.1:3001"];

    public void Dispose() => temp.Dispose();

    private string ConfigPath => Path.Combine(temp.Path, "state", "config.yaml");

    private ModelConfiguration Configuration(string yaml)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(ConfigPath)!);
        File.WriteAllText(ConfigPath, yaml);
        return new(HostPaths.ForDataRoot(temp.Path, temp.Path, environment: _ => null));
    }

    private NetworkAccess Access(
        ModelConfiguration configuration,
        string bind = "127.0.0.1",
        bool desktop = false,
        bool container = false,
        params string[] addresses
    ) =>
        new(
            configuration,
            new(bind, Configurable: !desktop, Container: container),
            endpoints,
            3001,
            () => bound,
            () => [new("eth0", Up: true, Loopback: false, addresses.Select(IPAddress.Parse).ToArray())]
        );

    private static JsonObject? Switch(NetworkAccess access) => access.ToJson()["networkAccess"] as JsonObject;

    private static (bool Open, bool Saved) State(NetworkAccess access) =>
        (Switch(access)!["open"]!.GetValue<bool>(), Switch(access)!["saved"]!.GetValue<bool>());

    [Fact]
    public async Task Turning_it_on_listens_and_saves_and_turning_it_off_only_saves()
    {
        var configuration = Configuration(Local);
        var access = Access(configuration, addresses: ["192.168.1.20", "10.0.0.5"]);
        Assert.Equal((false, false), State(access));
        Assert.Equal("http://127.0.0.1:3001", access.ReachableAddress("http://127.0.0.1:3001"));
        bound.AddRange(["http://192.168.1.20:3001", "http://10.0.0.5:3001"]);

        Assert.Null(await access.SetAsync(true));
        Assert.Equal((true, true), State(access));
        Assert.False(access.ToJson()["localOnly"]!.GetValue<bool>());
        Assert.True(endpoints.TryGet("Kestrel:Endpoints:Network http_//192.168.1.20_3001:Url", out var url));
        Assert.Equal("http://192.168.1.20:3001", url);
        Assert.Equal("http://192.168.1.20:3001", access.ReachableAddress("http://localhost:3001"));
        Assert.Equal("https://fox.example.com", access.ReachableAddress("https://fox.example.com"));
        Assert.Equal(Local.Replace("127.0.0.1", "\"0.0.0.0\""), File.ReadAllText(ConfigPath));
        // The config file page asks for no restart over a value already in effect.
        var receipt = await configuration.SaveAppAsync(File.ReadAllText(ConfigPath));
        Assert.Empty(receipt["restartRequired"]!.AsArray());

        Assert.Null(await access.SetAsync(false));
        Assert.Equal((true, false), State(access));
        Assert.Equal("127.0.0.1", configuration.SavedListenAddress());
        Assert.True(endpoints.TryGet("Kestrel:Endpoints:Network http_//192.168.1.20_3001:Url", out _));
    }

    [Fact]
    public async Task An_address_that_cannot_be_used_changes_nothing()
    {
        var access = Access(Configuration(Local), addresses: ["192.168.1.20", "10.0.0.5"]);
        bound.Add("http://192.168.1.20:3001");
        Assert.Equal("10.0.0.5:3001", await access.SetAsync(true));
        Assert.Equal((false, false), State(access));
        Assert.Equal(Local, File.ReadAllText(ConfigPath));
    }

    [Fact]
    public async Task Without_a_network_the_choice_waits_for_a_restart()
    {
        var access = Access(Configuration(Local));
        Assert.Null(await access.SetAsync(true));
        Assert.Equal((false, true), State(access));
    }

    [Theory]
    [InlineData("0.0.0.0", "bot: {httpHost: 0.0.0.0}\n", true)]
    // An installation that never set the address, or chose one, isn't using the switch.
    [InlineData("0.0.0.0", "bot: {httpPort: 3001}\n", false)]
    [InlineData("192.168.1.20", "bot: {httpHost: 192.168.1.20}\n", false)]
    [InlineData("127.0.0.1", "url: https://fox.example.com\nbot: {httpHost: 127.0.0.1}\n", false)]
    [InlineData("127.0.0.1", "url: http://localhost:3001\nbot: {httpHost: 127.0.0.1}\n", true)]
    public void The_switch_is_for_installations_reached_directly(string bind, string yaml, bool offered) =>
        Assert.Equal(offered, Switch(Access(Configuration(yaml), bind, addresses: ["192.168.1.20"])) is not null);

    [Fact]
    public async Task Desktop_containers_and_public_computers_have_no_switch()
    {
        var configuration = Configuration(Local);
        Assert.Null(Switch(Access(configuration, desktop: true, addresses: ["192.168.1.20"])));
        Assert.Null(Switch(Access(configuration, container: true, addresses: ["192.168.1.20"])));
        var publicComputer = Access(configuration, addresses: ["10.0.0.5", "203.0.113.7"]);
        Assert.Null(Switch(publicComputer));
        Assert.True(publicComputer.ToJson()["publicNetwork"]!.GetValue<bool>());
        await Assert.ThrowsAsync<InvalidDataException>(() => publicComputer.SetAsync(true));
        Assert.Equal(Local, File.ReadAllText(ConfigPath));
    }

    [Theory]
    [InlineData("10.1.2.3", false)]
    [InlineData("172.16.0.1", false)]
    [InlineData("172.32.0.1", true)]
    [InlineData("192.168.1.20", false)]
    [InlineData("100.64.0.7", false)]
    [InlineData("100.128.0.7", true)]
    [InlineData("8.8.8.8", true)]
    public void Public_addresses_are_told_from_private_ones(string address, bool expected) =>
        Assert.Equal(
            expected,
            new NodeListener("127.0.0.1", Configurable: true).PublicNetwork(() =>
                [new("eth0", Up: true, Loopback: false, [IPAddress.Parse(address)])]
            )
        );

    [Fact]
    public void The_network_with_a_gateway_comes_first_and_every_address_opens()
    {
        NodeListener.Interface[] interfaces =
        [
            new("tun2", Up: true, Loopback: false, [IPAddress.Parse("172.20.0.1")]),
            new("tun0", Up: true, Loopback: false, [IPAddress.Parse("10.8.0.2")]),
            new("tun1", Up: true, Loopback: false, [IPAddress.Parse("10.9.0.2")]),
            new("Wi-Fi", Up: true, Loopback: false, [IPAddress.Parse("192.168.1.20")], Gateway: true),
        ];
        var listener = new NodeListener("127.0.0.1", Configurable: true);
        Assert.Equal(["192.168.1.20", "172.20.0.1", "10.8.0.2"], listener.NetworkAddresses(() => interfaces));
        Assert.Equal(4, listener.OpenableAddresses(() => interfaces).Count);
    }

    [Fact]
    public void The_launcher_decides_the_restart_command()
    {
        var root = Path.Combine(temp.Path, "my foxwarm");
        Directory.CreateDirectory(Path.Combine(root, "runtime", "current"));
        Assert.Equal(new InstallationRestart("unknown"), InstallationRestart.Launcher(root, windows: false));
        File.WriteAllText(Path.Combine(root, "runtime", "current", "release.json"), "{}");
        File.WriteAllText(Path.Combine(root, "foxwarmctl"), "");
        File.WriteAllText(Path.Combine(root, "foxwarmctl.cmd"), "");
        Assert.Equal(
            new InstallationRestart("terminal", $"'{Path.Combine(root, "foxwarmctl")}' restart"),
            InstallationRestart.Launcher(root, windows: false)
        );
        Assert.Equal(
            new InstallationRestart("powershell", $"& '{Path.Combine(root, "foxwarmctl.cmd")}' restart"),
            InstallationRestart.Launcher(root, windows: true)
        );
        var source = Path.Combine(temp.Path, "source");
        Directory.CreateDirectory(Path.Combine(source, ".git"));
        Directory.CreateDirectory(Path.Combine(source, "scripts"));
        File.WriteAllText(Path.Combine(source, "scripts", "restart.sh"), "");
        Assert.Equal(
            new InstallationRestart("terminal", $"cd {source} && npm run restart"),
            InstallationRestart.Launcher(source, windows: false)
        );
    }

    [Theory]
    [InlineData("0::/system.slice/foxwarm.service\n", "sudo systemctl restart foxwarm")]
    [InlineData("0::/user.slice/user-1000.slice/user@1000.service/app.slice/fox.service\n", "systemctl --user restart fox")]
    [InlineData("0::/user.slice/user-1000.slice/session-3.scope\n", null)]
    public void A_systemd_service_restarts_through_systemctl(string cgroup, string? command) =>
        Assert.Equal(command, InstallationRestart.Systemd(cgroup)?.Command);

    [Fact]
    public void A_container_restarts_by_its_documented_name_unless_orchestrated()
    {
        Assert.Equal("docker restart foxwarm", InstallationRestart.Container(podman: false, orchestrated: false).Command);
        Assert.Equal("podman restart foxwarm", InstallationRestart.Container(podman: true, orchestrated: false).Command);
        Assert.Equal(new InstallationRestart("unknown"), InstallationRestart.Container(podman: false, orchestrated: true));
    }
}
