using Foxwarm.DesktopControl;

namespace Foxwarm.Tests;

public sealed class DesktopInstancesTests
{
    private static readonly Uri Lab = new("https://lab.example/foxwarm/");

    [Fact]
    public void A_permission_origin_does_not_need_the_instance_path_but_the_page_does()
    {
        Assert.True(DesktopNavigation.SameOrigin(Lab, "https://LAB.example:443"));
        Assert.False(DesktopNavigation.SameOrigin(Lab, "http://lab.example"));
        Assert.False(DesktopNavigation.SameOrigin(Lab, "https://lab.example:444"));
        Assert.False(DesktopNavigation.SameOrigin(Lab, "https://other.example"));
        Assert.False(DesktopNavigation.SameOrigin(Lab, "null"));
        Assert.False(DesktopNavigation.IsApp(Lab, "https://lab.example/"));
        Assert.False(DesktopNavigation.IsApp(Lab, "https://lab.example/foxwarm-other/"));
        Assert.True(DesktopNavigation.IsApp(Lab, "https://lab.example/foxwarm"));
        Assert.True(DesktopNavigation.IsApp(Lab, "https://lab.example/foxwarm/chat"));
    }

    [Fact]
    public void A_settings_file_without_windows_opens_its_selected_instance_in_one_window()
    {
        var remote = DesktopInstances.Parse(
            "{\"selected\":\"https://lab.example/foxwarm\",\"remotes\":[{\"url\":\"https://lab.example/foxwarm/\"}]}"
        );
        Assert.Equal([new DesktopWindowState(Lab)], remote.Windows);

        var local = DesktopInstances.Parse("{\"selected\":\"local\",\"remotes\":[]}");
        Assert.Equal([new DesktopWindowState(null)], local.Windows);

        // Unusable files and unlisted selections open the local instance.
        foreach (
            var json in new[]
            {
                "",
                "not json",
                "[]",
                "{\"selected\":\"https://gone.example/\",\"remotes\":[]}",
            }
        )
            Assert.Equal([new DesktopWindowState(null)], DesktopInstances.Parse(json).Windows);
    }

    [Fact]
    public void Windows_round_trip_through_the_file_and_replace_the_selection()
    {
        var root = Path.Combine(
            Path.GetTempPath(),
            "foxwarm-desktop-instances-" + Guid.NewGuid().ToString("N")
        );
        try
        {
            var file = Path.Combine(root, DesktopInstances.FileName);
            Directory.CreateDirectory(root);
            File.WriteAllText(
                file,
                "{\"selected\":\"local\",\"remotes\":[{\"url\":\"https://lab.example/foxwarm/\"}]}"
            );
            var instances = DesktopInstances.Load(root);
            instances.SaveWindows([
                new DesktopWindowState(null, new FrameRect(-1200, 80, 1280, 860), Maximized: true),
                new DesktopWindowState(Lab, new FrameRect(140.5, 200, 1100, 760)),
                new DesktopWindowState(Lab),
                new DesktopWindowState(new Uri("https://unlisted.example/")),
            ]);

            var loaded = DesktopInstances.Load(root);
            Assert.Equal(
                [
                    new DesktopWindowState(
                        null,
                        new FrameRect(-1200, 80, 1280, 860),
                        Maximized: true
                    ),
                    new DesktopWindowState(Lab, new FrameRect(140.5, 200, 1100, 760)),
                    new DesktopWindowState(Lab),
                    new DesktopWindowState(null),
                ],
                loaded.Windows
            );
            var text = File.ReadAllText(file);
            Assert.DoesNotContain("\"selected\"", text);
            Assert.False(File.Exists(file + ".tmp"));

            // Removing a remote leaves its saved windows on the local instance.
            loaded.Remove(Lab);
            Assert.All(DesktopInstances.Load(root).Windows, window => Assert.Null(window.Instance));
        }
        finally
        {
            if (Directory.Exists(root))
                Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void Allow_desktop_control_is_on_unless_the_file_turns_it_off_and_survives_a_reload()
    {
        // A file from before the setting, and a value that isn't a boolean, leave it on.
        Assert.True(DesktopInstances.Parse("{\"selected\":\"local\",\"remotes\":[]}").Access.Mode == DesktopMode.All);
        Assert.True(DesktopInstances.Parse("{\"desktopControl\":\"no\"}").Access.Mode == DesktopMode.All);
        Assert.False(DesktopInstances.Parse("{\"desktopControl\":false}").Access.Mode == DesktopMode.All);
        var root = Path.Combine(Path.GetTempPath(), "foxwarm-desktop-instances-" + Guid.NewGuid().ToString("N"));
        try
        {
            var instances = DesktopInstances.Load(root);
            Assert.True(instances.Access.Mode == DesktopMode.All);
            Assert.True(instances.CreateDesktopTools(new DesktopToolsTests.FakeDriver()).Enabled);
            var tools = instances.CreateDesktopTools(new DesktopToolsTests.FakeDriver());
            tools.ChangeAccess(_ => new(DesktopMode.Selected) { Apps = [new("example.app", "Example")] });
            var selected = DesktopInstances.Load(root);
            Assert.Equal(DesktopMode.Selected, selected.Access.Mode);
            Assert.Equal("example.app", Assert.Single(selected.Access.Apps).Id);
            Assert.False((bool)System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(Path.Combine(root, DesktopInstances.FileName)))!["desktopControl"]!);
            tools.ChangeAccess(a => a with { Mode = DesktopMode.Off });
            var loaded = DesktopInstances.Load(root);
            Assert.False(loaded.Access.Mode == DesktopMode.All);
            Assert.False(loaded.CreateDesktopTools(new DesktopToolsTests.FakeDriver()).Enabled);
            // Other changes keep it.
            loaded.Add(Lab);
            Assert.False(DesktopInstances.Load(root).Access.Mode == DesktopMode.All);
        }
        finally
        {
            if (Directory.Exists(root))
                Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void Invalid_window_entries_are_skipped()
    {
        var instances = DesktopInstances.Parse(
            "{\"remotes\":[{\"url\":\"https://lab.example/foxwarm/\"}],\"windows\":["
                + "3,{\"frame\":[0,0,10,10]},{\"instance\":7},"
                + "{\"instance\":\"https://lab.example/foxwarm/\",\"frame\":[0,0,0,10],\"maximized\":\"yes\"},"
                + "{\"instance\":\"local\",\"frame\":[1,2,3]}]}"
        );
        Assert.Equal(
            [new DesktopWindowState(Lab), new DesktopWindowState(null)],
            instances.Windows
        );
    }

    [Theory]
    [InlineData(0, 0, true, "No Sessions are running.")]
    [InlineData(0, 0, false, "No Sessions are running.")]
    [InlineData(
        1,
        1,
        true,
        "It is also open in another window. 1 Session is running. It pauses now and continues when the local instance starts again."
    )]
    [InlineData(0, 1, false, "It is open in another window. No Sessions are running.")]
    [InlineData(
        2,
        3,
        false,
        "It is open in 3 other windows. 2 Sessions are running. They pause now and continue when the local instance starts again."
    )]
    public void The_stop_confirmation_counts_other_windows_and_running_sessions(
        int running,
        int others,
        bool here,
        string expected
    ) => Assert.Equal(expected, DesktopInstances.StopLocalText(running, others, here));

    [Theory]
    [InlineData("{\"type\":\"close-window\"}", true)]
    [InlineData("{ \"type\": \"close-window\" }", true)]
    [InlineData("{\"type\":\"close-window\",\"force\":true}", false)]
    [InlineData("{\"type\":\"instance-menu\",\"anchor\":[0,0,1,1]}", false)]
    [InlineData("{\"type\":\"close\"}", false)]
    [InlineData("{\"type\":1}", false)]
    [InlineData("[\"close-window\"]", false)]
    [InlineData("\"close-window\"", false)]
    [InlineData("{", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void Only_the_exact_close_window_message_matches(string? json, bool expected) =>
        Assert.Equal(expected, DesktopCloseWindowRequest.Matches(json));
}
