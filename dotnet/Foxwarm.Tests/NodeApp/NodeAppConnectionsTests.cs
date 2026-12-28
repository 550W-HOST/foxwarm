using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.CliNode;
using Foxwarm.DesktopControl;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

public sealed partial class NodeAppConnectionsTests
{
    private static readonly NodeAppStrings English = NodeAppStrings.English;
    private static readonly DateTimeOffset Now = DateTimeOffset.FromUnixTimeSeconds(1_800_000_000);

    private static NodeAppState State(NodeAppStatus status, string url = "https://lab.example", string node = "one") =>
        NodeAppState.For(status, url, node);

    private static NodeAppMenuConnection Menu(string id, NodeAppState state, params NodeExecActivity[] execs) =>
        new(id, state, execs.Length == 0 ? null : new NodeActivity(execs, [], 0, 0));

    private static NodeExecActivity Exec(string id, string command) =>
        new(id, "main", "main/s", null, command, Now - TimeSpan.FromMinutes(4), true, 42, false);

    // Text and command of each item, "-" for a separator, children indented by ">".
    private static string[] Shape(IEnumerable<NodeAppMenuItem> items, string prefix = "") =>
        items
            .SelectMany(item =>
                new[]
                {
                    prefix
                        + (item.Kind == NodeAppMenuItemKind.Separator ? "-" : item.Text)
                        + (item.Command == NodeAppCommand.None ? "" : " [" + item.Command + (item.Connection is { } id ? "@" + id : "") + "]"),
                }.Concat(Shape(item.Children, prefix + ">"))
            )
            .ToArray();

    [Fact]
    public void Settings_read_the_one_connection_file_and_write_connections()
    {
        using var root = new TempDirectory();
        var path = Path.Combine(root.Path, "settings.json");
        File.WriteAllText(
            path,
            """{"connection":{"baseUrl":"https://lab.example","nodeId":"one","paused":true},"loginStartDefaulted":true,"updateCheckedAt":7,"desktopControl":false}"""
        );
        var settings = NodeAppSettings.Load(path);
        var connection = Assert.Single(settings.Connections);
        Assert.Equal(
            ("https://lab.example", "one", true, true, (string?)null, DesktopMode.Off),
            (connection.BaseUrl, connection.NodeId, connection.Paused, connection.Root, connection.Folder, connection.Access.Mode)
        );
        Assert.Empty(connection.Access.Apps);
        Assert.Empty(connection.Access.Windows);
        Assert.True(settings.LoginStartDefaulted);
        Assert.Equal(7, settings.UpdateCheckedAt);
        Assert.False(settings.DesktopControl);

        settings
            .With(new NodeAppConnectionSettings("http://127.0.0.1:3002", "two") { Id = "k3x9qa", Folder = "127.0.0.1-3002" })
            .Save(path);
        var written = JsonNode.Parse(File.ReadAllText(path))!.AsObject();
        Assert.Null(written["connection"]);
        Assert.Equal(
            """[{"id":"c0","baseUrl":"https://lab.example","nodeId":"one","paused":true,"desktopAccess":{"mode":"off","apps":[]}},{"id":"k3x9qa","baseUrl":"http://127.0.0.1:3002","nodeId":"two","paused":false,"desktopAccess":{"mode":"all","apps":[]},"folder":"127.0.0.1-3002"}]""",
            written["connections"]!.ToJsonString()
        );
        Assert.False(written["desktopControl"]!.GetValue<bool>());
        var reread = NodeAppSettings.Load(path);
        Assert.Equal(["c0", "k3x9qa"], reread.Connections.Select(entry => entry.Id));
        Assert.Equal("127.0.0.1-3002", reread.Connection("k3x9qa")!.Folder);
        Assert.Equal(DesktopMode.Off, reread.Connection("c0")!.Access.Mode);
        Assert.Equal(DesktopMode.All, reread.Connection("k3x9qa")!.Access.Mode);
        Assert.False(reread.DesktopControl);
        Assert.Equal(["c0"], reread.Without("k3x9qa").Connections.Select(entry => entry.Id));
    }

    [Fact]
    public void Settings_read_and_write_desktop_access_and_choose_the_new_connection_default()
    {
        using var root = new TempDirectory();
        var path = Path.Combine(root.Path, "settings.json");
        // New-format entries keep their access even under the old global switch; an old entry follows it.
        File.WriteAllText(
            path,
            """{"desktopControl":true,"connections":[{"id":"c0","baseUrl":"https://lab.example","nodeId":"one"},{"id":"abcdef","baseUrl":"https://other.example","nodeId":"two","folder":"other.example","desktopAccess":{"mode":"selected","apps":[{"id":"app.editor","name":"Editor"}]}}]}"""
        );
        var settings = NodeAppSettings.Load(path);
        Assert.Equal(DesktopMode.All, settings.Connection("c0")!.Access.Mode);
        var restricted = settings.Connection("abcdef")!;
        Assert.Equal(DesktopMode.Selected, restricted.Access.Mode);
        Assert.Equal(new DesktopApp("app.editor", "Editor"), Assert.Single(restricted.Access.Apps));
        Assert.Empty(restricted.Access.Windows);
        Assert.False(settings.DesktopControl);
        var fresh = settings.NewAccess;
        Assert.Equal(DesktopMode.Selected, fresh.Mode);
        Assert.Empty(fresh.Apps);
        Assert.Empty(fresh.Windows);

        Assert.Equal(DesktopMode.All, settings.Without("abcdef").NewAccess.Mode);
        Assert.Equal(DesktopMode.Selected, settings.Without("c0").Without("abcdef").NewAccess.Mode);
        File.WriteAllText(path, """{"desktopControl":false}""");
        Assert.Equal(DesktopMode.Selected, NodeAppSettings.Load(path).NewAccess.Mode);
        Assert.Equal(DesktopMode.Off, DesktopAccess.Read(JsonNode.Parse("""{"desktopAccess":{"mode":"unknown"}}""")!.AsObject(), true).Mode);
    }

    [Theory]
    // IDs and folders become path segments: only the forms the app writes are read.
    [InlineData("""{"id":"../x","baseUrl":"https://a.example","nodeId":"n","folder":"a.example"}""")]
    [InlineData("""{"id":"abcdef","baseUrl":"https://a.example","nodeId":"n","folder":"../a"}""")]
    [InlineData("""{"id":"abcdef","baseUrl":"https://a.example","nodeId":"n","folder":"A.example"}""")]
    [InlineData("""{"id":"abcdef","baseUrl":"https://a.example","nodeId":"n"}""")]
    [InlineData("""{"id":"abcdef","nodeId":"n","folder":"a.example"}""")]
    [InlineData("""{"id":"c0","nodeId":"n"}""")]
    public void Settings_skip_entries_the_app_did_not_write(string entry)
    {
        using var root = new TempDirectory();
        var path = Path.Combine(root.Path, "settings.json");
        File.WriteAllText(path, """{"connections":[""" + entry + """,{"id":"c0","baseUrl":"https://b.example","nodeId":"m"}]}""");
        var connection = Assert.Single(NodeAppSettings.Load(path).Connections);
        Assert.Equal("https://b.example", connection.BaseUrl);
    }

    [Theory]
    [InlineData("lab.example.com", "lab.example.com")]
    [InlineData("127.0.0.1:3002", "127.0.0.1-3002")]
    [InlineData("[::1]:8080", "1--8080")]
    [InlineData("xn--fiqs8s.example", "xn--fiqs8s.example")]
    [InlineData("..", "server")]
    public void Folder_names_are_safe_path_segments(string host, string expected)
    {
        Assert.Equal(expected, NodeAppConnections.FolderName(host));
        Assert.Equal(expected, NodeAppConnections.FolderName(expected));
    }

    [Fact]
    public void New_folders_avoid_other_connections_and_reserved_names()
    {
        Assert.Equal("lab.example", NodeAppConnections.NewFolder("lab.example", [null]));
        Assert.Equal("lab.example-2", NodeAppConnections.NewFolder("lab.example", [null, "lab.example"]));
        Assert.Equal("lab.example-3", NodeAppConnections.NewFolder("LAB.example", ["lab.example", "lab.example-2"]));
        Assert.Equal("agents-2", NodeAppConnections.NewFolder("agents", []));
        Assert.Equal("state-2", NodeAppConnections.NewFolder("state", []));
        // A folder left by a forgotten connection isn't reused.
        Assert.Equal("lab.example-2", NodeAppConnections.NewFolder("lab.example", [null], folder => folder == "lab.example"));
        Assert.Matches("^[a-z0-9]{6}$", NodeAppConnections.NewId(["c0"]));
    }

    [Theory]
    [InlineData("https://lab.example", "https://LAB.example/", true)]
    [InlineData("https://lab.example", "https://lab.example:443", true)]
    [InlineData("https://lab.example", "http://lab.example", false)]
    [InlineData("http://127.0.0.1:3002", "http://127.0.0.1:3003", false)]
    [InlineData("https://lab.example/foxwarm", "https://lab.example", false)]
    [InlineData("https://lab.example/foxwarm/", "https://lab.example/foxwarm", true)]
    // A path's letter case can route to another server; a host's can't.
    [InlineData("https://lab.example/Alpha", "https://lab.example/alpha", false)]
    [InlineData("https://bücher.example", "https://xn--bcher-kva.example", true)]
    public void One_connection_per_server_address(string first, string second, bool same)
    {
        Assert.Equal(same, NodeAppConnections.SameServer(first, second));
        // The pairing link and the settings use the same rule.
        var pairing = NodePairingLink.Parse(NodePairingLinkTests.PairingLink(second, "one", "synthetic")).Pairing!;
        Assert.Equal(same, pairing.SameNode(first, "one"));
        Assert.Equal(same, new NodeAppConnectionSettings(first, "one").Matches(second, "one"));
    }

    [Fact]
    public void Servers_are_named_by_host_and_by_path_or_scheme_only_where_hosts_repeat()
    {
        Assert.Equal(["lab.example:3002"], NodeAppConnections.Labels(["http://lab.example:3002"]));
        Assert.Equal(
            ["lab.example/one", "lab.example/two", "other.example", "lab.example"],
            NodeAppConnections.Labels(["https://lab.example/one", "https://lab.example/two/", "https://other.example", "https://lab.example"])
        );
        Assert.Equal(["http://lab.example", "https://lab.example"], NodeAppConnections.Labels(["http://lab.example", "https://lab.example"]));
    }

    [Theory]
    // Pause all reaches connections that need attention; an unreadable one is paused through
    // its entry alone.
    [InlineData("Paused Elsewhere", "PauseAll")]
    [InlineData("Paused Removed", "PauseAll")]
    [InlineData("Paused Unreadable", "ResumeAll")]
    [InlineData("Paused Paused", "ResumeAll")]
    public void Pause_all_is_offered_while_any_connection_could_reconnect(string statuses, string expected)
    {
        var connections = statuses
            .Split(' ')
            .Select((status, index) => new NodeAppMenuConnection("c" + index, State(Enum.Parse<NodeAppStatus>(status)), null))
            .ToArray();
        var menu = NodeAppMenu.Build(connections, new NodeAppMenuOptions("1.0"), NodeAppStrings.English, DateTimeOffset.UtcNow);
        var commands = menu.Select(item => item.Command).ToArray();
        Assert.Contains(Enum.Parse<NodeAppCommand>(expected), commands);
        Assert.False(commands.Contains(NodeAppCommand.PauseAll) && commands.Contains(NodeAppCommand.ResumeAll));
    }

    [Theory]
    [InlineData("", "Dimmed")]
    [InlineData("Connected Connecting", "Normal")]
    [InlineData("Connected Paused", "Normal")]
    [InlineData("Paused Paused", "Paused")]
    [InlineData("Paused Connecting", "Dimmed")]
    [InlineData("Connected Removed", "Attention")]
    [InlineData("Paused Elsewhere", "Attention")]
    [InlineData("Incompatible", "Attention")]
    [InlineData("Paused Unreadable", "Attention")]
    [InlineData("Paused", "Paused")]
    [InlineData("Connecting", "Dimmed")]
    public void The_icon_shows_attention_then_all_paused_then_any_connected(string statuses, string expected)
    {
        var states = statuses
            .Split(' ', StringSplitOptions.RemoveEmptyEntries)
            .Select(status => State(Enum.Parse<NodeAppStatus>(status)))
            .ToArray();
        Assert.Equal(Enum.Parse<NodeAppIcon>(expected), NodeAppController.IconOf(states));
        // One connection: its own icon, as before there were several.
        if (states.Length == 1)
            Assert.Equal(states[0].Icon, NodeAppController.IconOf(states));
    }

    [Fact]
    public void One_connection_keeps_the_one_connection_menu()
    {
        var options = new NodeAppMenuOptions("1.4");
        Assert.Equal(
            [
                "Connected to lab.example as one",
                "Running (1)",
                "npm run build — main · 4 min",
                ">Stop [StopCommand@c0]",
                "Stop all commands… [StopAll@c0]",
                "-",
                "Pause [Pause@c0]",
                "Open Agent folder [OpenFiles@c0]",
                "Paste pairing code [PastePairingCode]",
                "-",
                "Start at login [StartAtLogin]",
                "Open logs folder [OpenLogs]",
                "Check for updates (current: 1.4) [CheckUpdates]",
                "Forget this connection… [Forget@c0]",
                "Quit Foxwarm Node [Quit]",
            ],
            Shape(NodeAppMenu.Build([Menu("c0", State(NodeAppStatus.Connected), Exec("e1", "npm run build"))], options, English, Now))
        );
        Assert.Equal(
            [
                "Removed from Foxwarm, or its connection was replaced",
                "Paste pairing code [PastePairingCode]",
                "Open Foxwarm [OpenFoxwarm@c0]",
                "No commands running",
                "-",
                "Open Agent folder [OpenFiles@c0]",
                "-",
                "Start at login [StartAtLogin]",
                "Check for updates (current: 1.4) [CheckUpdates]",
                "Forget this connection… [Forget@c0]",
                ">About Foxwarm Node [About]",
                ">Open logs folder [OpenLogs]",
                ">-",
                ">Uninstall Foxwarm Node… [Uninstall]",
                "Quit Foxwarm Node [Quit]",
            ],
            Shape(NodeAppMenu.Build([Menu("c0", State(NodeAppStatus.Removed))], new NodeAppMenuOptions("1.4") { MoreSubmenu = true }, English, Now))
                .Where(text => text != "More")
                .ToArray()
        );
        Assert.Equal(
            [
                "Not connected",
                "Paste pairing code [PastePairingCode]",
                "How to connect… [HowToConnect]",
                "-",
                "Start at login [StartAtLogin]",
                "Open logs folder [OpenLogs]",
                "Check for updates (current: 1.4) [CheckUpdates]",
                "Quit Foxwarm Node [Quit]",
            ],
            Shape(NodeAppMenu.Build([], new NodeAppMenuOptions("1.4"), English, Now))
        );
    }

    [Fact]
    public void Several_connections_get_a_submenu_each_and_the_app_items_stay_on_top()
    {
        var menu = NodeAppMenu.Build(
            [
                Menu("c0", State(NodeAppStatus.Connected), Exec("e1", "npm test")),
                Menu("k3x9qa", State(NodeAppStatus.Paused, "http://127.0.0.1:3002", "two")),
            ],
            new NodeAppMenuOptions("1.4"),
            English,
            Now
        );
        Assert.Equal(
            [
                "1 of 2 servers connected",
                "lab.example — Connected · 1 running",
                ">Connected to lab.example as one",
                ">Running (1)",
                ">npm test — main · 4 min",
                ">>Stop [StopCommand@c0]",
                ">Stop all commands… [StopAll@c0]",
                ">-",
                ">Pause [Pause@c0]",
                ">Open Agent folder [OpenFiles@c0]",
                ">-",
                ">Forget this connection… [Forget@c0]",
                "127.0.0.1:3002 — Paused",
                ">Paused — Agents can't use this computer",
                ">No commands running",
                ">-",
                ">Resume [Resume@k3x9qa]",
                ">Open Agent folder [OpenFiles@k3x9qa]",
                ">-",
                ">Forget this connection… [Forget@k3x9qa]",
                "-",
                "Pause all [PauseAll]",
                "Paste pairing code [PastePairingCode]",
                "-",
                "Start at login [StartAtLogin]",
                "Open logs folder [OpenLogs]",
                "Check for updates (current: 1.4) [CheckUpdates]",
                "Quit Foxwarm Node [Quit]",
            ],
            Shape(menu)
        );
        Assert.Equal(["c0", "k3x9qa"], menu.Where(item => item.Kind == NodeAppMenuItemKind.Submenu).Select(item => item.Connection));

        // A removed connection's submenu opens Foxwarm; pasting a new code is the app's item.
        var removed = NodeAppMenu.Build(
            [Menu("c0", State(NodeAppStatus.Removed)), Menu("k3x9qa", State(NodeAppStatus.Paused, "http://127.0.0.1:3002", "two"))],
            new NodeAppMenuOptions("1.4"),
            English,
            Now
        );
        Assert.Equal(
            ["Removed from Foxwarm, or its connection was replaced", "Open Foxwarm [OpenFoxwarm@c0]", "No commands running"],
            Shape(removed[1].Children).Take(3)
        );
        Assert.Single(Shape(removed), text => text.Contains("[PastePairingCode]"));
        // Pause all also pauses the removed connection, which still retries now and then.
        Assert.Contains("Pause all [PauseAll]", Shape(removed));
    }

    [Fact]
    public void Each_connection_has_its_own_desktop_control_submenu()
    {
        var tools = new DesktopTools(new DesktopToolsTests.FakeDriver());
        var first = Menu("c0", State(NodeAppStatus.Connected)) with { Desktop = tools };
        var second = Menu("abcdef", State(NodeAppStatus.Paused, "https://other.example", "two")) with
        {
            Desktop = tools.Scope(new(DesktopMode.Selected)),
        };
        static NodeAppMenuItem CheckedMode(IReadOnlyList<NodeAppMenuItem> items)
        {
            var control = Assert.Single(items, item => item.Children.Any(child => child.Command == NodeAppCommand.DesktopControl));
            return Assert.Single(control.Children, item => item.Checked);
        }
        var options = new NodeAppMenuOptions("1.4");
        var single = CheckedMode(NodeAppMenu.Build([second], options, English, Now));
        var menu = NodeAppMenu.Build([first, second], options, English, Now);
        var rows = menu.Where(item => item.Kind == NodeAppMenuItemKind.Submenu).ToArray();
        Assert.Equal(first.Id, CheckedMode(rows[0].Children).Connection);
        Assert.Equal(second.Id, CheckedMode(rows[1].Children).Connection);
        Assert.Equal(single.Text, CheckedMode(rows[1].Children).Text);
        Assert.NotEqual(single.Text, CheckedMode(rows[0].Children).Text);
    }

    [Fact]
    public void The_status_line_summarizes_several_connections()
    {
        var a = State(NodeAppStatus.Connected);
        var b = State(NodeAppStatus.Connected, "http://127.0.0.1:3002", "two");
        Assert.Equal("Connected to 2 servers", NodeAppMenu.StatusLine([a, b], English));
        Assert.Equal("Paused — Agents can't use this computer", NodeAppMenu.StatusLine([a with { Status = NodeAppStatus.Paused }, b with { Status = NodeAppStatus.Paused }], English));
        Assert.Equal("127.0.0.1:3002 needs attention", NodeAppMenu.StatusLine([a, b with { Status = NodeAppStatus.Elsewhere }], English));
        Assert.Equal(
            "2 servers need attention",
            NodeAppMenu.StatusLine([a with { Status = NodeAppStatus.Removed }, b with { Status = NodeAppStatus.Incompatible }], English)
        );
        Assert.Equal("已连接到 2 个服务器", NodeAppMenu.StatusLine([a, b], NodeAppStrings.SimplifiedChinese));
        Assert.Equal("Connected to lab.example as one", NodeAppMenu.StatusLine([a], English));
    }

    [Fact]
    public void Every_string_has_both_languages_with_the_same_placeholders()
    {
        Assert.Equal(NodeAppText.English.Keys.Order(), NodeAppText.SimplifiedChinese.Keys.Order());
        foreach (var (key, english) in NodeAppText.English)
        {
            var chinese = NodeAppText.SimplifiedChinese[key];
            Assert.False(string.IsNullOrWhiteSpace(chinese), key);
            Assert.Equal(Placeholders(english), Placeholders(chinese));
        }
    }

    private static string[] Placeholders(string text) =>
        Placeholder().Matches(text).Select(match => match.Value).Order().ToArray();

    [GeneratedRegex(@"\{[a-z]+\}", RegexOptions.IgnoreCase)]
    private static partial Regex Placeholder();
}
