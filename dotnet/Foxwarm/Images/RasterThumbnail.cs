using SkiaSharp;

namespace Foxwarm.Images;

// The one display size of a stored image: fits MaxEdge on both sides, never enlarged, first
// frame only, upright, WebP. A very tall image keeps only its top and a very wide one its left
// end, which is what the Chat shows of them (imageThumbnail.ts): whole, they would be a line. Change ImageBlobStore.ThumbnailVersion with anything here that
// alters the output.
internal static class RasterThumbnail
{
    internal const string Undecodable = "Image pixel decoding failed.";

    // The Chat shows images at up to 300x200 CSS pixels: sharp at twice the density.
    internal const int MaxEdge = 640;
    private const int Quality = 80;
    private const double TallLimit = 2.5, TallShown = 1.5, WideLimit = 3;

    internal static RasterCodec.Variant Create(byte[] bytes, string mime)
    {
        var probe = RasterCodec.Inspect(bytes, mime);
        using var data = SKData.CreateCopy(bytes);
        using var codec = SKCodec.Create(data)!;
        using var raw = Decode(codec, probe);
        using var bitmap = RasterCodec.Orient(raw, probe.Origin);
        // From the source size: a reduced decode may round one side.
        var swapped = RasterCodec.Swaps(probe.Origin);
        var (fullWidth, fullHeight) = swapped ? (probe.Height, probe.Width) : (probe.Width, probe.Height);
        var (shownWidth, shownHeight) = Shown(fullWidth, fullHeight);
        var scale = Math.Min(1d, MaxEdge / Math.Max(shownWidth, shownHeight));
        var width = Math.Max(1, (int)Math.Round(shownWidth * scale));
        var height = Math.Max(1, (int)Math.Round(shownHeight * scale));
        using var cut = new SKBitmap();
        var part = new SKRectI(
            0,
            0,
            Math.Max(1, (int)Math.Round(shownWidth / fullWidth * bitmap.Width)),
            Math.Max(1, (int)Math.Round(shownHeight / fullHeight * bitmap.Height))
        );
        if (!bitmap.ExtractSubset(cut, part))
            throw new ImageInputException("Image pixel allocation failed.");
        using var resized =
            cut.Width == width && cut.Height == height
                ? null
                : cut.Resize(
                    new SKImageInfo(width, height, SKColorType.Rgba8888, SKAlphaType.Premul),
                    new SKSamplingOptions(SKFilterMode.Linear, SKMipmapMode.Linear)
                ) ?? throw new ImageInputException("Image pixel allocation failed.");
        using var image = SKImage.FromBitmap(resized ?? cut);
        using var encoded =
            image.Encode(SKEncodedImageFormat.Webp, Quality)
            ?? throw new ImageInputException("Provider image encoding failed.");
        return new(encoded.ToArray(), "image/webp", width, height);
    }

    private static (double Width, double Height) Shown(int width, int height) =>
        height > width * TallLimit ? (width, width * TallShown)
        : width > height * WideLimit ? (height * WideLimit, height)
        : (width, height);

    // JPEG decodes at eighths of its size, which skips most of the work for a photo.
    private static SKBitmap Decode(SKCodec codec, RasterCodec.Probe probe)
    {
        var size = new SKSizeI(probe.Width, probe.Height);
        var shown = Shown(probe.Width, probe.Height);
        var eighths = (int)Math.Ceiling(8d * MaxEdge / Math.Max(shown.Width, shown.Height));
        if (eighths < 8 && codec.EncodedFormat == SKEncodedImageFormat.Jpeg)
            size = codec.GetScaledDimensions(eighths / 8f);
        var bitmap = new SKBitmap(
            new SKImageInfo(size.Width, size.Height, SKColorType.Rgba8888, SKAlphaType.Premul)
        );
        if (
            bitmap.GetPixels() != IntPtr.Zero
            && codec.GetPixels(bitmap.Info, bitmap.GetPixels(), new SKCodecOptions(0))
                == SKCodecResult.Success
        )
            return bitmap;
        bitmap.Dispose();
        throw new ImageInputException(Undecodable);
    }
}
