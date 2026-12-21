using System.Text.Json.Nodes;
using Foxwarm.DesktopControl;
using Foxwarm.Models;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// The Desktop app's local Main offers the desktop tools on master
// (D-desktop-local-desktop-tools): only when its host supplies them, as discoverable,
// default-hidden master Node capabilities, on as the host's Allow desktop control says. A plain
// Main offers none.
public sealed class DesktopLocalToolsTests
{
    private static readonly string[] Names = [DesktopToolCopy.Status, DesktopToolCopy.Screenshot, DesktopToolCopy.Action, DesktopToolCopy.Annotate];

    private static async Task<MainHost> Host(TempDirectory temp, DesktopTools? tools)
    {
        var data = Path.Combine(temp.Path, "data");
        var dist = Path.Combine(temp.Path, "dist");
        Directory.CreateDirectory(Path.Combine(dist, "assets"));
        await File.WriteAllTextAsync(Path.Combine(dist, "index.html"), "<html><head></head><body></body></html>");
        return await MainHost.CreateAsync(
            [],
            new ModelConfiguration(HostPaths.ForDataRoot(data)),
            await HttpServerSettings.CaptureDesktopAsync(data),
            dist,
            hostTools: tools
        );
    }

    private static RegisteredTool Entry(MainHost host, string name) =>
        host.Sessions.ToolRegistry.Entries.Single(entry => entry.Definition["name"]!.ToString() == name);

    [Fact]
    public async Task Desktop_host_tools_are_hidden_master_capabilities_that_follow_allow_desktop_control()
    {
        using var temp = new TempDirectory();
        var instances = DesktopInstances.Parse("{\"desktopControl\":false}");
        var tools = instances.CreateDesktopTools(new DesktopToolsTests.FakeDriver())!;
        Assert.False(tools.Enabled);
        await using var host = await Host(temp, tools);
        var registry = host.Sessions.ToolRegistry;

        var master = registry.NodeDefinitions("master").Select(definition => definition!["name"]!.ToString()).ToArray();
        Assert.All(Names, name => Assert.Contains(name, master));
        var injected = registry.ModelDefinitions().Select(definition => definition!["name"]!.ToString()).ToArray();
        Assert.All(Names, name => Assert.DoesNotContain(name, injected));
        var definition = Entry(host, DesktopToolCopy.Action).Definition;
        Assert.Equal(DesktopToolCopy.Definitions().OfType<JsonObject>().Single(item => item["name"]!.ToString() == DesktopToolCopy.Action)["parameters"]!.ToJsonString(), definition["parameters"]!.ToJsonString());
        var resolved = await registry.ResolveAsync(
            "call_tool",
            new JsonObject { ["toolId"] = "node:master/" + DesktopToolCopy.Screenshot, ["args"] = new JsonObject() },
            "master",
            default
        );
        Assert.Equal(("node", DesktopToolCopy.Screenshot, "master"), (resolved.Source, resolved.Name, resolved.ExecutionNode));

        // Off: status says so, and a screenshot fails with its code, as from a remote Node.
        var status = (await Entry(host, DesktopToolCopy.Status).Execute(null!, new JsonObject(), default))!;
        Assert.Equal((false, false, "off"), ((bool)status["enabled"]!, (bool)status["ready"]!, status["reason"]!.ToString()));
        var off = await Assert.ThrowsAsync<InvalidOperationException>(() => Entry(host, DesktopToolCopy.Screenshot).Execute(null!, new JsonObject(), default));
        Assert.StartsWith("desktop_off: ", off.Message);

        // The tray toggle turns them on.
        tools.Enabled = true;
        status = (await Entry(host, DesktopToolCopy.Status).Execute(null!, new JsonObject(), default))!;
        Assert.Equal((true, true), ((bool)status["enabled"]!, (bool)status["ready"]!));
        var shot = (await Entry(host, DesktopToolCopy.Screenshot).Execute(null!, new JsonObject(), default))!;
        Assert.Equal("image/png", shot["mimeType"]!.ToString());
        Assert.NotNull(shot["inlineData"]);
        var overlay = Entry(host, DesktopToolCopy.Annotate);
        var mark = new JsonObject { ["type"] = "circle", ["x"] = 10, ["y"] = 20 };
        var marked = await overlay.Execute(null!, new JsonObject { ["frame"] = shot["frame"]!.ToString(), ["marks"] = new JsonArray(mark) }, default);
        Assert.Equal(1, (int)marked!["shown"]!);
        await overlay.Execute(null!, new JsonObject { ["marks"] = new JsonArray() }, default);
        var invalid = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            Entry(host, DesktopToolCopy.Action).Execute(null!, new JsonObject { ["frame"] = shot["frame"]!.ToString(), ["actions"] = new JsonArray() }, default));
        Assert.StartsWith("invalid_arguments: ", invalid.Message);
    }

    [Fact]
    public async Task A_main_without_a_desktop_host_offers_no_desktop_tools()
    {
        using var temp = new TempDirectory();
        await using var host = await Host(temp, null);
        var registry = host.Sessions.ToolRegistry;
        var master = registry.NodeDefinitions("master").Select(definition => definition!["name"]!.ToString()).ToArray();
        Assert.All(Names, name => Assert.DoesNotContain(name, master));
        Assert.DoesNotContain(registry.Entries, entry => Names.Contains(entry.Definition["name"]!.ToString()));
        var unknown = await Assert.ThrowsAsync<InvalidDataException>(() =>
            registry.ResolveAsync("call_tool", new JsonObject { ["toolId"] = "node:master/" + DesktopToolCopy.Screenshot, ["args"] = new JsonObject() }, "master", default));
        Assert.Contains("Unknown tool", unknown.Message);
        // A host without a desktop driver (macOS for now) supplies none.
        Assert.Null(DesktopInstances.Parse("{}").CreateDesktopTools(null));
    }
}
