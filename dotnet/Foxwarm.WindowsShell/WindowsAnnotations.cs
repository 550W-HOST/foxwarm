using System.ComponentModel;
using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;
using static Foxwarm.WindowsShell.WindowsDesktopNative;

namespace Foxwarm.WindowsShell;

// A layered popup on the host's UI thread. WS_EX_TRANSPARENT passes even the painted
// pixels through to other processes. The layered window keeps the image after the upload.
internal static unsafe class WindowsAnnotations
{
    private const uint Topmost = 0x8, Transparent = 0x20, ToolWindow = 0x80, Layered = 0x80000, NoActivate = 0x08000000;
    private const uint Popup = 0x80000000;
    private const uint Ink = 0xFFFF4359, Outline = 0xFFFFFFFF, Background = 0xFF212333;

    internal static Action Show(DesktopAnnotations annotations)
    {
        var monitor = annotations.Monitor;
        var window = CreateWindowExW(Topmost | Transparent | ToolWindow | Layered | NoActivate,
            "STATIC", "", Popup, monitor.Left, monitor.Top, monitor.Width, monitor.Height, 0, 0, 0, 0);
        if (window == 0)
            throw new Win32Exception(Marshal.GetLastPInvokeError());
        try
        {
            Upload(window, annotations);
            ShowWindow(window, 4); // SW_SHOWNOACTIVATE
            return () => DestroyWindow(window);
        }
        catch
        {
            DestroyWindow(window);
            throw;
        }
    }

    private static void Upload(nint window, DesktopAnnotations annotations)
    {
        var monitor = annotations.Monitor;
        var header = new BitmapInfoHeader
        {
            Size = (uint)sizeof(BitmapInfoHeader), Width = monitor.Width, Height = -monitor.Height, Planes = 1, BitCount = 32,
        };
        var memory = CreateCompatibleDC(0);
        nint previous = 0, bitmap = 0;
        try
        {
            void* pixels;
            bitmap = CreateDIBSection(memory, &header, 0, &pixels, 0, 0);
            if (memory == 0 || bitmap == 0 || pixels == null)
                throw new IOException("Couldn't allocate the desktop overlay.");
            Paint(pixels, annotations);
            previous = SelectObject(memory, bitmap);
            var origin = new Point { X = monitor.Left, Y = monitor.Top };
            var size = new Point { X = monitor.Width, Y = monitor.Height };
            var zero = new Point();
            // BLENDFUNCTION: AC_SRC_OVER, flags 0, constant alpha 255, AC_SRC_ALPHA.
            uint blend = 0x01FF0000;
            if (!UpdateLayeredWindow(window, 0, &origin, &size, memory, &zero, 0, &blend, 2))
                throw new Win32Exception(Marshal.GetLastPInvokeError());
        }
        finally
        {
            if (previous != 0)
                SelectObject(memory, previous);
            if (bitmap != 0)
                DeleteObject(bitmap);
            if (memory != 0)
                DeleteDC(memory);
        }
    }

    // GDI+ draws anti-aliased strokes and Unicode labels directly into a premultiplied DIB.
    private static void Paint(void* pixels, DesktopAnnotations annotations)
    {
        var startup = new StartupInput { Version = 1 };
        Check(GdiplusStartup(out var token, &startup, 0));
        nint image = 0, graphics = 0, border = 0, ink = 0;
        try
        {
            var monitor = annotations.Monitor;
            var scale = (float)annotations.Scale;
            const int pargb = 0x000E200B, unitPixel = 2;
            Check(GdipCreateBitmapFromScan0(monitor.Width, monitor.Height, monitor.Width * 4, pargb, pixels, out image));
            Check(GdipGetImageGraphicsContext(image, out graphics));
            Check(GdipGraphicsClear(graphics, 0));
            Check(GdipSetSmoothingMode(graphics, 4));
            Check(GdipCreatePen1(Outline, 7 * scale, unitPixel, out border));
            Check(GdipCreatePen1(Ink, 4 * scale, unitPixel, out ink));
            foreach (var mark in annotations.Marks)
            {
                if (mark.Text is { } text)
                {
                    Label(graphics, scale, mark.X, mark.Y, text, monitor);
                    continue;
                }
                Stroke(mark, graphics, border, scale);
                Stroke(mark, graphics, ink, scale);
            }
        }
        finally
        {
            if (ink != 0)
                GdipDeletePen(ink);
            if (border != 0)
                GdipDeletePen(border);
            if (graphics != 0)
                GdipDeleteGraphics(graphics);
            if (image != 0)
                GdipDisposeImage(image);
            GdiplusShutdown(token);
        }
    }

    private static void Stroke(DesktopMark mark, nint graphics, nint pen, float scale)
    {
        switch (mark.Type)
        {
            case "circle":
                var radius = 22 * scale;
                Check(GdipDrawEllipse(graphics, pen, mark.X - radius, mark.Y - radius, radius * 2, radius * 2));
                break;
            case "box":
                Check(GdipDrawRectangle(graphics, pen, Math.Min(mark.X, mark.ToX), Math.Min(mark.Y, mark.ToY),
                    Math.Abs(mark.X - mark.ToX), Math.Abs(mark.Y - mark.ToY)));
                break;
            case "arrow":
                var left = mark.Wing(scale, -1);
                var right = mark.Wing(scale, 1);
                Check(GdipDrawLine(graphics, pen, mark.X, mark.Y, mark.ToX, mark.ToY));
                float* points = stackalloc float[] { (float)left.X, (float)left.Y, mark.ToX, mark.ToY, (float)right.X, (float)right.Y };
                Check(GdipDrawLines(graphics, pen, points, 3));
                break;
        }
    }

    private static void Label(nint graphics, float scale, int x, int y, string text, DesktopMonitor monitor)
    {
        nint family = 0, font = 0, paper = 0, letters = 0;
        try
        {
            Check(GdipCreateFontFamilyFromName("Segoe UI", 0, out family));
            Check(GdipCreateFont(family, 17 * scale, 1, 2, out font)); // Bold, UnitPixel
            Check(GdipSetTextRenderingHint(graphics, 4)); // AntiAlias, no ClearType on transparent pixels
            Check(GdipCreateSolidFill(Background, out paper));
            Check(GdipCreateSolidFill(Outline, out letters));
            var layout = new RectF();
            Check(GdipMeasureString(graphics, text, text.Length, font, &layout, 0, out var bounds, 0, 0));
            var width = bounds.Width + 12 * scale;
            var height = bounds.Height + 8 * scale;
            var left = Math.Clamp(x, 0, Math.Max(0, monitor.Width - width));
            var top = Math.Clamp(y, 0, Math.Max(0, monitor.Height - height));
            Check(GdipFillRectangle(graphics, paper, left, top, width, height));
            layout.X = left + 6 * scale;
            layout.Y = top + 4 * scale;
            Check(GdipDrawString(graphics, text, text.Length, font, &layout, 0, letters));
        }
        finally
        {
            if (letters != 0)
                GdipDeleteBrush(letters);
            if (paper != 0)
                GdipDeleteBrush(paper);
            if (font != 0)
                GdipDeleteFont(font);
            if (family != 0)
                GdipDeleteFontFamily(family);
        }
    }

    private static void Check(int status)
    {
        if (status != 0)
            throw new IOException("Couldn't draw the desktop overlay (GDI+ status " + status + ").");
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInput
    {
        internal uint Version;
        internal nint Callback;
        internal int SuppressBackgroundThread, SuppressExternalCodecs;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RectF
    {
        internal float X, Y, Width, Height;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern nint CreateWindowExW(uint styleEx, string name, string title, uint style, int x, int y, int width, int height, nint parent, nint menu, nint instance, nint data);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UpdateLayeredWindow(nint window, nint target, Point* origin, Point* size, nint source, Point* offset, uint key, uint* blend, uint flags);
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(nint window, int command);
    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(nint window);

    private const string GdiPlus = "gdiplus.dll";
    [DllImport(GdiPlus)]
    private static extern int GdiplusStartup(out nint token, StartupInput* input, nint output);
    [DllImport(GdiPlus)]
    private static extern void GdiplusShutdown(nint token);
    [DllImport(GdiPlus)]
    private static extern int GdipCreateBitmapFromScan0(int width, int height, int stride, int format, void* scan, out nint bitmap);
    [DllImport(GdiPlus)]
    private static extern int GdipGetImageGraphicsContext(nint image, out nint graphics);
    [DllImport(GdiPlus)]
    private static extern int GdipGraphicsClear(nint graphics, uint color);
    [DllImport(GdiPlus)]
    private static extern int GdipSetSmoothingMode(nint graphics, int mode);
    [DllImport(GdiPlus)]
    private static extern int GdipCreatePen1(uint color, float width, int unit, out nint pen);
    [DllImport(GdiPlus)]
    private static extern int GdipDrawEllipse(nint graphics, nint pen, float x, float y, float width, float height);
    [DllImport(GdiPlus)]
    private static extern int GdipDrawRectangle(nint graphics, nint pen, float x, float y, float width, float height);
    [DllImport(GdiPlus)]
    private static extern int GdipDrawLine(nint graphics, nint pen, float x, float y, float toX, float toY);
    [DllImport(GdiPlus)]
    private static extern int GdipDrawLines(nint graphics, nint pen, float* points, int count);
    [DllImport(GdiPlus, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GdipCreateFontFamilyFromName(string name, nint collection, out nint family);
    [DllImport(GdiPlus)]
    private static extern int GdipCreateFont(nint family, float size, int style, int unit, out nint font);
    [DllImport(GdiPlus)]
    private static extern int GdipSetTextRenderingHint(nint graphics, int hint);
    [DllImport(GdiPlus)]
    private static extern int GdipCreateSolidFill(uint color, out nint brush);
    [DllImport(GdiPlus, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GdipMeasureString(nint graphics, string text, int count, nint font, RectF* layout, nint format, out RectF bounds, nint fitted, nint lines);
    [DllImport(GdiPlus)]
    private static extern int GdipFillRectangle(nint graphics, nint brush, float x, float y, float width, float height);
    [DllImport(GdiPlus, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GdipDrawString(nint graphics, string text, int count, nint font, RectF* layout, nint format, nint brush);
    [DllImport(GdiPlus)]
    private static extern int GdipDeleteFont(nint font);
    [DllImport(GdiPlus)]
    private static extern int GdipDeleteFontFamily(nint family);
    [DllImport(GdiPlus)]
    private static extern int GdipDeletePen(nint pen);
    [DllImport(GdiPlus)]
    private static extern int GdipDeleteBrush(nint brush);
    [DllImport(GdiPlus)]
    private static extern int GdipDeleteGraphics(nint graphics);
    [DllImport(GdiPlus)]
    private static extern int GdipDisposeImage(nint image);
}
