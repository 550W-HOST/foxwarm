using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;

namespace Foxwarm.WindowsShell;

// Scales a 24-bit BGR image with WIC's Fant interpolation and encodes it as PNG, or as JPEG
// when the PNG would exceed the byte bound (photos and video frames). COM methods are called
// through their vtable slots.
internal static unsafe class WindowsImageEncoder
{
    private static Guid FactoryClass = new("cacaf262-9370-4615-a13b-9f5539da4c0a");
    private static Guid FactoryInterface = new("ec5ec8a9-c395-4314-9c77-54d7a935ff70");
    private static Guid PngFormat = new("1b7cfaf4-713f-473c-bbcd-6137425faeaf");
    private static Guid JpegFormat = new("19e4a5aa-5662-4fc5-a0c0-1758028e1057");
    private static Guid Bgr24 = new("6fddc324-4e03-4bfe-b185-3d77768dc90c");

    private const uint ClsctxInprocServer = 0x1;
    private const uint CoinitMultithreaded = 0x0;
    private const int RpcChangedMode = unchecked((int)0x80010106);
    private const uint FantInterpolation = 3;
    private const uint EncoderNoCache = 2;

    // pixels: top-down 24-bit BGR rows of `stride` bytes.
    internal static DesktopImage Encode(byte[] pixels, int width, int height, int stride, int targetWidth, int targetHeight, int maxBytes)
    {
        var initialized = WindowsDesktopNative.CoInitializeEx(0, CoinitMultithreaded);
        if (initialized < 0 && initialized != RpcChangedMode)
            Marshal.ThrowExceptionForHR(initialized);
        try
        {
            void* factory = null;
            fixed (Guid* type = &FactoryClass)
            fixed (Guid* iid = &FactoryInterface)
                Check(WindowsDesktopNative.CoCreateInstance(type, 0, ClsctxInprocServer, iid, &factory));
            void* bitmap = null;
            void* scaler = null;
            try
            {
                fixed (byte* buffer = pixels)
                fixed (Guid* format = &Bgr24)
                    // IWICImagingFactory::CreateBitmapFromMemory
                    Check(
                        ((delegate* unmanaged<void*, uint, uint, Guid*, uint, uint, byte*, void**, int>)Slot(factory, 20))(
                            factory, (uint)width, (uint)height, format, (uint)stride, (uint)(stride * height), buffer, &bitmap
                        )
                    );
                var source = bitmap;
                if (targetWidth != width || targetHeight != height)
                {
                    // IWICImagingFactory::CreateBitmapScaler, IWICBitmapScaler::Initialize
                    Check(((delegate* unmanaged<void*, void**, int>)Slot(factory, 11))(factory, &scaler));
                    Check(
                        ((delegate* unmanaged<void*, void*, uint, uint, uint, int>)Slot(scaler, 8))(
                            scaler, bitmap, (uint)targetWidth, (uint)targetHeight, FantInterpolation
                        )
                    );
                    source = scaler;
                }
                var png = Write(factory, source, PngFormat, targetWidth, targetHeight, quality: null);
                if (png.Length <= maxBytes)
                    return new DesktopImage(png, "image/png", targetWidth, targetHeight);
                foreach (var quality in new[] { 0.85f, 0.7f, 0.5f })
                {
                    var jpeg = Write(factory, source, JpegFormat, targetWidth, targetHeight, quality);
                    if (jpeg.Length <= maxBytes)
                        return new DesktopImage(jpeg, "image/jpeg", targetWidth, targetHeight);
                }
                throw new IOException("The screenshot is too large to encode within " + maxBytes + " bytes.");
            }
            finally
            {
                Release(scaler);
                Release(bitmap);
                Release(factory);
            }
        }
        finally
        {
            if (initialized >= 0)
                WindowsDesktopNative.CoUninitialize();
        }
    }

    private static byte[] Write(void* factory, void* source, Guid container, int width, int height, float? quality)
    {
        void* stream = null;
        void* encoder = null;
        void* frame = null;
        void* options = null;
        try
        {
            Check(WindowsDesktopNative.CreateStreamOnHGlobal(0, true, &stream));
            // IWICImagingFactory::CreateEncoder(container, vendor, encoder)
            Check(((delegate* unmanaged<void*, Guid*, Guid*, void**, int>)Slot(factory, 8))(factory, &container, null, &encoder));
            // IWICBitmapEncoder::Initialize(stream, cache option)
            Check(((delegate* unmanaged<void*, void*, uint, int>)Slot(encoder, 3))(encoder, stream, EncoderNoCache));
            // IWICBitmapEncoder::CreateNewFrame(frame, options)
            Check(((delegate* unmanaged<void*, void**, void**, int>)Slot(encoder, 10))(encoder, &frame, &options));
            if (quality is { } value && options is not null)
                SetQuality(options, value);
            // IWICBitmapFrameEncode::Initialize, SetSize, SetPixelFormat, WriteSource, Commit
            Check(((delegate* unmanaged<void*, void*, int>)Slot(frame, 3))(frame, options));
            Check(((delegate* unmanaged<void*, uint, uint, int>)Slot(frame, 4))(frame, (uint)width, (uint)height));
            var format = Bgr24;
            Check(((delegate* unmanaged<void*, Guid*, int>)Slot(frame, 6))(frame, &format));
            Check(((delegate* unmanaged<void*, void*, void*, int>)Slot(frame, 11))(frame, source, null));
            Check(((delegate* unmanaged<void*, int>)Slot(frame, 12))(frame));
            // IWICBitmapEncoder::Commit
            Check(((delegate* unmanaged<void*, int>)Slot(encoder, 11))(encoder));
            // IStream::Seek(0, STREAM_SEEK_CUR) gives the encoded length.
            ulong length;
            Check(((delegate* unmanaged<void*, long, uint, ulong*, int>)Slot(stream, 5))(stream, 0, 1, &length));
            nint global;
            Check(WindowsDesktopNative.GetHGlobalFromStream(stream, &global));
            var data = WindowsDesktopNative.GlobalLock(global);
            if (data is null)
                throw new IOException("Couldn't read the encoded screenshot.");
            try
            {
                return new ReadOnlySpan<byte>(data, checked((int)length)).ToArray();
            }
            finally
            {
                WindowsDesktopNative.GlobalUnlock(global);
            }
        }
        finally
        {
            Release(options);
            Release(frame);
            Release(encoder);
            Release(stream);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyBag
    {
        public uint Type;
        public ushort VariantType;
        public ushort ClipboardFormat;
        public uint Hint;
        public char* Name;
        public Guid Class;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Variant
    {
        public ushort Type;
        public ushort Reserved1;
        public ushort Reserved2;
        public ushort Reserved3;
        public float Value;
        public int Padding1;
        public long Padding2;
    }

    // IPropertyBag2::Write("ImageQuality", VT_R4)
    private static void SetQuality(void* options, float quality)
    {
        fixed (char* name = "ImageQuality")
        {
            var property = new PropertyBag { Name = name };
            var value = new Variant { Type = 4, Value = quality };
            Check(((delegate* unmanaged<void*, uint, PropertyBag*, Variant*, int>)Slot(options, 4))(options, 1, &property, &value));
        }
    }

    private static void* Slot(void* instance, int index) => (*(void***)instance)[index];

    private static void Release(void* instance)
    {
        if (instance is not null)
            ((delegate* unmanaged<void*, uint>)Slot(instance, 2))(instance);
    }

    private static void Check(int result)
    {
        if (result < 0)
            Marshal.ThrowExceptionForHR(result);
    }
}
