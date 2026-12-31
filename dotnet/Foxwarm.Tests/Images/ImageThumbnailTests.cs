using System.Net;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Storage;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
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

    /// <summary>The JPEG with an Exif segment that says how to turn it.</summary>
    private static byte[] Turned(byte[] photo, byte orientation) =>
    [
        .. photo.AsSpan(0, 2),
        // After the start marker: a big-endian TIFF with the Orientation tag alone.
        0xFF, 0xE1, 0x00, 0x22, .. "Exif\0\0MM\0*"u8, 0, 0, 0, 8, 0, 1,
        0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0,
        .. photo.AsSpan(2),
    ];

    private static byte[] Drawn(int width, int height, SKEncodedImageFormat format, Action<SKCanvas> draw)
    {
        using var bitmap = new SKBitmap(width, height, SKColorType.Rgba8888, SKAlphaType.Premul);
        using (var canvas = new SKCanvas(bitmap))
            draw(canvas);
        using var image = SKImage.FromBitmap(bitmap);
        using var encoded = image.Encode(format, 95)!;
        return encoded.ToArray();
    }

    // R G over B W as stored; the letters are the upright picture's corners, row by row.
    [Theory]
    [InlineData(1, "RGBW")]
    [InlineData(2, "GRWB")]
    [InlineData(3, "WBGR")]
    [InlineData(4, "BWRG")]
    [InlineData(5, "RBGW")]
    [InlineData(6, "BRWG")]
    [InlineData(7, "WGBR")]
    [InlineData(8, "GWRB")]
    public void Turns_a_photo_upright(byte orientation, string corners)
    {
        foreach (var (width, height) in new[] { (1280, 640), (320, 160) })
        {
            var photo = Drawn(width, height, SKEncodedImageFormat.Jpeg, canvas =>
            {
                SKColor[] colors = [SKColors.Red, SKColors.Lime, SKColors.Blue, SKColors.White];
                for (var i = 0; i < 4; i++)
                    canvas.DrawRect(i % 2 * width / 2, i / 2 * height / 2, width / 2, height / 2, new SKPaint { Color = colors[i] });
            });
            var result = RasterThumbnail.Create(Turned(photo, orientation), "image/jpeg");
            var (longSide, shortSide) = (Math.Min(width, 640), Math.Min(height, 320));
            Assert.Equal(orientation < 5 ? (longSide, shortSide) : (shortSide, longSide), (result.Width!.Value, result.Height!.Value));
            using var pixels = SKBitmap.Decode(result.Bytes);
            Assert.Equal(corners, string.Concat(new[] { (1, 1), (3, 1), (1, 3), (3, 3) }.Select(at =>
            {
                var color = pixels.GetPixel(pixels.Width * at.Item1 / 4, pixels.Height * at.Item2 / 4);
                return color.Red > 200 && color.Green > 200 ? 'W' : color.Red > 200 ? 'R' : color.Green > 200 ? 'G' : 'B';
            })));
        }
    }

    // A tall photo stored lying down: the reduced decode has to be chosen for the part that shows.
    [Fact]
    public void A_turned_tall_photo_keeps_its_top_and_its_detail()
    {
        // Stored 1800x600, shown 600x1800. Its top is the stored left end: fine lines, 4 pixels each.
        var photo = Drawn(1800, 600, SKEncodedImageFormat.Jpeg, canvas =>
        {
            canvas.Clear(SKColors.Red);
            for (var y = 0; y < 600; y += 8)
            {
                canvas.DrawRect(0, y, 900, 4, new SKPaint { Color = SKColors.Black });
                canvas.DrawRect(0, y + 4, 900, 4, new SKPaint { Color = SKColors.White });
            }
        });
        var result = RasterThumbnail.Create(Turned(photo, 8), "image/jpeg");
        Assert.Equal((427, 640), (result.Width!.Value, result.Height!.Value));
        // Orientation 8 puts the stored right end on top.
        using (var pixels = SKBitmap.Decode(result.Bytes))
            Assert.InRange(pixels.GetPixel(200, 100).Red, 200, 255);
        result = RasterThumbnail.Create(Turned(photo, 6), "image/jpeg");
        using (var pixels = SKBitmap.Decode(result.Bytes))
        {
            var row = Enumerable.Range(20, 380).Select(x => (int)pixels.GetPixel(x, 300).Green).Order().ToArray();
            Assert.True(row[^40] - row[40] > 120, $"contrast {row[40]}..{row[^40]}");
        }
    }

    [Fact]
    public void Transparency_and_a_large_image_without_rotation_are_kept()
    {
        var bytes = Drawn(4200, 4200, SKEncodedImageFormat.Png, canvas => canvas.Clear(new SKColor(200, 30, 30, 128)));
        using var pixels = SKBitmap.Decode(RasterThumbnail.Create(bytes, "image/png").Bytes);
        Assert.Equal((640, 640), (pixels.Width, pixels.Height));
        foreach (var at in new[] { 0, 320, 639 })
            Assert.Equal(128, pixels.GetPixel(at, at).Alpha);
    }

    [Fact]
    public async Task A_new_reference_says_when_the_image_is_shown_turned()
    {
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var photo = Noise(300, 100, SKEncodedImageFormat.Jpeg);
        foreach (byte orientation in new byte[] { 1, 3, 6 })
        {
            var reference = await store.PutAsync(Turned(photo, orientation), "image/jpeg", "photo");
            // The size stays the file's, which cropping works in.
            Assert.Equal((300, 100), ((int)reference["width"]!, (int)reference["height"]!));
            Assert.Equal(orientation == 6, reference["turned"] is not null);
            var sent = ImageTransport.Project(new JsonObject { ["inlineDataRef"] = reference })!["inlineDataRef"]!;
            Assert.Equal(orientation == 6, sent["turned"] is not null);
        }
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

    [Fact]
    public async Task An_unchanged_thumbnail_needs_access_like_the_original()
    {
        var current = true;
        await using var f = await WebUiDownloadTests.Fixture.Create(fixture =>
        {
            var access = new Foxwarm.Channels.WebUi.WebUiAccess(new Foxwarm.Sessions.SessionRuntime(fixture.Manager), new(new JsonObject()));
            // The request was admitted; what it may see is looked up again before the answer.
            fixture.Server.App.Use((HttpContext context, RequestDelegate next) =>
            {
                access.Scope(context, new("identity", "alice", "scoped", ["chat"]), "", false, () => current);
                return next(context);
            });
        });
        var route = "api/blobs/" + await Put(f.Manager.Images, Noise(1000, 500), "image/png") + "?thumb=1";
        using var first = await f.Admin.GetAsync(route);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        async Task<HttpStatusCode> Again()
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, route);
            request.Headers.IfNoneMatch.Add(first.Headers.ETag!);
            using var response = await f.Admin.SendAsync(request);
            return response.StatusCode;
        }
        Assert.Equal(HttpStatusCode.NotModified, await Again());
        current = false;
        Assert.Equal(HttpStatusCode.Forbidden, await Again());
    }
}
