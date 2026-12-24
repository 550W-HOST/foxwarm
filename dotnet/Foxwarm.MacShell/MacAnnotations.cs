using AppKit;
using CoreGraphics;
using Foundation;
using Foxwarm.DesktopControl;
using NFloat = System.Runtime.InteropServices.NFloat;

namespace Foxwarm.MacShell;

// The panel uses AppKit's bottom-left global origin. Its flipped content view draws directly
// in the same top-left, display-local points as the validated marks.
[Register("FoxwarmDesktopMarks")]
internal sealed class MacAnnotations : NSView
{
    private readonly DesktopAnnotations annotations;

    private MacAnnotations(DesktopAnnotations annotations)
        : base(new CGRect(0, 0, annotations.Monitor.Width, annotations.Monitor.Height)) => this.annotations = annotations;

    public override bool IsFlipped => true;

    internal static Action Show(DesktopAnnotations annotations)
    {
        var monitor = annotations.Monitor;
        var primaryHeight = CGDisplay.GetBounds((int)CGDisplay.MainDisplayID).Height;
        var frame = new CGRect(monitor.Left, primaryHeight - monitor.Top - monitor.Height, monitor.Width, monitor.Height);
        var window = new NSPanel(frame, NSWindowStyle.Borderless | NSWindowStyle.NonactivatingPanel, NSBackingStore.Buffered, false)
        {
            IsOpaque = false,
            BackgroundColor = NSColor.Clear,
            HasShadow = false,
            HidesOnDeactivate = false,
            CanHide = false,
            IgnoresMouseEvents = true,
            Level = NSWindowLevel.PopUpMenu,
            CollectionBehavior = NSWindowCollectionBehavior.CanJoinAllSpaces | NSWindowCollectionBehavior.FullScreenAuxiliary
                | NSWindowCollectionBehavior.IgnoresCycle | NSWindowCollectionBehavior.Stationary,
            ContentView = new MacAnnotations(annotations),
        };
        window.OrderFrontRegardless();
        window.Display();
        return () =>
        {
            window.Close();
            window.Dispose();
        };
    }

    public override void DrawRect(CGRect dirtyRect)
    {
        var scale = (NFloat)annotations.Scale;
        foreach (var mark in annotations.Marks)
        {
            using var path = new NSBezierPath();
            switch (mark.Type)
            {
                case "circle":
                    var radius = 22 * scale;
                    path.AppendPathWithOvalInRect(new CGRect(mark.X - radius, mark.Y - radius, 2 * radius, 2 * radius));
                    break;
                case "box":
                    path.AppendPathWithRect(new CGRect(Math.Min(mark.X, mark.ToX), Math.Min(mark.Y, mark.ToY),
                        Math.Abs(mark.X - mark.ToX), Math.Abs(mark.Y - mark.ToY)));
                    break;
                case "arrow":
                    var tip = new CGPoint(mark.ToX, mark.ToY);
                    var left = mark.Wing(scale, -1);
                    var right = mark.Wing(scale, 1);
                    path.MoveTo(new CGPoint(mark.X, mark.Y));
                    path.LineTo(tip);
                    path.MoveTo(new CGPoint(left.X, left.Y));
                    path.LineTo(tip);
                    path.LineTo(new CGPoint(right.X, right.Y));
                    break;
                case "text":
                    Label(mark, scale);
                    continue;
            }
            NSColor.White.SetStroke();
            path.LineWidth = 7 * scale;
            path.Stroke();
            NSColor.FromRgb(255, 67, 89).SetStroke();
            path.LineWidth = 4 * scale;
            path.Stroke();
        }
    }

    private void Label(DesktopMark mark, NFloat scale)
    {
        using var text = new NSString(mark.Text!);
        var attributes = new NSStringAttributes { Font = NSFont.BoldSystemFontOfSize(17 * scale), ForegroundColor = NSColor.White };
        var size = text.StringSize(attributes.Dictionary);
        var width = size.Width + 12 * scale;
        var height = size.Height + 8 * scale;
        var x = Math.Clamp(mark.X, 0, Math.Max(0, Bounds.Width - width));
        var y = Math.Clamp(mark.Y, 0, Math.Max(0, Bounds.Height - height));
        NSColor.FromRgb(33, 35, 51).SetFill();
        NSBezierPath.FillRect(new CGRect(x, y, width, height));
        text.DrawString(new CGPoint(x + 6 * scale, y + 4 * scale), attributes.Dictionary);
    }
}
