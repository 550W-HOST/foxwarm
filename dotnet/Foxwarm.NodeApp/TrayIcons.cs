using System.Runtime.InteropServices;

namespace Foxwarm.NodeApp;

// The four looks of the notification-area icon (normal, dimmed, paused, attention), each with
// or without the activity dot and always with the Node badge (TrayIconArt), drawn from
// FoxwarmNode.ico at the small-icon size of the current DPI. Icons are created once per size
// and destroyed with the set.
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
        new TrayIconArt(pixels, size).Draw(look, active);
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
