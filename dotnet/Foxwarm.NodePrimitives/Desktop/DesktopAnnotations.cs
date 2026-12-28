using System.Text.Json.Nodes;

namespace Foxwarm.DesktopControl;

// Both renderers draw relative to the display's top left, in the driver's input units.
internal sealed record DesktopMark(string Type, int X, int Y, int ToX = 0, int ToY = 0, string? Text = null)
{
    // Two sides of the arrowhead, shortened for a very short arrow.
    internal (double X, double Y) Wing(double scale, int side)
    {
        double dx = ToX - X, dy = ToY - Y;
        var fraction = Math.Min(0.6, 16 * scale / Math.Sqrt(dx * dx + dy * dy));
        return (ToX - (dx + side * 0.55 * dy) * fraction, ToY - (dy - side * 0.55 * dx) * fraction);
    }
}

internal sealed record DesktopAnnotations(DesktopMonitor Monitor, double Scale, IReadOnlyList<DesktopMark> Marks)
{
    internal const int MaxMarks = 8;
    internal const int MaxText = 48;
    internal static readonly string[] Types = ["circle", "box", "arrow", "text"];

    internal static DesktopAnnotations Parse(JsonArray marks, DesktopFrame frame)
    {
        if (frame.Target is not DesktopDisplay display)
            throw new DesktopArgumentException("Marks require a display screenshot. Omit window when capturing the display.");
        var result = new List<DesktopMark>(marks.Count);
        for (var index = 0; index < marks.Count; index++)
        {
            var label = "marks[" + index + "]";
            if (marks[index] is not JsonObject item)
                throw new DesktopArgumentException(label + " must be an object.");
            if (item["type"] is not JsonValue kind || !kind.TryGetValue<string>(out var type) || !Types.Contains(type))
                throw new DesktopArgumentException(label + ".type must be circle, box, arrow or text.");
            foreach (var (key, _) in item)
                if (key is not ("type" or "x" or "y") && !(type == "text" && key == "text")
                    && !(type is "arrow" or "box" && key is "toX" or "toY"))
                    throw new DesktopArgumentException(label + ": '" + key + "' doesn't apply to " + type + ".");

            (int X, int Y) Point(string xName, string yName)
            {
                var (x, y) = DesktopActions.Point(item, xName, yName, frame, label);
                var point = frame.ToScreen(x, y);
                return (point.X - display.Left, point.Y - display.Top);
            }

            var (x, y) = Point("x", "y");
            if (type is "arrow" or "box")
            {
                var (toX, toY) = Point("toX", "toY");
                if (type == "box" ? x == toX || y == toY : x == toX && y == toY)
                    throw new DesktopArgumentException(label + " must have " + (type == "box" ? "nonzero width and height." : "two distinct points."));
                result.Add(new DesktopMark(type, x, y, toX, toY));
            }
            else if (type == "text")
            {
                if (item["text"] is not JsonValue value || !value.TryGetValue<string>(out var text)
                    || string.IsNullOrWhiteSpace(text) || text.Length > MaxText || text.Any(c => c is '\u2028' or '\u2029'))
                    throw new DesktopArgumentException(label + ".text must be one nonempty line of at most " + MaxText + " UTF-16 units.");
                DesktopActions.CheckText(text, label);
                result.Add(new DesktopMark(type, x, y, Text: text));
            }
            else
                result.Add(new DesktopMark(type, x, y));
        }
        return new DesktopAnnotations(display.Monitor, (double)display.Width / frame.ImageWidth, result);
    }
}

// Each app has one overlay, owned by its UI thread. A render returns the close action for
// just that window. Expiry of an earlier set must never clear a replacement.
internal sealed class DesktopOverlay(Action<Action> post, Func<DesktopAnnotations, Action> show)
{
    private Action? close;
    private DesktopTools? owner;
    private Timer? expiry;

    internal Task Replace(DesktopTools source, DesktopAnnotations? annotations, CancellationToken token)
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        post(() =>
        {
            if (token.IsCancellationRequested)
            {
                done.SetCanceled(token);
                return;
            }
            try
            {
                Hide();
                if (annotations is not null)
                {
                    var current = close = show(annotations);
                    owner = source;
                    expiry = new Timer(_ => post(() =>
                    {
                        if (ReferenceEquals(current, close))
                            Hide();
                    }), null, TimeSpan.FromSeconds(60), Timeout.InfiniteTimeSpan);
                }
                done.SetResult();
            }
            catch (Exception error)
            {
                done.SetException(error);
            }
        });
        return done.Task;
    }

    internal void Clear(DesktopTools source) => post(() =>
    {
        if (owner == source)
            Hide();
    });

    private void Hide()
    {
        expiry?.Dispose();
        expiry = null;
        close?.Invoke();
        close = null;
        owner = null;
    }
}
