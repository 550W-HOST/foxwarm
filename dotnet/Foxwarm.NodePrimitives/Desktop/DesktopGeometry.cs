namespace Foxwarm.DesktopControl;

// One display as the platform reports it, in the platform's input coordinate space: physical
// pixels of the Windows virtual screen (the app is PerMonitorV2-aware), which can have
// negative origins, or Quartz global points on macOS. Device identifies the display across enumerations.
internal sealed record DesktopMonitor(string Device, int Left, int Top, int Width, int Height, bool Primary);

// A screenshot's source rectangle in the platform's input coordinates.
internal abstract record DesktopTarget(string Id, int Left, int Top, int Width, int Height);

internal sealed record DesktopDisplay(string Id, DesktopMonitor Monitor)
    : DesktopTarget(Id, Monitor.Left, Monitor.Top, Monitor.Width, Monitor.Height)
{
    internal bool Primary => Monitor.Primary;
}

// Use both the owning process and native window number. Titles and positions can change.
internal sealed record DesktopWindow(
    long Handle, int ProcessId, string Application, string Title, bool? Minimized,
    int Left, int Top, int Width, int Height, double Scale, string AppId = ""
) : DesktopTarget($"w{ProcessId:x}-{Handle:x}", Left, Top, Width, Height);

internal static class DesktopDisplays
{
    // Primary first, then left to right and top to bottom. Mirrored outputs are reported by
    // the platform as one display.
    internal static IReadOnlyList<DesktopDisplay> Assign(IEnumerable<DesktopMonitor> monitors) =>
        monitors
            .OrderByDescending(monitor => monitor.Primary)
            .ThenBy(monitor => monitor.Left)
            .ThenBy(monitor => monitor.Top)
            .ThenBy(monitor => monitor.Device, StringComparer.Ordinal)
            .Select((monitor, index) => new DesktopDisplay("d" + (index + 1), monitor))
            .ToArray();
}

// The size of a screenshot: the display's aspect ratio, never enlarged, at most
// MaxEdge pixels on the long edge and MaxPixels in total.
internal static class DesktopImageSize
{
    internal const int MaxEdge = 1600;
    internal const long MaxPixels = 1_600_000;

    internal static (int Width, int Height) For(int width, int height)
    {
        if (width <= 0 || height <= 0)
            throw new ArgumentOutOfRangeException(nameof(width), "Display size must be positive");
        var scale = Math.Min(1.0, (double)MaxEdge / Math.Max(width, height));
        scale = Math.Min(scale, Math.Sqrt((double)MaxPixels / ((double)width * height)));
        if (scale >= 1.0)
            return (width, height);
        var w = Math.Clamp((int)Math.Round(width * scale), 1, MaxEdge);
        var h = Math.Clamp((int)Math.Round(height * scale), 1, MaxEdge);
        if ((long)w * h > MaxPixels)
            (w, h) = (Math.Max(1, (int)Math.Floor(width * scale)), Math.Max(1, (int)Math.Floor(height * scale)));
        return (w, h);
    }
}

// Image pixels map back to the observed display or window without guessing a DPI factor.
internal sealed record DesktopFrame(string Id, DesktopTarget Target, int ImageWidth, int ImageHeight)
{
    // The screen pixel under the center of image pixel (x, y). Coordinates are zero-based
    // integers with the origin at the top left; fractional input is floored first.
    internal (int X, int Y) ToScreen(double x, double y)
    {
        if (!Contains(x, y))
            throw new ArgumentOutOfRangeException(nameof(x), "Point is outside the image");
        var column = Math.Floor(x);
        var row = Math.Floor(y);
        var screenX = Target.Left + (int)Math.Floor((column + 0.5) * Target.Width / ImageWidth);
        var screenY = Target.Top + (int)Math.Floor((row + 0.5) * Target.Height / ImageHeight);
        return (screenX, screenY);
    }

    internal bool Contains(double x, double y) =>
        double.IsFinite(x) && double.IsFinite(y) && x >= 0 && y >= 0 && x < ImageWidth && y < ImageHeight;

    // A screen point (such as the cursor) in this image's pixels, or null when it is on
    // another display.
    internal (int X, int Y)? ToImage(int screenX, int screenY)
    {
        if (
            screenX < Target.Left
            || screenY < Target.Top
            || screenX >= Target.Left + Target.Width
            || screenY >= Target.Top + Target.Height
        )
            return null;
        return (
            (int)((long)(screenX - Target.Left) * ImageWidth / Target.Width),
            (int)((long)(screenY - Target.Top) * ImageHeight / Target.Height)
        );
    }
}
