using System.Net;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Storage;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed class ImageThumbnailTests
{
    // Counts reads of originals: one per generated thumbnail.
    private sealed class CountingBlobs(string root) : IBlobStore
    {
        private readonly ImageBlobFiles files = new(root);
        internal int Reads;

        public bool Exists(string key) => files.Exists(key);

        public Task<bool> CreateAsync(string key, ReadOnlyMemory<byte> content, bool keepExisting, CancellationToken token) =>
            files.CreateAsync(key, content, keepExisting, token);

        public async Task<byte[]> ReadAllAsync(string key, CancellationToken token)
        {
            Interlocked.Increment(ref Reads);
            await Task.Delay(50, token);
            return await files.ReadAllAsync(key, token);
        }

        public Stream OpenRead(string key) => files.OpenRead(key);

        public Task<byte[]> ReadRangeAsync(string key, long offset, int count, CancellationToken token) =>
            files.ReadRangeAsync(key, offset, count, token);

        public IReadOnlyList<string> List(string prefix) => files.List(prefix);

        public string? LocalPath(string key) => files.LocalPath(key);
    }

    /// <summary>A picture that doesn't compress to the size of an icon.</summary>
    internal static byte[] Noise(int width, int height, SKEncodedImageFormat format = SKEncodedImageFormat.Png)
    {
        using var bitmap = new SKBitmap(width, height, SKColorType.Rgba8888, SKAlphaType.Opaque);
        new Random(width * 31 + height).NextBytes(bitmap.GetPixelSpan());
        using var image = SKImage.FromBitmap(bitmap);
        using var encoded = image.Encode(format, 90)!;
        return encoded.ToArray();
    }

    private static async Task<string> Put(ImageBlobStore store, byte[] bytes, string mime) =>
        (await store.PutAsync(bytes, mime, "image"))["blobId"]!.ToString();

    [Theory]
    [InlineData(1600, 900, 640, 360)]
    [InlineData(300, 200, 300, 200)]
    [InlineData(800, 1900, 269, 640)]
    [InlineData(600, 6000, 427, 640)]
    [InlineData(6000, 600, 640, 213)]
    [InlineData(100, 6400, 100, 150)]
    public void Fits_one_size_without_enlarging_and_keeps_the_start_of_extreme_shapes(int width, int height, int expectedWidth, int expectedHeight)
    {
        foreach (var (format, mime) in new[] { (SKEncodedImageFormat.Png, "image/png"), (SKEncodedImageFormat.Jpeg, "image/jpeg") })
        {
            var result = RasterThumbnail.Create(Noise(width, height, format), mime);
            var probe = RasterCodec.Inspect(result.Bytes, "image/webp");
            Assert.Equal((expectedWidth, expectedHeight), (probe.Width, probe.Height));
        }
    }

    [Fact]
    public void A_tall_image_keeps_its_top()
    {
        using var bitmap = new SKBitmap(400, 4000, SKColorType.Rgba8888, SKAlphaType.Opaque);
        bitmap.Erase(SKColors.Blue);
        using (var canvas = new SKCanvas(bitmap))
            canvas.DrawRect(0, 0, 400, 600, new SKPaint { Color = SKColors.Red });
        using var image = SKImage.FromBitmap(bitmap);
        var result = RasterThumbnail.Create(image.Encode(SKEncodedImageFormat.Png, 90).ToArray(), "image/png");
        using var pixels = SKBitmap.Decode(result.Bytes);
        Assert.Equal((400, 600), (pixels.Width, pixels.Height));
        foreach (var y in new[] { 5, 590 })
            Assert.InRange(pixels.GetPixel(200, y).Red, 200, 255);
    }

    [Fact]
    public void Turns_a_rotated_photo_upright()
    {
        var photo = Noise(1280, 640, SKEncodedImageFormat.Jpeg);
        // An Exif segment after the start marker: big-endian TIFF with Orientation = 6.
        byte[] exif =
        [
            0xFF, 0xE1, 0x00, 0x22, .. "Exif\0\0MM\0*"u8, 0, 0, 0, 8, 0, 1,
            0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0,
        ];
        var result = RasterThumbnail.Create([.. photo.AsSpan(0, 2), .. exif, .. photo.AsSpan(2)], "image/jpeg");
        Assert.Equal((320, 640), (result.Width!.Value, result.Height!.Value));
    }

    [Fact]
    public async Task Shows_the_first_frame_of_an_animation()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        byte[] Frame(byte color) => [0x21, 0xF9, 4, 0, 10, 0, 0, 0, 0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, color, 1, 0];
        // Black, then white.
        byte[] gif = [.. "GIF89a"u8, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, .. Frame(0x44), .. Frame(0x4C), 0x3B];
        using (var source = SKCodec.Create(SKData.CreateCopy(gif)))
            Assert.Equal(2, source.FrameCount);
        var thumbnail = await store.ThumbnailAsync(await Put(store, gif, "image/gif"), default);
        Assert.Equal("image/webp", thumbnail.MimeType);
        using var still = SKCodec.Create(SKData.CreateCopy(thumbnail.Bytes));
        Assert.InRange(still.FrameCount, 0, 1);
        using var pixels = SKBitmap.Decode(thumbnail.Bytes);
        Assert.InRange(pixels.GetPixel(0, 0).Red, 0, 16);
    }

    [Fact]
    public async Task Concurrent_requests_make_one_thumbnail_and_later_ones_read_the_cache()
    {
        using var temp = new TempDirectory();
        var blobs = new CountingBlobs(temp.Path);
        var store = new ImageBlobStore(temp.Path, blobs);
        var original = Noise(1200, 800);
        var id = await Put(store, original, "image/png");
        using var gone = new CancellationTokenSource();
        var leaving = store.ThumbnailAsync(id, gone.Token);
        var waiting = Enumerable.Range(0, 20).Select(_ => store.ThumbnailAsync(id, default)).ToArray();
        gone.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => leaving);
        var results = await Task.WhenAll(waiting);
        Assert.Equal(1, blobs.Reads);
        Assert.All(results, result => Assert.Equal(results[0].Bytes, result.Bytes));
        Assert.True(results[0].Bytes.Length < original.Length);

        await store.ThumbnailAsync(id, default);
        Assert.Equal(1, blobs.Reads);
        // Disposable: gone or damaged, it is made again.
        File.Delete(store.ThumbnailPath(id));
        await store.ThumbnailAsync(id, default);
        await File.WriteAllBytesAsync(store.ThumbnailPath(id), results[0].Bytes[..100]);
        Assert.Equal(results[0].Bytes, (await store.ThumbnailAsync(id, default)).Bytes);
        Assert.Equal(3, blobs.Reads);
        Assert.Equal(original, await store.ReadAsync(new JsonObject { ["blobId"] = id }));
    }

    [Fact]
    public async Task Small_images_stand_for_themselves_and_broken_ones_fall_back_to_the_original()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var small = ImageCodecTests.Raster(SKEncodedImageFormat.Png, 900, 700);
        Assert.True(small.Length <= ImageBlobStore.SmallImageBytes);
        var smallId = await Put(store, small, "image/png");
        var own = await store.ThumbnailAsync(smallId, default);
        Assert.Equal(small, own.Bytes);
        Assert.Equal(("image/png", true, false), (own.MimeType, own.Settled, own.Broken));
        Assert.False(File.Exists(store.ThumbnailPath(smallId)));

        // The header is right and the pixels are missing.
        var broken = Noise(1200, 800)[..60_000];
        var brokenId = Convert.ToHexStringLower(SHA256.HashData(broken)) + ".png";
        await store.Blobs.CreateAsync(brokenId, broken, true, default);
        var fallback = await store.ThumbnailAsync(brokenId, default);
        Assert.Equal(broken, fallback.Bytes);
        Assert.Equal(("image/png", false, true), (fallback.MimeType, fallback.Settled, fallback.Broken));
        Assert.False(File.Exists(store.ThumbnailPath(brokenId)));
    }

    [Fact]
    public void The_cache_drops_its_oldest_files_above_the_limit()
    {
        using var temp = new TempDirectory();
        var directory = Directory.CreateDirectory(Path.Combine(temp.Path, "v1", "aa")).FullName;
        for (var i = 0; i < 10; i++)
        {
            var file = Path.Combine(directory, i + ".webp");
            File.WriteAllBytes(file, new byte[100]);
            File.SetLastWriteTimeUtc(file, DateTime.UtcNow.AddDays(i - 20));
        }
        ImageBlobStore.TrimDerivedCache(temp.Path, "*.webp", 1000);
        Assert.Equal(10, Directory.GetFiles(directory).Length);
        File.Delete(Path.Combine(temp.Path, "cleanup.lock"));
        ImageBlobStore.TrimDerivedCache(temp.Path, "*.webp", 800);
        Assert.Equal(["4.webp", "5.webp", "6.webp", "7.webp", "8.webp", "9.webp"], Directory.GetFiles(directory).Select(Path.GetFileName).Order());
    }

    [Fact]
    public async Task Both_blob_routes_serve_long_lived_thumbnails_beside_the_unchanged_original()
    {
        await using var f = await WebUiDownloadTests.Fixture.Create();
        var original = Noise(1000, 500);
        var id = await Put(f.Manager.Images, original, "image/png");
        foreach (var route in new[] { "api/blobs/" + id, "api/sessions/chat/blobs/" + id })
        {
            using var response = await f.Admin.GetAsync(route + "?thumb=1");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("image/webp", response.Content.Headers.ContentType!.MediaType);
            Assert.Contains("immutable", response.Headers.CacheControl!.ToString());
            Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
            Assert.Equal(640, RasterCodec.Inspect(await response.Content.ReadAsByteArrayAsync(), "image/webp").Width);
            using var again = new HttpRequestMessage(HttpMethod.Get, route + "?thumb=1");
            again.Headers.IfNoneMatch.Add(response.Headers.ETag!);
            using var unchanged = await f.Admin.SendAsync(again);
            Assert.Equal(HttpStatusCode.NotModified, unchanged.StatusCode);
            Assert.Equal(original, await f.Admin.GetByteArrayAsync(route));
            using var anonymous = await f.Native.GetAsync(route + "?thumb=1");
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        }
        using var missing = await f.Admin.GetAsync("api/blobs/" + new string('a', 64) + ".png?thumb=1");
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
    }
}
