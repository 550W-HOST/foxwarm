namespace Foxwarm.NodeApp;

// Draws a look of the notification-area icon over the pixels of FoxwarmNode.ico at one size:
// straight-alpha BGRA, top-down, size × size. Plain managed code, apart from the Win32
// loading and icon creation in TrayIcons.
//
// FoxwarmNode.ico is Foxwarm Desktop's icon, so every look carries the Node badge, a small
// monitor in the lower right. The other corners hold the states: the activity dot upper
// left, the pause or attention disc upper right (the two states exclude each other).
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

    internal void Draw(NodeAppIcon look, bool active)
    {
        switch (look)
        {
            case NodeAppIcon.Dimmed:
                Fade(0.5);
                NodeBadge(faded: true);
                break;
            case NodeAppIcon.Paused:
                Fade(0.6);
                NodeBadge(faded: true);
                PauseBadge();
                break;
            case NodeAppIcon.Attention:
                NodeBadge(faded: false);
                StateBadge(Attention);
                break;
            default:
                NodeBadge(faded: false);
                break;
        }
        if (active)
            Dot(size * 0.18, size * 0.18, size * 0.17, Activity);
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

    // A monitor: a rounded screen on a neck and a foot, ringed in white like the state disc, so
    // the whole shape stands apart from the tile and from a dark taskbar beyond the tile's
    // corner. Snapped to whole pixels; at 16 pixels the screen is 8 × 5 with a one-pixel
    // bezel, and the ring is one pixel up to 31 pixels. On the faded looks the screen turns
    // gray: the shape stays, the color follows the state.
    private void NodeBadge(bool faded)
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
        var ring = Math.Max(1, (int)unit);
        var bezel = Snap(1);
        double left = size - width;
        double footTop = size - footHeight;
        var neckTop = footTop - neckHeight;
        var top = neckTop - height;
        var center = left + width / 2.0;
        var corner = Math.Max(1.0, unit);
        // The tile's corner beside the stand would show as stray specks next to it.
        Clear(left - ring, neckTop, size - left + ring, size - neckTop);
        RoundedRectangle(left - ring, top - ring, width + 2 * ring, height + 2 * ring, corner + ring, White);
        Rectangle(center - neckWidth / 2.0 - ring, neckTop - ring, neckWidth + 2 * ring, neckHeight + 2 * ring, White);
        Rectangle(center - footWidth / 2.0 - ring, footTop - ring, footWidth + 2 * ring, footHeight + 2 * ring, White);
        RoundedRectangle(left, top, width, height, corner, BadgeBezel);
        Rectangle(center - neckWidth / 2.0, neckTop, neckWidth, neckHeight, BadgeBezel);
        Rectangle(center - footWidth / 2.0, footTop, footWidth, footHeight, BadgeBezel);
        Rectangle(left + bezel, top + bezel, width - 2 * bezel, height - 2 * bezel, faded ? BadgeScreenFaded : BadgeScreen);
    }

    // The state disc with two light bars.
    private void PauseBadge()
    {
        var (cx, cy, radius) = StateBadge(PauseDisc);
        var barWidth = Math.Max(1.0, size * 0.07);
        var barHeight = radius * 1.1;
        Rectangle(cx - barWidth * 1.4, cy - barHeight / 2, barWidth, barHeight, White);
        Rectangle(cx + barWidth * 0.4, cy - barHeight / 2, barWidth, barHeight, White);
    }

    // A disc with a white ring in the upper right.
    private (double X, double Y, double Radius) StateBadge(uint color)
    {
        var radius = size * 0.24;
        var cx = size - radius - 0.5;
        var cy = radius - 0.5 + size * 0.02;
        Dot(cx, cy, radius + Math.Max(1, size / 16.0), White);
        Dot(cx, cy, radius, color);
        return (cx, cy, radius);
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
