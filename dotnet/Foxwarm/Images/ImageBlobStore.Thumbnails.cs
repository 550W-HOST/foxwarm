using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Text.Json.Nodes;

namespace Foxwarm.Images;

internal sealed partial class ImageBlobStore
{
    // Part of the cache directory and of the entity tag. The browser sends its own copy of this
    // number in the URL (THUMBNAIL_VERSION in imageThumbnail.ts), so its long-lived HTTP cache
    // drops old thumbnails too. Change both.
    internal const int ThumbnailVersion = 1;

    // An original this small is its own thumbnail. GIF and WebP always convert: either can be
    // animated, and a thumbnail shows the first frame.
    internal const int SmallImageBytes = 40 * 1024;
    internal const long ThumbnailCacheBytes = 256L * 1024 * 1024;

    /// <summary>
    /// <paramref name="Settled"/>: later requests get the same bytes. <paramref name="Broken"/>: the
    /// original has no complete picture; its bytes are still returned.
    /// </summary>
    internal sealed record Thumbnail(byte[] Bytes, string MimeType, bool Settled, bool Broken = false);

    private readonly ConcurrentDictionary<string, Lazy<Task<Thumbnail>>> thumbnails = new();

    // A Session full of images asks for all of them at once. Originals are read inside the gate,
    // so waiting requests hold no image. An isolated decoder takes one job per tenant and refuses
    // work beyond its waiting budget: one at a time leaves that budget to model requests.
    private readonly SemaphoreSlim thumbnailGate = new((decoder ?? TenantImageDecoder.Local).Isolated ? 1 : 2);

    private string ThumbnailRoot => Path.Combine(DataRoot, "state", "image-thumbnail-cache");

    internal string ThumbnailPath(string id) =>
        Path.Combine(ThumbnailRoot, "v" + ThumbnailVersion, RequireId(id)[..2], id + ".webp");

    internal static string ThumbnailTag(string id) => $"\"{id[..64]}-t{ThumbnailVersion}\"";

    /// <summary>
    /// The display-size version of a stored raster image, from the local cache or made now, once
    /// for concurrent requests. Falls back to the original when it can't be made. The caller has
    /// authorized the blob and checked that it exists.
    /// </summary>
    internal async Task<Thumbnail> ThumbnailAsync(string id, CancellationToken token)
    {
        var path = ThumbnailPath(id);
        if (await CachedThumbnailAsync(path, token) is { } cached)
            return new(cached, "image/webp", true);
        var operation = thumbnails.GetOrAdd(id, _ => new(() => CreateThumbnailAsync(id, path)));
        var task = operation.Value;
        _ = task.ContinueWith(
            _ => thumbnails.TryRemove(new(id, operation)),
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default
        );
        // A reader that leaves doesn't stop the work: others may be waiting for it.
        return await task.WaitAsync(token);
    }

    private async Task<Thumbnail> CreateThumbnailAsync(string id, string path)
    {
        var mime = SafeMime(id)!;
        await thumbnailGate.WaitAsync();
        try
        {
            // Another request may have finished it since this one looked.
            if (await CachedThumbnailAsync(path, CancellationToken.None) is { } cached)
                return new(cached, "image/webp", true);
            var original = await ReadAsync(new JsonObject { ["blobId"] = id });
            if (original.Length <= SmallImageBytes && mime is "image/png" or "image/jpeg")
                return new(original, mime, true);
            RasterCodec.Variant variant;
            try
            {
                variant = await Decoder.ThumbnailAsync(original, mime);
            }
            catch (ImageInputException error)
            {
                // Oversized, or the decoder is busy or failed: the next request tries again.
                return new(original, mime, false, error.InvalidRaster || error.Message == RasterThumbnail.Undecodable);
            }
            await SaveThumbnailAsync(path, variant.Bytes);
            return new(variant.Bytes, variant.MimeType, true);
        }
        finally
        {
            thumbnailGate.Release();
        }
    }

    private static async Task<byte[]?> CachedThumbnailAsync(string path, CancellationToken token)
    {
        try
        {
            var bytes = await File.ReadAllBytesAsync(path, token);
            // A write cut short by a crash leaves a file whose RIFF length doesn't match.
            if (
                bytes.Length < 12
                || !bytes.AsSpan(0, 4).SequenceEqual("RIFF"u8)
                || BinaryPrimitives.ReadUInt32LittleEndian(bytes.AsSpan(4)) + 8L != bytes.Length
            )
                return null;
            // Trimming removes the oldest files first; keep those still in use.
            if (DateTime.UtcNow - File.GetLastWriteTimeUtc(path) > TimeSpan.FromDays(1))
                File.SetLastWriteTimeUtc(path, DateTime.UtcNow);
            return bytes;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private async Task SaveThumbnailAsync(string path, byte[] bytes)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await File.WriteAllBytesAsync(temp, bytes);
            File.Move(temp, path, true);
            TrimDerivedCache(ThumbnailRoot, "*.webp", ThumbnailCacheBytes);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            try
            {
                File.Delete(temp);
            }
            catch (Exception cleanup) when (cleanup is IOException or UnauthorizedAccessException) { }
        }
    }
}
