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

    [Theory]
    [InlineData(896, 504, 77_926)]
    [InlineData(2000, 1500, 256 * 1024)]
    public void Provider_reencodes_only_above_the_density_or_byte_threshold(
        int width,
        int height,
        int threshold
    )
    {
        // Pad after the JPEG end marker to vary input size without changing the pixels.
        var source = Raster(SKEncodedImageFormat.Jpeg, width, height);
        Array.Resize(ref source, threshold);
        Assert.Same(source, RasterCodec.Optimize(source, "image/jpeg", "webp").Bytes);

        Array.Resize(ref source, threshold + 1);
        var variant = RasterCodec.Optimize(source, "image/jpeg", "webp");
        Assert.Equal("image/webp", variant.MimeType);
        Assert.True(variant.Bytes.Length < source.Length);
        Assert.Equal(width, variant.Width);
        Assert.Equal(height, variant.Height);
    }

    [Theory]
    [InlineData("jpeg", SKEncodedImageFormat.Jpeg)]
    [InlineData("webp", SKEncodedImageFormat.Webp)]
    public void Provider_compresses_detailed_images_between_quality_70_and_80(
        string output,
        SKEncodedImageFormat format
    )
    {
        var random = new Random(42);
        using var bitmap = new SKBitmap(320, 240, SKColorType.Rgba8888, SKAlphaType.Premul);
        bitmap.Pixels = Enumerable.Range(0, bitmap.Width * bitmap.Height)
            .Select(_ => new SKColor((uint)random.Next(1 << 24) | 0xff000000))
            .ToArray();
        using var image = SKImage.FromBitmap(bitmap);
        using var source = image.Encode(SKEncodedImageFormat.Png, 100);
        using var low = image.Encode(format, 70);
        using var high = image.Encode(format, 80);
        var variant = RasterCodec.Optimize(source.ToArray(), "image/png", output);
        Assert.Equal("image/" + output, variant.MimeType);
        Assert.True(variant.Bytes.Length > low.Size && variant.Bytes.Length < high.Size);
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
