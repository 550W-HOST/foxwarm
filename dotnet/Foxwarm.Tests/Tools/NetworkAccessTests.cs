using System.Net;
using System.Net.NetworkInformation;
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
    private readonly HashSet<string> busy = [];
    private NodeListener.Interface[]? interfaces = [];

    public void Dispose() => temp.Dispose();

    private string ConfigPath => Path.Combine(temp.Path, "state", "config.yaml");

    private ModelConfiguration Configuration(string yaml)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(ConfigPath)!);
        File.WriteAllText(ConfigPath, yaml);
        return new(HostPaths.ForDataRoot(temp.Path, temp.Path, environment: _ => null));
    }

    private static NodeListener.Interface Network(string name, params string[] addresses) =>
        new(name, Up: true, Loopback: false, addresses.Select(IPAddress.Parse).ToArray());

    // Serves the configured endpoints the way Kestrel does: all but the ones in use elsewhere.
    private bool Serves(string host) =>
        !busy.Contains(host) && endpoints.TryGet($"Kestrel:Endpoints:Network http_//{host}_3001:Url", out _);

    private NetworkAccess Access(
        ModelConfiguration configuration,
        string bind = "127.0.0.1",
        bool desktop = false,
        bool container = false,
        params string[] addresses
    )
    {
        interfaces = [Network("eth0", addresses)];
        return new(
            configuration,
            new(bind, Configurable: !desktop, Container: container),
            endpoints,
            3001,
            () =>
                new[] { "192.168.1.20", "10.0.0.5", "10.7.0.9" }
                    .Where(Serves)
                    .Select(host => $"http://{host}:3001")
                    .Prepend("http://127.0.0.1:3001"),
            () => interfaces ?? throw new NetworkInformationException()
        );
    }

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

        Assert.Null(await access.SetAsync(true));
        Assert.Equal((true, true), State(access));
        Assert.False(access.ToJson()["localOnly"]!.GetValue<bool>());
        Assert.True(Serves("192.168.1.20") && Serves("10.0.0.5"));
        Assert.Equal("http://192.168.1.20:3001", access.ReachableAddress("http://localhost:3001"));
        Assert.Equal("https://fox.example.com", access.ReachableAddress("https://fox.example.com"));
        Assert.Equal(Local.Replace("127.0.0.1", "\"0.0.0.0\""), File.ReadAllText(ConfigPath));
        // The config file page asks for no restart over a value already in effect.
        var receipt = await configuration.SaveAppAsync(File.ReadAllText(ConfigPath));
        Assert.Empty(receipt["restartRequired"]!.AsArray());

        Assert.Null(await access.SetAsync(false));
        Assert.Equal((true, false), State(access));
        Assert.Equal("127.0.0.1", configuration.SavedListenAddress());
        Assert.True(Serves("192.168.1.20"));
    }

    [Fact]
    public async Task An_address_that_cannot_be_used_changes_nothing()
    {
        var access = Access(Configuration(Local), addresses: ["192.168.1.20", "10.0.0.5"]);
        busy.Add("10.0.0.5");
        Assert.Equal(new NetworkAccess.Failure("address", "10.0.0.5:3001"), await access.SetAsync(true));
        Assert.False(Serves("192.168.1.20"));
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

    [Fact]
    public async Task A_public_address_on_a_bridge_counts_although_it_is_not_suggested()
    {
        var access = Access(Configuration(Local));
        interfaces = [Network("br-wan", "203.0.113.9")];
        Assert.Null(Switch(access));
        Assert.True(access.ToJson()["publicNetwork"]!.GetValue<bool>());
        Assert.Empty(access.ToJson()["networkAddresses"]!.AsArray());
        await Assert.ThrowsAsync<InvalidDataException>(() => access.SetAsync(true));
        Assert.Equal(Local, File.ReadAllText(ConfigPath));
    }

    [Theory]
    // Opened with the switch before the computer got a public address.
    [InlineData(Local, true)]
    // Written into the config file and already listened on.
    [InlineData("bot:\n  httpHost: 0.0.0.0\n", false)]
    // Never set, which listens on every address too.
    [InlineData("bot:\n  httpPort: 3001\n", false)]
    [InlineData("vector: false\n", false)]
    public async Task On_the_internet_an_open_Main_can_only_be_closed(string yaml, bool opened)
    {
        var configuration = Configuration(yaml);
        var access = Access(configuration, bind: opened ? "127.0.0.1" : "0.0.0.0", addresses: ["192.168.1.20"]);
        if (opened)
            Assert.Null(await access.SetAsync(true));
        interfaces = [Network("wwan0", "203.0.113.9")];
        var before = File.ReadAllText(ConfigPath);

        Assert.Equal((true, true), State(access));
        Assert.Equal("203.0.113.9", Assert.Single(access.ToJson()["publicAddresses"]!.AsArray())!.GetValue<string>());
        Assert.True(Switch(access)!["offOnly"]!.GetValue<bool>());
        Assert.False(Switch(access)!["changed"]!.GetValue<bool>());
        // The public address is neither suggested nor used for a new Node.
        Assert.Empty(access.ToJson()["networkAddresses"]!.AsArray());
        Assert.Equal("http://127.0.0.1:3001", access.ReachableAddress("http://127.0.0.1:3001"));
        await Assert.ThrowsAsync<InvalidDataException>(() => access.SetAsync(true));
        Assert.Equal(before, File.ReadAllText(ConfigPath));

        Assert.Null(await access.SetAsync(false));
        Assert.Equal((true, false), State(access));
        Assert.Equal("127.0.0.1", configuration.SavedListenAddress());
        await Assert.ThrowsAsync<InvalidDataException>(() => access.SetAsync(true));
        // After the restart only the advice is left.
        var restarted = Access(configuration);
        interfaces = [Network("wwan0", "203.0.113.9")];
        Assert.Null(Switch(restarted));
        Assert.True(restarted.ToJson()["publicNetwork"]!.GetValue<bool>());
        // The endpoint no code may carry is still named, without the switch.
        Assert.Equal("203.0.113.9", Assert.Single(restarted.ToJson()["publicAddresses"]!.AsArray())!.GetValue<string>());
        Assert.Equal(3001, restarted.ToJson()["port"]!.GetValue<int>());
    }

    [Fact]
    public async Task Without_a_set_address_the_switch_is_only_there_to_close_on_the_internet()
    {
        const string yaml = "bot:\n  httpPort: 3001\n";
        var configuration = Configuration(yaml);
        var access = Access(configuration, bind: "0.0.0.0", addresses: ["192.168.1.20"]);
        Assert.Null(Switch(access));
        Assert.Equal(["192.168.1.20"], access.ToJson()["networkAddresses"]!.AsArray().Select(item => item!.GetValue<string>()));
        await Assert.ThrowsAsync<InvalidDataException>(() => access.SetAsync(true));
        Assert.Equal(yaml, File.ReadAllText(ConfigPath));
        // Shown a moment ago; closing works even when the interfaces can't be read now, and the
        // wait for the restart shows whatever the network is.
        foreach (var now in new[] { null, new[] { Network("eth0", "192.168.1.20") }, [Network("wwan0", "203.0.113.9")] })
        {
            interfaces = now;
            Assert.Null(await access.SetAsync(false));
            Assert.Equal("127.0.0.1", configuration.SavedListenAddress());
            Assert.Equal((true, false), State(access));
            Assert.True(Switch(access)!["offOnly"]!.GetValue<bool>());
        }
        // Until the restart.
        interfaces = [Network("eth0", "192.168.1.20")];
        var restarted = new NetworkAccess(configuration, new("127.0.0.1", Configurable: true), new(), 3001, () => [], () => interfaces);
        Assert.Equal((false, false), State(restarted));
    }

    [Theory]
    // A floating address routed to this computer.
    [InlineData("lo", true, true)]
    // A tunnel whose state the system doesn't know.
    [InlineData("tun0", false, false)]
    public async Task A_public_address_counts_on_any_kind_of_interface(string name, bool up, bool loopback)
    {
        var access = Access(Configuration(Local));
        interfaces =
        [
            Network("eth0", "192.168.1.20"),
            new(name, up, loopback, [IPAddress.Loopback, IPAddress.Parse("169.254.3.4"), IPAddress.Parse("203.0.113.9")]),
        ];
        Assert.Null(Switch(access));
        Assert.True(access.ToJson()["publicNetwork"]!.GetValue<bool>());
        Assert.Equal(["203.0.113.9"], access.ToJson()["publicAddresses"]!.AsArray().Select(item => item!.GetValue<string>()));
        Assert.Equal(["192.168.1.20"], access.ToJson()["networkAddresses"]!.AsArray().Select(item => item!.GetValue<string>()));
        await Assert.ThrowsAsync<InvalidDataException>(() => access.SetAsync(true));
        Assert.Equal(Local, File.ReadAllText(ConfigPath));
    }

    [Fact]
    public async Task Only_active_interfaces_are_listened_on_at_once()
    {
        var access = Access(Configuration(Local));
        interfaces =
        [
            Network("eth0", "192.168.1.20"),
            new("lo", Up: true, Loopback: true, [IPAddress.Loopback, IPAddress.Parse("10.0.0.5")]),
            new("wlan0", Up: false, Loopback: false, [IPAddress.Parse("10.7.0.9")]),
        ];
        Assert.Null(await access.SetAsync(true));
        Assert.True(Serves("192.168.1.20"));
        Assert.False(Serves("10.0.0.5") || Serves("10.7.0.9"));
        Assert.False(Switch(access)!["changed"]!.GetValue<bool>());
    }

    [Fact]
    public async Task A_loopback_url_gives_way_to_an_address_another_computer_can_use()
    {
        const string local = "http://127.0.0.1:3001", lan = "http://192.168.1.20:3001";
        var access = Access(Configuration("url: http://127.0.0.1:3001\n" + Local), addresses: ["192.168.1.20"]);
        Assert.Equal(local, access.ConfiguredAddress(local, local));
        Assert.Null(await access.SetAsync(true));
        Assert.Equal(lan, access.ConfiguredAddress(local, local));
        Assert.Equal(lan, access.ConfiguredAddress("http://localhost:3001", null));
        Assert.Equal("https://fox.example.com", access.ConfiguredAddress("https://fox.example.com", local));
        Assert.Null(access.ConfiguredAddress(null, local));
        // Nothing served on this network: the browser's address from another device, else loopback.
        interfaces = [];
        Assert.Null(access.ConfiguredAddress(local, "http://192.168.1.30:3001"));
        Assert.Equal(local, access.ConfiguredAddress(local, local));
    }

    [Fact]
    public async Task On_the_internet_a_saved_choice_that_waits_for_a_restart_can_be_taken_back()
    {
        var configuration = Configuration(Local.Replace("127.0.0.1", "0.0.0.0"));
        var access = Access(configuration, addresses: ["203.0.113.9"]);
        Assert.Equal((false, true), State(access));
        Assert.Null(await access.SetAsync(false));
        Assert.Null(Switch(access));
    }

    [Fact]
    public async Task Unreadable_interfaces_refuse_to_open_and_allow_closing()
    {
        var configuration = Configuration(Local);
        var access = Access(configuration, addresses: ["192.168.1.20"]);
        interfaces = null;
        Assert.Equal((false, false), State(access));
        Assert.Equal(new NetworkAccess.Failure("interfaces"), await access.SetAsync(true));
        Assert.Equal(Local, File.ReadAllText(ConfigPath));
        // The next try works.
        interfaces = [Network("eth0", "192.168.1.20")];
        Assert.Null(await access.SetAsync(true));
        interfaces = null;
        Assert.Null(await access.SetAsync(false));
        Assert.Equal("127.0.0.1", configuration.SavedListenAddress());
    }

    [Fact]
    public async Task On_another_network_only_served_addresses_are_suggested_until_it_is_turned_on_again()
    {
        var access = Access(Configuration(Local), addresses: ["192.168.1.20"]);
        Assert.Null(await access.SetAsync(true));
        Assert.False(Switch(access)!["changed"]!.GetValue<bool>());

        interfaces = [Network("eth0", "10.7.0.9")];
        Assert.True(Switch(access)!["changed"]!.GetValue<bool>());
        Assert.Empty(access.ToJson()["networkAddresses"]!.AsArray());
        Assert.Equal("http://127.0.0.1:3001", access.ReachableAddress("http://127.0.0.1:3001"));

        // A failed attempt keeps what was already served.
        busy.Add("10.7.0.9");
        Assert.Null(await access.SetAsync(false));
        Assert.Equal(new NetworkAccess.Failure("address", "10.7.0.9:3001"), await access.SetAsync(true));
        Assert.True(Serves("192.168.1.20"));
        Assert.Equal((true, false), State(access));

        busy.Clear();
        Assert.Null(await access.SetAsync(true));
        Assert.True(Serves("192.168.1.20") && Serves("10.7.0.9"));
        Assert.False(Switch(access)!["changed"]!.GetValue<bool>());
        Assert.Equal("http://10.7.0.9:3001", access.ReachableAddress("http://127.0.0.1:3001"));
    }

    [Theory]
    // Not writable: nothing changes.
    [InlineData(UnixFileMode.UserRead | UnixFileMode.UserExecute, false)]
    // Writable but not readable: the file is replaced, then its directory can't be synced.
    [InlineData(UnixFileMode.UserWrite | UnixFileMode.UserExecute, true)]
    public async Task A_failed_save_is_named_and_leaves_the_real_state_to_read(UnixFileMode mode, bool replaced)
    {
        if (OperatingSystem.IsWindows() || Environment.UserName == "root")
            return;
        var access = Access(Configuration(Local), addresses: ["192.168.1.20"]);
        var state = Path.GetDirectoryName(ConfigPath)!;
        var original = File.GetUnixFileMode(state);
        File.SetUnixFileMode(state, mode);
        try
        {
            Assert.Equal(new NetworkAccess.Failure("save"), await access.SetAsync(true));
        }
        finally
        {
            File.SetUnixFileMode(state, original);
        }
        Assert.False(Serves("192.168.1.20"));
        Assert.Equal((false, replaced), State(access));
        Assert.Null(await access.SetAsync(true));
        Assert.Equal((true, true), State(access));
    }

    [Theory]
    [InlineData("10.1.2.3", false)]
    [InlineData("172.16.0.1", false)]
    [InlineData("172.32.0.1", true)]
    [InlineData("192.168.1.20", false)]
    [InlineData("100.64.0.7", false)]
    [InlineData("100.128.0.7", true)]
    // A proxy tool's tunnel.
    [InlineData("198.18.0.1", false)]
    // IPv4 on an IPv6-only network.
    [InlineData("192.0.0.2", false)]
    [InlineData("8.8.8.8", true)]
    public void Public_addresses_are_told_from_private_ones(string address, bool expected) =>
        Assert.Equal(
            expected,
            Assert.Single(NodeListener.HostAddresses(() => [Network("eth0", address)])!).Public
        );

    [Fact]
    public void The_network_with_a_gateway_comes_first_and_virtual_ones_are_not_suggested()
    {
        NodeListener.Interface[] interfaces =
        [
            Network("vEthernet (WSL)", "172.20.0.1"),
            Network("Meta", "198.18.0.1"),
            Network("tun0", "10.8.0.2"),
            Network("Wi-Fi", "192.168.1.20") with { Gateway = true },
        ];
        var listener = new NodeListener("127.0.0.1", Configurable: true);
        Assert.Equal(["192.168.1.20", "10.8.0.2"], listener.NetworkAddresses(() => interfaces));
        Assert.Equal(4, NodeListener.HostAddresses(() => interfaces)!.Count);
    }

    [Fact]
    public void The_launcher_decides_the_restart_command()
    {
        static InstallationRestart Launcher(string root, bool windows, bool controlled = true, bool terminal = false) =>
            InstallationRestart.Launcher(root, windows, controlled, terminal);

        var root = Path.Combine(temp.Path, "my foxwarm");
        Directory.CreateDirectory(Path.Combine(root, "runtime", "current"));
        Assert.Equal(new InstallationRestart("unknown"), Launcher(root, windows: false));
        File.WriteAllText(Path.Combine(root, "runtime", "current", "release.json"), "{}");
        File.WriteAllText(Path.Combine(root, "foxwarmctl"), "");
        File.WriteAllText(Path.Combine(root, "foxwarmctl.cmd"), "");
        var script = $"'{Path.Combine(root, "foxwarmctl")}'";
        var windowsScript = $"& '{Path.Combine(root, "foxwarmctl.cmd")}'";
        Assert.Equal(new InstallationRestart("terminal", script + " restart"), Launcher(root, windows: false));
        Assert.Equal(new InstallationRestart("powershell", windowsScript + " restart"), Launcher(root, windows: true));
        // `foxwarmctl run` in a terminal: the control script can't stop it.
        Assert.Equal(
            new InstallationRestart("foreground", script + " run"),
            Launcher(root, windows: false, controlled: false, terminal: true)
        );
        Assert.Equal(
            new InstallationRestart("foreground", windowsScript + " run"),
            Launcher(root, windows: true, controlled: false, terminal: true)
        );
        Assert.Equal(new InstallationRestart("unknown"), Launcher(root, windows: false, controlled: false));

        var source = Path.Combine(temp.Path, "source [1]");
        Directory.CreateDirectory(Path.Combine(source, ".git"));
        Directory.CreateDirectory(Path.Combine(source, "scripts"));
        File.WriteAllText(Path.Combine(source, "scripts", "restart.sh"), "");
        Assert.Equal(
            new InstallationRestart("terminal", $"cd '{source}' && npm run restart"),
            Launcher(source, windows: false)
        );
        Assert.Equal(
            new InstallationRestart(
                "powershell",
                $"Set-Location -LiteralPath '{source}' -ErrorAction Stop; npm run restart:windows"
            ),
            Launcher(source, windows: true)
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
