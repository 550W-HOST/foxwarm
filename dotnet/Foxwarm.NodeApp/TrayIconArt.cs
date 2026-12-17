namespace Foxwarm.NodeApp;

// Draws a look of the notification-area icon over the pixels of FoxwarmNode.ico at one size:
// straight-alpha BGRA, top-down, size × size. Plain managed code, apart from the Win32
// loading and icon creation in TrayIcons.
//
// FoxwarmNode.ico is Foxwarm Desktop's icon, so every look carries the Node badge, a small
// monitor in the lower right (NodeAppIconParts). The other corners hold the states: the
// activity dot upper left, the pause or attention disc upper right (the two states exclude
// each other). Measure places the parts so that none overlaps the monitor.
internal sealed class TrayIconArt(uint[] pixels, int size)
{
    private const uint White = 0xFFFFFFFF;
    private const uint BadgeBezel = 0xFF202020;
    private const uint BadgeScreen = 0xFF4C9AFF;
    // BadgeScreen's luminance, as Fade computes it.
    private const uint BadgeScreenFaded = 0xFF8D8D8D;
    private const uint Attention = 0xFFD83B01;
    private const uint PauseDisc = 0xFF3B3B3B;
    private const uint Activity = 0xFF2EA043;

    // A rectangle in pixels from the top left.
    internal readonly record struct Box(double Left, double Top, double Width, double Height)
    {
        internal double Right => Left + Width;
        internal double Bottom => Top + Height;
    }

    // A disc with an optional white ring of width Ring around it.
    internal readonly record struct Disc(double X, double Y, double Radius, double Ring);

    // Where the parts go at one size. The monitor is the screen (with a bezel of Bezel pixels
    // and corners of Corner) on a neck and a foot, all ringed by Ring pixels of white.
    internal sealed record Layout(Box Screen, Box Neck, Box Foot, double Bezel, double Corner, double Ring, Disc State, Disc Activity);

    // The monitor is snapped to whole pixels: at 16 pixels an 8 × 5 screen with a one-pixel
    // bezel, and a ring of one pixel up to 31 pixels. The state disc is a quarter of the icon
    // wide; where that would reach the monitor (150 % scaling, 24 pixels) it shrinks until its
    // ring ends at the screen's top edge, so it never covers the bezel.
    internal static Layout Measure(int size)
    {
        var unit = size / 16.0;
        int Snap(double value) => Math.Max(1, (int)Math.Round(value * unit, MidpointRounding.AwayFromZero));
        var width = Snap(8);
        var height = Snap(5);
        var neckHeight = Snap(1);
        var footHeight = Snap(1);
        var neckWidth = Snap(2);
        var footWidth = Snap(4);
        // Centered under the screen on whole pixels.
        if ((width - neckWidth) % 2 != 0)
            neckWidth++;
        if ((width - footWidth) % 2 != 0)
            footWidth++;
        double left = size - width;
        double footTop = size - footHeight;
        var neckTop = footTop - neckHeight;
        var top = neckTop - height;
        var center = left + width / 2.0;

        var stateRing = Math.Max(1, size / 16.0);
        // The disc's center is its radius plus this below the top edge.
        var drop = size * 0.02 - 0.5;
        var radius = Math.Min(size * 0.24, (top - drop - stateRing) / 2);
        return new Layout(
            new Box(left, top, width, height),
            new Box(center - neckWidth / 2.0, neckTop, neckWidth, neckHeight),
            new Box(center - footWidth / 2.0, footTop, footWidth, footHeight),
            Snap(1),
            Math.Max(1.0, unit),
            Math.Max(1, (int)unit),
            new Disc(size - radius - 0.5, radius + drop, radius, stateRing),
            new Disc(size * 0.18, size * 0.18, size * 0.17, 0)
        );
    }

    internal void Draw(NodeAppIcon look, bool active)
    {
        var faded = look is NodeAppIcon.Dimmed or NodeAppIcon.Paused;
        if (faded)
            Fade(look == NodeAppIcon.Dimmed ? 0.5 : 0.6);
        var layout = Measure(size);
        foreach (var part in NodeAppIconParts.For(look, active))
        {
            switch (part)
            {
                case NodeAppIconPart.NodeBadge:
                    NodeBadge(layout, faded);
                    break;
                case NodeAppIconPart.PauseBadge:
                    PauseBadge(layout.State);
                    break;
                case NodeAppIconPart.AttentionBadge:
                    RingedDisc(layout.State, Attention);
                    break;
                case NodeAppIconPart.ActivityDot:
                    Dot(layout.Activity.X, layout.Activity.Y, layout.Activity.Radius, Activity);
                    break;
            }
        }
    }

    private void Fade(double alpha)
    {
        for (var index = 0; index < pixels.Length; index++)
        {
            var pixel = pixels[index];
            var a = (uint)((pixel >> 24) * alpha);
            var gray = (uint)(0.3 * ((pixel >> 16) & 0xFF) + 0.59 * ((pixel >> 8) & 0xFF) + 0.11 * (pixel & 0xFF));
            pixels[index] = (a << 24) | (gray << 16) | (gray << 8) | gray;
        }
    }

    // The monitor, ringed in white like the state disc, so the whole shape stands apart from
    // the tile and from a dark taskbar beyond the tile's corner. On the faded looks the screen
    // turns gray: the shape stays, the color follows the state.
    private void NodeBadge(Layout layout, bool faded)
    {
        var (screen, neck, foot, ring) = (layout.Screen, layout.Neck, layout.Foot, layout.Ring);
        // The tile's corner beside the stand would show as stray specks next to it.
        Clear(screen.Left - ring, neck.Top, size - screen.Left + ring, size - neck.Top);
        RoundedRectangle(screen.Left - ring, screen.Top - ring, screen.Width + 2 * ring, screen.Height + 2 * ring, layout.Corner + ring, White);
        Rectangle(neck.Left - ring, neck.Top - ring, neck.Width + 2 * ring, neck.Height + 2 * ring, White);
        Rectangle(foot.Left - ring, foot.Top - ring, foot.Width + 2 * ring, foot.Height + 2 * ring, White);
        RoundedRectangle(screen.Left, screen.Top, screen.Width, screen.Height, layout.Corner, BadgeBezel);
        Rectangle(neck.Left, neck.Top, neck.Width, neck.Height, BadgeBezel);
        Rectangle(foot.Left, foot.Top, foot.Width, foot.Height, BadgeBezel);
        var bezel = layout.Bezel;
        Rectangle(screen.Left + bezel, screen.Top + bezel, screen.Width - 2 * bezel, screen.Height - 2 * bezel, faded ? BadgeScreenFaded : BadgeScreen);
    }

    // The state disc with two light bars.
    private void PauseBadge(Disc disc)
    {
        RingedDisc(disc, PauseDisc);
        var barWidth = Math.Max(1.0, size * 0.07);
        var barHeight = disc.Radius * 1.1;
        Rectangle(disc.X - barWidth * 1.4, disc.Y - barHeight / 2, barWidth, barHeight, White);
        Rectangle(disc.X + barWidth * 0.4, disc.Y - barHeight / 2, barWidth, barHeight, White);
    }

    private void RingedDisc(Disc disc, uint color)
    {
        Dot(disc.X, disc.Y, disc.Radius + disc.Ring, White);
        Dot(disc.X, disc.Y, disc.Radius, color);
    }

    private void Dot(double cx, double cy, double radius, uint color)
    {
        for (var y = 0; y < size; y++)
            for (var x = 0; x < size; x++)
            {
                var distance = Math.Sqrt((x + 0.5 - cx) * (x + 0.5 - cx) + (y + 0.5 - cy) * (y + 0.5 - cy));
                var coverage = Math.Clamp(radius - distance + 0.5, 0, 1);
                if (coverage > 0)
                    Blend(y * size + x, color, coverage);
            }
    }

    private void Clear(double left, double top, double width, double height)
    {
        for (var y = Math.Max(0, (int)Math.Floor(top)); y < Math.Min(size, Math.Ceiling(top + height)); y++)
            for (var x = Math.Max(0, (int)Math.Floor(left)); x < Math.Min(size, Math.Ceiling(left + width)); x++)
                pixels[y * size + x] = 0;
    }

    // Anti-aliased by the distance to the rounded outline.
    private void RoundedRectangle(double left, double top, double width, double height, double radius, uint color)
    {
        var cx = left + width / 2;
        var cy = top + height / 2;
        for (var y = Math.Max(0, (int)Math.Floor(top)); y < Math.Min(size, Math.Ceiling(top + height)); y++)
            for (var x = Math.Max(0, (int)Math.Floor(left)); x < Math.Min(size, Math.Ceiling(left + width)); x++)
            {
                var qx = Math.Abs(x + 0.5 - cx) - (width / 2 - radius);
                var qy = Math.Abs(y + 0.5 - cy) - (height / 2 - radius);
                var outside = Math.Sqrt(Math.Pow(Math.Max(qx, 0), 2) + Math.Pow(Math.Max(qy, 0), 2)) + Math.Min(Math.Max(qx, qy), 0) - radius;
                var coverage = Math.Clamp(0.5 - outside, 0, 1);
                if (coverage > 0)
                    Blend(y * size + x, color, coverage);
            }
    }

    private void Rectangle(double left, double top, double width, double height, uint color)
    {
        for (var y = (int)Math.Floor(top); y < Math.Ceiling(top + height); y++)
            for (var x = (int)Math.Floor(left); x < Math.Ceiling(left + width); x++)
                if (x >= 0 && y >= 0 && x < size && y < size)
                {
                    var horizontal = Math.Clamp(Math.Min(x + 1 - left, left + width - x), 0, 1);
                    var vertical = Math.Clamp(Math.Min(y + 1 - top, top + height - y), 0, 1);
                    Blend(y * size + x, color, horizontal * vertical);
                }
    }

    // Source-over with straight alpha.
    private void Blend(int index, uint color, double coverage)
    {
        var source = ((color >> 24) / 255.0) * coverage;
        var target = (pixels[index] >> 24) / 255.0;
        var alpha = source + target * (1 - source);
        if (alpha <= 0)
            return;
        uint Channel(int shift)
        {
            var s = ((color >> shift) & 0xFF) / 255.0;
            var t = ((pixels[index] >> shift) & 0xFF) / 255.0;
            return (uint)Math.Round((s * source + t * target * (1 - source)) / alpha * 255);
        }
        pixels[index] = ((uint)Math.Round(alpha * 255) << 24) | (Channel(16) << 16) | (Channel(8) << 8) | Channel(0);
    }
}
