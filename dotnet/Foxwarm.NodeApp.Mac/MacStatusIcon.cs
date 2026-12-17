using AppKit;
using CoreGraphics;

namespace Foxwarm.NodeApp;

// Template images for the status item (design 3.1). Every look is the Foxwarm fox with the
// parts of NodeAppIconParts: the Node badge, a small monitor in the lower right, so the item
// reads as Foxwarm Node and not as Foxwarm itself; a pause or exclamation badge in the upper
// left for Paused and the attention states; a dot in the upper right while a call or command
// runs. Dimmed is the same image drawn disabled by the button. Badges clear a margin around themselves, so
// they stay legible on the glyph. Geometry is in points of the 18-point square from its top
// left, on whole or half points so that edges stay sharp at 2x.
internal static class MacStatusIcon
{
    private const double Size = 18;
    private static readonly Dictionary<(NodeAppIcon, bool), NSImage> Cache = [];

    internal static NSImage For(NodeAppIcon icon, bool active)
    {
        if (Cache.TryGetValue((icon, active), out var cached))
            return cached;
        var parts = NodeAppIconParts.For(icon, active);
        var image = NSImage.ImageWithSize(
            new CGSize(Size, Size),
            false,
            rect =>
            {
                NSColor.Black.SetFill();
                Fox().Fill();
                foreach (var part in parts)
                {
                    switch (part)
                    {
                        case NodeAppIconPart.NodeBadge:
                            NodeBadge();
                            break;
                        case NodeAppIconPart.PauseBadge:
                            StateBadge("pause.circle.fill");
                            break;
                        case NodeAppIconPart.AttentionBadge:
                            StateBadge("exclamationmark.circle.fill");
                            break;
                        case NodeAppIconPart.ActivityDot:
                            Clear(NSBezierPath.FromOvalInRect(Rect(12, 0, 7, 7)));
                            NSColor.Black.SetFill();
                            NSBezierPath.FromOvalInRect(Rect(13, 1, 5, 5)).Fill();
                            break;
                    }
                }
                return true;
            }
        );
        image.Template = true;
        image.AccessibilityDescription = "Foxwarm Node";
        Cache[(icon, active)] = image;
        return image;
    }

    // From the top-left coordinates used here to the image's bottom-left ones.
    private static CGRect Rect(double x, double y, double width, double height) => new(x, Size - y - height, width, height);

    private static CGPoint Point(double x, double y) => new(x * Size, Size - y * Size);

    private static NSBezierPath Fox()
    {
        var path = new NSBezierPath();
        foreach (var segment in NodeAppFoxGlyph.Segments)
        {
            switch (segment.Kind)
            {
                case NodeAppFoxGlyph.Kind.Move:
                    path.MoveTo(Point(segment.X, segment.Y));
                    break;
                case NodeAppFoxGlyph.Kind.Line:
                    path.LineTo(Point(segment.X, segment.Y));
                    break;
                case NodeAppFoxGlyph.Kind.Curve:
                    path.CurveTo(Point(segment.X, segment.Y), Point(segment.X1, segment.Y1), Point(segment.X2, segment.Y2));
                    break;
                default:
                    path.ClosePath();
                    break;
            }
        }
        return path;
    }

    // An 8 × 5 screen outline with a one-point bezel, a neck and a foot: 8 × 7 points in the
    // lower right, cleared one point around.
    private static void NodeBadge()
    {
        var margin = Rounded(Rect(9, 10, 10, 7), 2.5);
        margin.AppendPath(NSBezierPath.FromRect(Rect(11, 16, 6, 3)));
        Clear(margin);
        NSColor.Black.SetFill();
        var screen = Rounded(Rect(10, 11, 8, 5), 1.5);
        screen.AppendPath(Rounded(Rect(11, 12, 6, 3), 0.5));
        screen.WindingRule = NSWindingRule.EvenOdd;
        screen.Fill();
        NSBezierPath.FromRect(Rect(13, 16, 2, 1)).Fill();
        Rounded(Rect(12, 17, 4, 1), 0.5).Fill();
    }

    private static NSBezierPath Rounded(CGRect rect, double radius) =>
        NSBezierPath.FromRoundedRect(rect, (System.Runtime.InteropServices.NFloat)radius, (System.Runtime.InteropServices.NFloat)radius);

    private static void StateBadge(string symbol)
    {
        Clear(NSBezierPath.FromOvalInRect(Rect(-0.5, -0.5, 10, 10)));
        Draw(symbol, Rect(0, 0, 9, 9), 9);
    }

    private static void Draw(string symbol, CGRect rect, double points)
    {
        var configuration = NSImageSymbolConfiguration.Create((System.Runtime.InteropServices.NFloat)points, NSFontWeight.Regular);
        NSImage.GetSystemSymbol(symbol, null)?.GetImage(configuration)?.Draw(rect);
    }

    // Clears the area of a badge and its margin.
    private static void Clear(NSBezierPath area)
    {
        var context = NSGraphicsContext.CurrentContext!;
        var previous = context.CompositingOperation;
        context.CompositingOperation = NSComposite.Clear;
        area.Fill();
        context.CompositingOperation = previous;
    }
}
