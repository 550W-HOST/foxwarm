using System.Runtime.InteropServices;
using SkiaSharp;

namespace Foxwarm.Images;

internal static class RasterCodec
{
    internal sealed record Probe(int Width, int Height, string MimeType, SKEncodedOrigin Origin);

    internal sealed record Variant(
        byte[] Bytes,
        string MimeType,
        int? Width = null,
        int? Height = null
    );

    internal static bool IsSafeRaster(string mime) =>
        mime is "image/png" or "image/jpeg" or "image/webp" or "image/gif";

    internal static bool IsHeif(string mime) => mime is "image/heic" or "image/heif";

    private static string MimeOf(SKCodec codec) =>
        codec.EncodedFormat switch
        {
            SKEncodedImageFormat.Png => "image/png",
            SKEncodedImageFormat.Jpeg => "image/jpeg",
            SKEncodedImageFormat.Webp => "image/webp",
            SKEncodedImageFormat.Gif => "image/gif",
            _ => "application/octet-stream",
        };

    internal const string DamagedMessage = "Image pixel decoding failed.";

    // The complete first frame, or an error that tells a damaged image from a failed attempt.
    internal static void ReadPixels(SKCodec codec, SKBitmap bitmap)
    {
        var result =
            bitmap.GetPixels() == IntPtr.Zero
                ? SKCodecResult.InternalError
                : codec.GetPixels(bitmap.Info, bitmap.GetPixels(), new SKCodecOptions(0));
        if (result is SKCodecResult.IncompleteInput or SKCodecResult.ErrorInInput or SKCodecResult.InvalidInput)
            throw new ImageInputException(DamagedMessage) { Damaged = true };
        if (result != SKCodecResult.Success)
            throw new ImageInputException("Image pixel allocation failed.");
    }

    internal static string? Identify(SKCodec? codec)
    {
        if (codec is null)
            return null;
        ValidatePixels(codec.Info.Width, codec.Info.Height);
        var mime = MimeOf(codec);
        return IsSafeRaster(mime) ? mime : null;
    }

    internal static string? IdentifyFile(string path)
    {
        try
        {
            using var input = new SKFileStream(path);
            using var codec = SKCodec.Create(input);
            return Identify(codec);
        }
        catch
        {
            return null;
        }
    }

    internal static Probe Inspect(byte[] bytes, string declaredMime, bool enforcePixelLimit = true)
    {
        using var data = SKData.CreateCopy(bytes);
        using var codec =
            SKCodec.Create(data) ?? throw new ImageInputException("Image raster is invalid.") { InvalidRaster = true };
        var mime = MimeOf(codec);
        if (mime != declaredMime)
            throw new ImageInputException("Image bytes do not match the declared MIME type.") { InvalidRaster = true };
        if (enforcePixelLimit)
            ValidatePixels(codec.Info.Width, codec.Info.Height);
        else if (codec.Info.Width <= 0 || codec.Info.Height <= 0)
            throw new ImageInputException("Image has invalid dimensions.") { InvalidRaster = true };
        return new(codec.Info.Width, codec.Info.Height, mime, codec.EncodedOrigin);
    }

    internal static void ValidatePixels(int width, int height)
    {
        if (width <= 0 || height <= 0 || (long)width * height > HeifDecoder.MaxPixels)
            throw new ImageInputException(
                "Image exceeds the 64-megapixel limit or has invalid dimensions."
            );
    }

    internal static Variant Optimize(byte[] bytes, string mime, string outputFormat)
    {
        if (outputFormat is not ("webp" or "jpeg"))
            throw new ImageInputException("Invalid provider image output format.");
        if (!IsSafeRaster(mime) && !IsHeif(mime))
            return new(bytes, mime);
        var heif = IsHeif(mime);
        var gif = mime == "image/gif";
        var compatibility = outputFormat == "jpeg" && mime == "image/webp";
        SKBitmap bitmap;
        Probe? sourceProbe = null;
        if (heif)
        {
            var decoded = HeifDecoder.DecodeImage(bytes);
            bitmap = new SKBitmap(
                new SKImageInfo(
                    decoded.Width,
                    decoded.Height,
                    SKColorType.Rgba8888,
                    SKAlphaType.Unpremul
                )
            );
            if (bitmap.GetPixels() == IntPtr.Zero)
            {
                bitmap.Dispose();
                throw new ImageInputException("Image pixel allocation failed.");
            }
            Marshal.Copy(decoded.Rgba, 0, bitmap.GetPixels(), decoded.Rgba.Length);
        }
        else
        {
            var probe = sourceProbe = Inspect(bytes, mime);
            var swapped = Swaps(probe.Origin);
            var width = swapped ? probe.Height : probe.Width;
            var height = swapped ? probe.Width : probe.Height;
            var pixels = (long)width * height;
            var scale = Math.Min(
                1,
                Math.Min(2560d / Math.Max(width, height), Math.Sqrt(4d * 1024 * 1024 / pixels))
            );
            var threshold = Math.Min(256 * 1024, 32 * 1024 + 0.1 * pixels);
            var unchanged = !gif && scale >= 1 && !compatibility && bytes.Length <= threshold;
            // Providers show the readable part of a JPEG that was cut short, but refuse the whole
            // request for a damaged PNG or WebP, so those are decoded even when sent unchanged.
            if (unchanged && mime == "image/jpeg")
                return new(bytes, mime, probe.Width, probe.Height);
            using var data = SKData.CreateCopy(bytes);
            using var codec = SKCodec.Create(data)!;
            using var raw = new SKBitmap(
                new SKImageInfo(probe.Width, probe.Height, SKColorType.Rgba8888, SKAlphaType.Premul)
            );
            ReadPixels(codec, raw);
            if (unchanged)
                return new(bytes, mime, probe.Width, probe.Height);
            bitmap = Orient(raw, probe.Origin);
        }
        using (bitmap)
        {
            var pixels = (long)bitmap.Width * bitmap.Height;
            var scale = Math.Min(
                1,
                Math.Min(
                    2560d / Math.Max(bitmap.Width, bitmap.Height),
                    Math.Sqrt(4d * 1024 * 1024 / pixels)
                )
            );
            using var resized =
                scale < 1
                    ? bitmap.Resize(
                        new SKImageInfo(
                            Math.Max(1, (int)Math.Floor(bitmap.Width * scale)),
                            Math.Max(1, (int)Math.Floor(bitmap.Height * scale)),
                            SKColorType.Rgba8888,
                            SKAlphaType.Premul
                        ),
                        new SKSamplingOptions(SKFilterMode.Linear)
                    )
                    : null;
            var target = resized ?? bitmap;
            var transparent = false;
            if (outputFormat == "jpeg")
                for (var y = 0; y < target.Height && !transparent; y++)
                for (var x = 0; x < target.Width; x++)
                    if (target.GetPixel(x, y).Alpha != 255)
                    {
                        transparent = true;
                        break;
                    }
            var resultMime =
                outputFormat == "webp" ? "image/webp"
                : transparent ? "image/png"
                : "image/jpeg";
            var format =
                resultMime == "image/webp" ? SKEncodedImageFormat.Webp
                : resultMime == "image/png" ? SKEncodedImageFormat.Png
                : SKEncodedImageFormat.Jpeg;
            using var image = SKImage.FromBitmap(target);
            using var encoded =
                image.Encode(format, 75)
                ?? throw new ImageInputException("Provider image encoding failed.");
            var result = encoded.ToArray();
            if (!heif && !gif && scale >= 1 && !compatibility && result.Length >= bytes.Length)
                return new(bytes, mime, sourceProbe!.Width, sourceProbe.Height);
            return new(result, resultMime, target.Width, target.Height);
        }
    }

    internal static bool Swaps(SKEncodedOrigin origin) =>
        origin
            is SKEncodedOrigin.LeftTop
                or SKEncodedOrigin.RightTop
                or SKEncodedOrigin.RightBottom
                or SKEncodedOrigin.LeftBottom;

    // Maps the stored pixels of a width x height bitmap to where they belong in the upright image.
    internal static SKMatrix UprightMatrix(SKEncodedOrigin origin, int w, int h) =>
        origin switch
        {
            SKEncodedOrigin.TopRight => new SKMatrix(-1, 0, w, 0, 1, 0, 0, 0, 1),
            SKEncodedOrigin.BottomRight => new SKMatrix(-1, 0, w, 0, -1, h, 0, 0, 1),
            SKEncodedOrigin.BottomLeft => new SKMatrix(1, 0, 0, 0, -1, h, 0, 0, 1),
            SKEncodedOrigin.LeftTop => new SKMatrix(0, 1, 0, 1, 0, 0, 0, 0, 1),
            SKEncodedOrigin.RightTop => new SKMatrix(0, -1, h, 1, 0, 0, 0, 0, 1),
            SKEncodedOrigin.RightBottom => new SKMatrix(0, -1, h, -1, 0, w, 0, 0, 1),
            SKEncodedOrigin.LeftBottom => new SKMatrix(0, 1, 0, -1, 0, w, 0, 0, 1),
            _ => SKMatrix.Identity,
        };

    private static SKBitmap Orient(SKBitmap raw, SKEncodedOrigin origin)
    {
        var swap = Swaps(origin);
        var result = new SKBitmap(
            swap ? raw.Height : raw.Width,
            swap ? raw.Width : raw.Height,
            SKColorType.Rgba8888,
            SKAlphaType.Premul
        );
        using var canvas = new SKCanvas(result);
        canvas.SetMatrix(UprightMatrix(origin, raw.Width, raw.Height));
        canvas.DrawBitmap(raw, 0, 0, new SKSamplingOptions(SKFilterMode.Nearest));
        canvas.Flush();
        return result;
    }
}
