using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Foxwarm.WindowsShell;

// One Windows.Graphics.Capture session per screenshot. Both shells publish with NativeAOT;
// use the Windows SDK ABI directly, as for WIC. All interfaces stay on this calling thread.
internal static unsafe class WindowsWindowCapture
{
    private const int Bgra8 = 87; // DXGI_FORMAT_B8G8R8A8_UNORM
    private const int ChangedMode = unchecked((int)0x80010106);

    [StructLayout(LayoutKind.Sequential)]
    private struct Size
    {
        internal int Width, Height;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TextureDescription
    {
        internal uint Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality;
        internal uint Usage, BindFlags, CpuAccess, MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MappedResource
    {
        internal byte* Data;
        internal uint Pitch, DepthPitch;
    }

    // IUnknown pointers returned with an owned reference. WGC frame, session and pool
    // objects additionally require IClosable.Close, in that order, including on cancellation.
    private readonly struct Com(nint pointer, bool close = false) : IDisposable
    {
        internal readonly nint Ptr = pointer;
        internal nint this[int slot] => (*(nint**)Ptr)[slot];

        internal Com Query(Guid iid)
        {
            nint result;
            Check(((delegate* unmanaged<nint, Guid*, nint*, int>)this[0])(Ptr, &iid, &result));
            return new(result);
        }

        public void Dispose()
        {
            if (Ptr == 0)
                return;
            if (close)
            {
                using var closable = Query(new Guid("30d5a829-7fa4-4026-83bb-d75bae4ea99e"));
                _ = ((delegate* unmanaged<nint, int>)closable[6])(closable.Ptr);
            }
            _ = ((delegate* unmanaged<nint, uint>)this[2])(Ptr);
        }
    }

    internal sealed class UnsupportedWindow() : IOException("Windows Graphics Capture does not support this window.");

    internal static byte[] Capture(nint window, int width, int height, CancellationToken token)
    {
        var initialized = RoInitialize(1); // RO_INIT_MULTITHREADED
        if (initialized != ChangedMode)
            Check(initialized);
        try
        {
            using var factory = Factory("GraphicsCaptureItem", new Guid("3628e81b-3cac-4c60-b7f4-23ce0e0c3356"));
            var iid = new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760");
            nint raw;
            // IGraphicsCaptureItemInterop::CreateForWindow
            var created = ((delegate* unmanaged<nint, nint, Guid*, nint*, int>)factory[3])(factory.Ptr, window, &iid, &raw);
            if (created == unchecked((int)0x80070057))
                throw new UnsupportedWindow();
            Check(created);
            using var item = new Com(raw);
            Size size;
            Check(((delegate* unmanaged<nint, Size*, int>)item[7])(item.Ptr, &size));
            nint devicePtr, contextPtr;
            // D3D_DRIVER_TYPE_HARDWARE, then WARP for computers without a hardware adapter.
            if (D3D11CreateDevice(0, 1, 0, 0x20, null, 0, 7, &devicePtr, null, &contextPtr) < 0)
                Check(D3D11CreateDevice(0, 5, 0, 0x20, null, 0, 7, &devicePtr, null, &contextPtr));
            using var device = new Com(devicePtr);
            using var context = new Com(contextPtr);
            using var dxgi = device.Query(new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c"));
            Check(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Ptr, &raw));
            using var winrt = new Com(raw);
            using var pools = Factory("Direct3D11CaptureFramePool", new Guid("589b103f-6bbc-5df5-a991-02e28b3b66d5"));
            // CreateFreeThreaded avoids a DispatcherQueue on the tool thread.
            Check(((delegate* unmanaged<nint, nint, int, int, Size, nint*, int>)pools[6])(pools.Ptr, winrt.Ptr, Bgra8, 1, size, &raw));
            using var pool = new Com(raw, close: true);
            Check(((delegate* unmanaged<nint, nint, nint*, int>)pool[10])(pool.Ptr, item.Ptr, &raw));
            using var session = new Com(raw, close: true);
            if (OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19041))
            {
                using var options = session.Query(new Guid("2c39ae40-7d2e-5044-804e-8b6799d4cf9e"));
                Check(((delegate* unmanaged<nint, byte, int>)options[7])(options.Ptr, 0)); // IsCursorCaptureEnabled
            }
            Check(((delegate* unmanaged<nint, int>)session[6])(session.Ptr)); // StartCapture
            var start = Stopwatch.GetTimestamp();
            while (Stopwatch.GetElapsedTime(start) < TimeSpan.FromSeconds(3))
            {
                token.ThrowIfCancellationRequested();
                Check(((delegate* unmanaged<nint, nint*, int>)pool[7])(pool.Ptr, &raw)); // TryGetNextFrame
                if (raw != 0)
                {
                    using var frame = new Com(raw, close: true);
                    return Pixels(frame, device, context, width, height);
                }
                Thread.Sleep(15);
            }
            throw new IOException("No window frame arrived within three seconds.");
        }
        finally
        {
            if (initialized >= 0)
                RoUninitialize();
        }
    }

    private static byte[] Pixels(Com frame, Com device, Com context, int width, int height)
    {
        // The texture can include uninitialized padding beyond ContentSize. Only accept
        // content matching the DWM bounds used for input, never GraphicsCaptureItem.Size.
        Size content;
        Check(((delegate* unmanaged<nint, Size*, int>)frame[8])(frame.Ptr, &content));
        if (content.Width != width || content.Height != height)
            throw new IOException("The captured content does not match the window bounds. Take a new screenshot.");
        nint raw;
        Check(((delegate* unmanaged<nint, nint*, int>)frame[6])(frame.Ptr, &raw));
        using var surface = new Com(raw);
        using var access = surface.Query(new Guid("a9b3d012-3df2-4ee3-b8d1-8695f457d3c1"));
        var iid = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c"); // ID3D11Texture2D
        Check(((delegate* unmanaged<nint, Guid*, nint*, int>)access[3])(access.Ptr, &iid, &raw));
        using var texture = new Com(raw);
        TextureDescription desc;
        ((delegate* unmanaged<nint, TextureDescription*, void>)texture[10])(texture.Ptr, &desc);
        if (desc.Width < width || desc.Height < height || desc.Format != Bgra8)
            throw new IOException("The capture texture is incomplete. Take a new screenshot.");
        desc.Usage = 3; // D3D11_USAGE_STAGING
        desc.CpuAccess = 0x20000; // D3D11_CPU_ACCESS_READ
        desc.BindFlags = desc.MiscFlags = 0;
        // CreateTexture2D, CopyResource, Map(D3D11_MAP_READ), Unmap
        Check(((delegate* unmanaged<nint, TextureDescription*, nint, nint*, int>)device[5])(device.Ptr, &desc, 0, &raw));
        using var staging = new Com(raw);
        ((delegate* unmanaged<nint, nint, nint, void>)context[47])(context.Ptr, staging.Ptr, texture.Ptr);
        MappedResource map;
        Check(((delegate* unmanaged<nint, nint, int, int, int, MappedResource*, int>)context[14])(context.Ptr, staging.Ptr, 0, 1, 0, &map));
        try
        {
            var pixels = new byte[checked(width * height * 3)];
            var i = 0;
            for (var y = 0; y < height; y++)
            {
                var row = map.Data + y * map.Pitch;
                for (var x = 0; x < width; x++, row += 4)
                {
                    pixels[i++] = row[0];
                    pixels[i++] = row[1];
                    pixels[i++] = row[2];
                }
            }
            return pixels;
        }
        finally
        {
            ((delegate* unmanaged<nint, nint, int, void>)context[15])(context.Ptr, staging.Ptr, 0);
        }
    }

    private static Com Factory(string name, Guid iid)
    {
        var type = "Windows.Graphics.Capture." + name;
        nint handle, result;
        fixed (char* text = type)
            Check(WindowsCreateString(text, type.Length, &handle));
        try
        {
            Check(RoGetActivationFactory(handle, &iid, &result));
            return new(result);
        }
        finally
        {
            WindowsDeleteString(handle);
        }
    }

    private static void Check(int result)
    {
        if (result < 0)
            throw new IOException($"Windows Graphics Capture failed (0x{result:X8}).");
    }

    [DllImport("combase.dll")]
    private static extern int RoInitialize(int mode);
    [DllImport("combase.dll")]
    private static extern void RoUninitialize();
    [DllImport("combase.dll")]
    private static extern int WindowsCreateString(char* text, int length, nint* value);
    [DllImport("combase.dll")]
    private static extern int WindowsDeleteString(nint value);
    [DllImport("combase.dll")]
    private static extern int RoGetActivationFactory(nint name, Guid* iid, nint* factory);
    [DllImport("d3d11.dll")]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(nint dxgi, nint* device);
    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(nint adapter, int type, nint software, uint flags, int* levels, uint count,
        uint sdk, nint* device, int* level, nint* context);
}
