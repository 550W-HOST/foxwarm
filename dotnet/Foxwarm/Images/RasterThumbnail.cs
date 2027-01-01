using SkiaSharp;

namespace Foxwarm.Images;

// The one display size of a stored image: fits MaxEdge on both sides, never enlarged, first
// frame only, upright, WebP. A very tall image keeps only its top and a very wide one its left
// end, which is what the Chat shows of them (imageThumbnail.ts): whole, they would be a line.
// Change ImageBlobStore.ThumbnailVersion with anything here that alters the output.
internal static class RasterThumbnail
{
    // The Chat shows images at up to 300x200 CSS pixels: sharp at twice the density.
    internal const int MaxEdge = 640;
    private const int Quality = 80;
    private const double TallLimit = 2.5, TallShown = 1.5, WideLimit = 3;

    internal static RasterCodec.Variant Create(byte[] bytes, string mime)
    {
        var probe = RasterCodec.Inspect(bytes, mime);
        // Everything below is measured on the upright image.
        var swapped = RasterCodec.Swaps(probe.Origin);
        var (fullWidth, fullHeight) = swapped ? (probe.Height, probe.Width) : (probe.Width, probe.Height);
        var (shownWidth, shownHeight) = Shown(fullWidth, fullHeight);
        var scale = Math.Min(1d, MaxEdge / Math.Max(shownWidth, shownHeight));
        var width = Math.Max(1, (int)Math.Round(shownWidth * scale));
        var height = Math.Max(1, (int)Math.Round(shownHeight * scale));
        using var target = new SKBitmap(
            new SKImageInfo(width, height, SKColorType.Rgba8888, SKAlphaType.Premul)
        );
        if (target.GetPixels() == IntPtr.Zero)
            throw new ImageInputException("Image pixel allocation failed.");
        Draw(bytes, probe, target, width / shownWidth * fullWidth, height / shownHeight * fullHeight);
        using var image = SKImage.FromBitmap(target);
        using var encoded =
            image.Encode(SKEncodedImageFormat.Webp, Quality)
            ?? throw new ImageInputException("Provider image encoding failed.");
        return new(encoded.ToArray(), "image/webp", width, height);
    }

    private static (double Width, double Height) Shown(int width, int height) =>
        height > width * TallLimit ? (width, width * TallShown)
        : width > height * WideLimit ? (height * WideLimit, height)
        : (width, height);

    // Draws the whole image, upright, at the given size; the target keeps what fits from its top
    // left corner. The decoded pixels, up to 256 MiB, are the only full-size copy: rotating,
    // cutting and scaling happen in this one step, and they are gone before the encoding.
    private static void Draw(byte[] bytes, RasterCodec.Probe probe, SKBitmap target, double width, double height)
    {
        using var data = SKData.CreateCopy(bytes);
        using var codec = SKCodec.Create(data)!;
        using var raw = Decode(codec, probe, Math.Max(width / Upright(probe).Width, height / Upright(probe).Height));
        // Skia copies the pixels of a mutable bitmap to draw them.
        raw.SetImmutable();
        var swapped = RasterCodec.Swaps(probe.Origin);
        using var canvas = new SKCanvas(target);
        canvas.Clear(SKColors.Transparent);
        // From the decoded size: a reduced decode may round one side.
        canvas.Scale(
            (float)(width / (swapped ? raw.Height : raw.Width)),
            (float)(height / (swapped ? raw.Width : raw.Height))
        );
        canvas.Concat(RasterCodec.UprightMatrix(probe.Origin, raw.Width, raw.Height));
        canvas.DrawBitmap(raw, 0, 0, new SKSamplingOptions(SKFilterMode.Linear, SKMipmapMode.Linear));
        canvas.Flush();
    }

    private static SKSizeI Upright(RasterCodec.Probe probe) =>
        RasterCodec.Swaps(probe.Origin) ? new(probe.Height, probe.Width) : new(probe.Width, probe.Height);

    // JPEG decodes at eighths of its size, which skips most of the work for a photo.
    private static SKBitmap Decode(SKCodec codec, RasterCodec.Probe probe, double scale)
    {
        var size = new SKSizeI(probe.Width, probe.Height);
        var eighths = (int)Math.Ceiling(8 * scale);
        if (eighths < 8 && codec.EncodedFormat == SKEncodedImageFormat.Jpeg)
            size = codec.GetScaledDimensions(eighths / 8f);
        var bitmap = new SKBitmap(
            new SKImageInfo(size.Width, size.Height, SKColorType.Rgba8888, SKAlphaType.Premul)
        );
        try
        {
            RasterCodec.ReadPixels(codec, bitmap);
            return bitmap;
        }
        catch
        {
            bitmap.Dispose();
            throw;
        }
    }
}
