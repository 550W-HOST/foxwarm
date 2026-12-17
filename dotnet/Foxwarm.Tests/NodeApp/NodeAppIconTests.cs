using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

public sealed class NodeAppIconTests
{
    [Fact]
    public void Every_look_carries_the_Node_badge()
    {
        foreach (var look in Enum.GetValues<NodeAppIcon>())
            foreach (var active in new[] { false, true })
            {
                var parts = NodeAppIconParts.For(look, active);
                Assert.Equal(NodeAppIconPart.NodeBadge, parts[0]);
                Assert.Single(parts, part => part == NodeAppIconPart.NodeBadge);
                Assert.Equal(look == NodeAppIcon.Paused, parts.Contains(NodeAppIconPart.PauseBadge));
                Assert.Equal(look == NodeAppIcon.Attention, parts.Contains(NodeAppIconPart.AttentionBadge));
                Assert.Equal(active, parts.Contains(NodeAppIconPart.ActivityDot));
            }
    }

    // SM_CXSMICON at 100 % to 300 % scaling.
    [Theory]
    [InlineData(16)]
    [InlineData(20)]
    [InlineData(24)]
    [InlineData(32)]
    [InlineData(40)]
    [InlineData(48)]
    public void Windows_badges_keep_clear_of_the_monitor(int size)
    {
        var layout = TrayIconArt.Measure(size);
        Assert.Equal(size, layout.Screen.Right);
        Assert.Equal(size, layout.Foot.Bottom);
        Assert.Equal(layout.Neck.Bottom, layout.Foot.Top);
        Assert.Equal(layout.Screen.Bottom, layout.Neck.Top);
        TrayIconArt.Box[] monitor = [layout.Screen, layout.Neck, layout.Foot];
        foreach (var disc in new[] { layout.State, layout.Activity })
            foreach (var box in monitor)
                Assert.True(Distance(disc, box) >= disc.Radius + disc.Ring, $"{disc} reaches {box} at {size} px");
        var between = Math.Sqrt(Math.Pow(layout.State.X - layout.Activity.X, 2) + Math.Pow(layout.State.Y - layout.Activity.Y, 2));
        Assert.True(between >= layout.State.Radius + layout.State.Ring + layout.Activity.Radius);
    }

    private static double Distance(TrayIconArt.Disc disc, TrayIconArt.Box box)
    {
        var dx = Math.Max(Math.Max(box.Left - disc.X, disc.X - box.Right), 0);
        var dy = Math.Max(Math.Max(box.Top - disc.Y, disc.Y - box.Bottom), 0);
        return Math.Sqrt(dx * dx + dy * dy);
    }
}
