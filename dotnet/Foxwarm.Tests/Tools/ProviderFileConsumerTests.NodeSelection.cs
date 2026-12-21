namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{
    // The user's selection (`/node`, the Chat Node picker) clears the cwd only when the Node really
    // changes; the model's `node select` clears it even for the current Node.
    [Fact]
    public async Task User_node_selection_clears_the_cwd_only_on_a_real_change()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        string? Cwd() => f.Owner.BuildDto()["cwd"]?.GetValue<string>();

        await f.Owner.UpdateCwdAsync("/srv/project");
        await f.Manager.SelectNodeAsync(f.Owner, "master", keepCwdWhenUnchanged: true);
        Assert.Equal("/srv/project", Cwd());

        var moved = await f.Manager.SelectNodeAsync(f.Owner, f.Node, keepCwdWhenUnchanged: true);
        Assert.True(moved["cwdCleared"]!.GetValue<bool>());
        Assert.Null(Cwd());

        await f.Owner.UpdateCwdAsync("/remote/work");
        var same = await f.Manager.SelectNodeAsync(f.Owner, f.Node, keepCwdWhenUnchanged: true);
        Assert.False(same["cwdCleared"]!.GetValue<bool>());
        Assert.Equal("/remote/work", Cwd());

        await f.Manager.SelectNodeAsync(f.Owner, f.Node);
        Assert.Null(Cwd());
    }
}
