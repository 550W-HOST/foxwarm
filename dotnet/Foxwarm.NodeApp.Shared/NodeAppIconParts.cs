namespace Foxwarm.NodeApp;

// The overlays of the tray or menu-bar icon (design 3.1), in drawing order. Every look carries
// the Node badge, so the icon can't be taken for Foxwarm Desktop's; Paused and the attention
// looks add their badge, and the activity dot shows while a call or command runs. Each host
// draws the parts in its own style and corners; the base (the tile or the fox, faded or
// disabled for the dimmed looks) is the host's.
internal enum NodeAppIconPart
{
    NodeBadge,
    PauseBadge,
    AttentionBadge,
    ActivityDot,
}

internal static class NodeAppIconParts
{
    internal static IReadOnlyList<NodeAppIconPart> For(NodeAppIcon look, bool active)
    {
        var parts = new List<NodeAppIconPart> { NodeAppIconPart.NodeBadge };
        if (look == NodeAppIcon.Paused)
            parts.Add(NodeAppIconPart.PauseBadge);
        else if (look == NodeAppIcon.Attention)
            parts.Add(NodeAppIconPart.AttentionBadge);
        if (active)
            parts.Add(NodeAppIconPart.ActivityDot);
        return parts;
    }
}
