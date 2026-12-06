using Foxwarm.Images;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed class ImageCodecTests
{
    internal static byte[] Raster(
        SKEncodedImageFormat format,
        int width = 3,
        int height = 2,
        byte alpha = 255
    )
    {
        using var bitmap = new SKBitmap(width, height, SKColorType.Rgba8888, SKAlphaType.Premul);
        bitmap.Erase(new SKColor(91, 91, 91, alpha));
        using var image = SKImage.FromBitmap(bitmap);
        using var encoded = image.Encode(format, 90)!;
        return encoded.ToArray();
    }

    /// <summary>Synthetic HEIF fixtures copied to the test output (see Images/Fixtures/README.md).</summary>
    internal static string HeifPath(string name) =>
        Path.Combine(AppContext.BaseDirectory, "Images", "Fixtures", name);

    private static byte[] Heif(string name) => File.ReadAllBytes(HeifPath(name));

    [Theory]
    [InlineData("synthetic-3x2.heic", false)]
    [InlineData("synthetic-alpha-3x2.heic", true)]
    public void Real_pinned_native_HEIC_primary_pixels_alpha_and_provider_formats(
        string name,
        bool alpha
    )
    {
        var bytes = Heif(name);
        var pixels = HeifDecoder.DecodeImage(bytes);
        Assert.Equal(3, pixels.Width);
        Assert.Equal(2, pixels.Height);
        Assert.Equal(24, pixels.Rgba.Length);
        Assert.Equal(alpha, pixels.HasTransparency);
        var variant = RasterCodec.Optimize(bytes, "image/heic", "jpeg");
        Assert.Equal(alpha ? "image/png" : "image/jpeg", variant.MimeType);
        Assert.Equal(3, RasterCodec.Inspect(variant.Bytes, variant.MimeType).Width);
        Assert.Equal("image/webp", RasterCodec.Optimize(bytes, "image/heic", "webp").MimeType);
        Assert.Throws<ImageInputException>(() => HeifDecoder.DecodeImage(bytes, 4));
    }
}
