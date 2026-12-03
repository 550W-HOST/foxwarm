using System.Runtime.InteropServices;

namespace Foxwarm.NodeApp;

// The four looks of the notification-area icon (normal, dimmed, paused, attention), each with
// or without the activity dot, drawn from FoxwarmNode.ico at the small-icon size of the
// current DPI. Icons are created once per size and destroyed with the set.
internal sealed unsafe class TrayIcons : IDisposable
{
    private readonly Dictionary<(NodeAppIcon, bool), nint> icons = [];
    private readonly string source;
    private int size;

    internal TrayIcons(string source)
    {
        this.source = source;
        size = Size();
    }

    internal nint Get(NodeAppIcon look, bool active)
    {
        var current = Size();
        if (current != size)
        {
            Clear();
            size = current;
        }
        if (!icons.TryGetValue((look, active), out var icon))
        {
            icon = Create(look, active);
            icons[(look, active)] = icon;
        }
        return icon;
    }

    public void Dispose() => Clear();

    private void Clear()
    {
        foreach (var icon in icons.Values)
            DestroyIcon(icon);
        icons.Clear();
    }

    private static int Size() => Math.Max(16, Native.GetSystemMetrics(49)); // SM_CXSMICON

    private nint Create(NodeAppIcon look, bool active)
    {
        var pixels = Load();
        if (pixels is null)
            return LoadImage(0, source, 1, size, size, 0x10);
        switch (look)
        {
            case NodeAppIcon.Dimmed:
                Fade(pixels, 0.5);
                break;
            case NodeAppIcon.Paused:
                Fade(pixels, 0.6);
                PauseGlyph(pixels);
                break;
            case NodeAppIcon.Attention:
                Badge(pixels, 0xFFD83B01);
                break;
        }
        if (active)
            Dot(pixels, size * 0.18, size * 0.18, size * 0.17, 0xFF2EA043);
        return Build(pixels);
    }

    // Straight-alpha BGRA, top-down.
    private uint[]? Load()
    {
        var icon = LoadImage(0, source, 1, size, size, 0x10); // IMAGE_ICON, LR_LOADFROMFILE
        if (icon == 0)
            return null;
        try
        {
            if (!GetIconInfo(icon, out var info))
                return null;
            try
            {
                var header = new BitmapInfoHeader
                {
                    Size = 40, // BITMAPINFOHEADER
                    Width = size,
                    Height = -size,
                    Planes = 1,
                    BitCount = 32,
                };
                var pixels = new uint[size * size];
                var dc = GetDC(0);
                try
                {
                    fixed (uint* bits = pixels)
                        if (GetDIBits(dc, info.Color, 0, (uint)size, bits, &header, 0) == 0)
                            return null;
                }
                finally
                {
                    ReleaseDC(0, dc);
                }
                // An icon without an alpha channel: opaque where drawn.
                if (pixels.All(pixel => pixel >> 24 == 0))
                    for (var index = 0; index < pixels.Length; index++)
                        if ((pixels[index] & 0xFFFFFF) != 0)
                            pixels[index] |= 0xFF000000;
                return pixels;
            }
            finally
            {
                DeleteObject(info.Color);
                DeleteObject(info.Mask);
            }
        }
        finally
        {
            DestroyIcon(icon);
        }
    }

    private static void Fade(uint[] pixels, double alpha)
    {
        for (var index = 0; index < pixels.Length; index++)
        {
            var pixel = pixels[index];
            var a = (uint)((pixel >> 24) * alpha);
            var gray = (uint)(0.3 * ((pixel >> 16) & 0xFF) + 0.59 * ((pixel >> 8) & 0xFF) + 0.11 * (pixel & 0xFF));
            pixels[index] = (a << 24) | (gray << 16) | (gray << 8) | gray;
        }
    }

    private void PauseGlyph(uint[] pixels)
    {
        // A dark disc with two light bars in the lower right.
        var radius = size * 0.26;
        var cx = size - radius - 0.5;
        var cy = size - radius - 0.5;
        Dot(pixels, cx, cy, radius, 0xFF3B3B3B);
        var barWidth = Math.Max(1.0, size * 0.07);
        var barHeight = radius * 1.1;
        Rectangle(pixels, cx - barWidth * 1.4, cy - barHeight / 2, barWidth, barHeight, 0xFFFFFFFF);
        Rectangle(pixels, cx + barWidth * 0.4, cy - barHeight / 2, barWidth, barHeight, 0xFFFFFFFF);
    }

    private void Badge(uint[] pixels, uint color)
    {
        var radius = size * 0.24;
        var cx = size - radius - 0.5;
        var cy = radius - 0.5 + size * 0.02;
        Dot(pixels, cx, cy, radius + Math.Max(1, size / 16.0), 0xFFFFFFFF);
        Dot(pixels, cx, cy, radius, color);
    }

    private void Dot(uint[] pixels, double cx, double cy, double radius, uint color)
    {
        for (var y = 0; y < size; y++)
            for (var x = 0; x < size; x++)
            {
                var distance = Math.Sqrt((x + 0.5 - cx) * (x + 0.5 - cx) + (y + 0.5 - cy) * (y + 0.5 - cy));
                var coverage = Math.Clamp(radius - distance + 0.5, 0, 1);
                if (coverage > 0)
                    Blend(pixels, y * size + x, color, coverage);
            }
    }

    private void Rectangle(uint[] pixels, double left, double top, double width, double height, uint color)
    {
        for (var y = (int)Math.Floor(top); y < Math.Ceiling(top + height); y++)
            for (var x = (int)Math.Floor(left); x < Math.Ceiling(left + width); x++)
                if (x >= 0 && y >= 0 && x < size && y < size)
                {
                    var horizontal = Math.Clamp(Math.Min(x + 1 - left, left + width - x), 0, 1);
                    var vertical = Math.Clamp(Math.Min(y + 1 - top, top + height - y), 0, 1);
                    Blend(pixels, y * size + x, color, horizontal * vertical);
                }
    }

    // Source-over with straight alpha.
    private static void Blend(uint[] pixels, int index, uint color, double coverage)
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

    private nint Build(uint[] pixels)
    {
        var header = new BitmapInfoHeader
        {
            Size = 40, // BITMAPINFOHEADER
            Width = size,
            Height = -size,
            Planes = 1,
            BitCount = 32,
        };
        var dc = GetDC(0);
        nint color;
        void* bits;
        try
        {
            color = CreateDIBSection(dc, &header, 0, &bits, 0, 0);
        }
        finally
        {
            ReleaseDC(0, dc);
        }
        if (color == 0)
            return LoadImage(0, source, 1, size, size, 0x10);
        var mask = CreateBitmap(size, size, 1, 1, null);
        try
        {
            pixels.AsSpan().CopyTo(new Span<uint>(bits, pixels.Length));
            var info = new IconInfo { IsIcon = 1, Mask = mask, Color = color };
            return CreateIconIndirect(&info);
        }
        finally
        {
            DeleteObject(color);
            DeleteObject(mask);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IconInfo
    {
        public int IsIcon;
        public int HotspotX;
        public int HotspotY;
        public nint Mask;
        public nint Color;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BitmapInfoHeader
    {
        public uint Size;
        public int Width;
        public int Height;
        public ushort Planes;
        public ushort BitCount;
        public uint Compression;
        public uint SizeImage;
        public int XPelsPerMeter;
        public int YPelsPerMeter;
        public uint ColorsUsed;
        public uint ColorsImportant;
        // BITMAPINFO's color table is unused for 32-bit bitmaps; room for GetDIBits to write it.
        public uint Reserved0, Reserved1, Reserved2;
    }

    [DllImport("user32.dll", EntryPoint = "LoadImageW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern nint LoadImage(nint instance, string name, uint type, int width, int height, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyIcon(nint icon);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetIconInfo(nint icon, out IconInfo info);

    [DllImport("user32.dll")]
    private static extern nint CreateIconIndirect(IconInfo* info);

    [DllImport("user32.dll")]
    private static extern nint GetDC(nint window);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(nint window, nint dc);

    [DllImport("gdi32.dll")]
    private static extern int GetDIBits(nint dc, nint bitmap, uint start, uint lines, void* bits, BitmapInfoHeader* info, uint usage);

    [DllImport("gdi32.dll")]
    private static extern nint CreateDIBSection(nint dc, BitmapInfoHeader* info, uint usage, void** bits, nint section, uint offset);

    [DllImport("gdi32.dll")]
    private static extern nint CreateBitmap(int width, int height, uint planes, uint bitCount, void* bits);

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteObject(nint handle);
}
