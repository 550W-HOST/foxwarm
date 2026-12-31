namespace Foxwarm.Images;

// All image stores of a hosted tenant, including independent Session authority stores, carry
// its immutable database ID. The worker receives neither that ID nor any store or scratch path.
internal sealed class TenantImageDecoder(
    int? tenant,
    ImageDecoderProcess worker,
    DecoderAdmission admission
)
{
    private static readonly DecoderAdmission Admission = new();
    private static readonly ImageDecoderProcess Worker = new(
        Path.Combine(AppContext.BaseDirectory, "Foxwarm.ImageDecoder"),
        line => MainLog.Diagnostic(line, failure: true)
    );
    internal static TenantImageDecoder Local { get; } = new(null, Worker, Admission);

    internal static TenantImageDecoder ForTenant(int id) => new(id, Worker, Admission);

    private async Task<ImageDecoderProcess.Result> Run(
        DecodeOperation op,
        byte[] bytes,
        string mime,
        CancellationToken token,
        bool flag = false,
        int x = 0,
        int y = 0,
        int width = 0,
        int height = 0,
        long otherRetainedBytes = 0
    )
    {
        using var slot = await admission.EnterAsync(
            tenant!.Value,
            bytes.LongLength + otherRetainedBytes,
            token
        );
        return await worker.RunAsync(op, bytes, mime, flag, x, y, width, height, token);
    }

    internal async Task<RasterCodec.Probe> InspectAsync(
        byte[] bytes,
        string mime,
        bool limit,
        CancellationToken token,
        long otherRetainedBytes = 0
    )
    {
        if (tenant is null)
        {
            if (!RasterCodec.IsHeif(mime))
                return RasterCodec.Inspect(bytes, mime, limit);
            var (w, h) = HeifDecoder.Inspect(bytes);
            if (limit)
                RasterCodec.ValidatePixels(w, h);
            return new(w, h, mime, default);
        }
        var r = await Run(
            DecodeOperation.Probe,
            bytes,
            mime,
            token,
            limit,
            otherRetainedBytes: otherRetainedBytes
        );
        return new(r.Width, r.Height, r.Mime, r.Origin);
    }

    internal async Task RequireHeifAsync(int retainedBytes, CancellationToken token)
    {
        if (tenant is not null)
            await Run(
                DecodeOperation.RequireHeif,
                [],
                "image/heif",
                token,
                otherRetainedBytes: retainedBytes
            );
        else
            HeifDecoder.RequirePrerequisite();
    }

    internal async Task ValidateHeifAsync(byte[] bytes, CancellationToken token)
    {
        if (tenant is not null)
            await Run(DecodeOperation.ValidateHeif, bytes, "image/heif", token);
        else
            _ = HeifDecoder.DecodeImage(bytes);
    }

    internal async Task<RasterCodec.Variant> OptimizeAsync(byte[] bytes, string mime, string format)
    {
        if (tenant is null)
            return RasterCodec.Optimize(bytes, mime, format);
        if (format is not ("webp" or "jpeg"))
            throw new ImageInputException("Invalid provider image output format.");
        var r = await Run(
            DecodeOperation.Optimize,
            bytes,
            mime,
            CancellationToken.None,
            format == "jpeg"
        );
        return new(r.Bytes, r.Mime, r.Width, r.Height);
    }

    /// <summary>Whether decoding leaves this process, one at a time for the tenant.</summary>
    internal bool Isolated => tenant is not null;

    // At the pixel limit one image decodes to 256 MiB, so a process makes thumbnails of large
    // ones one at a time. An isolated decoder has its own memory limit and takes one per tenant.
    private const long LargeThumbnailPixels = 16L * 1024 * 1024;
    private static readonly SemaphoreSlim LargeThumbnail = new(1);

    internal async Task<RasterCodec.Variant> ThumbnailAsync(byte[] bytes, string mime)
    {
        if (tenant is null)
        {
            var probe = RasterCodec.Inspect(bytes, mime);
            if ((long)probe.Width * probe.Height <= LargeThumbnailPixels)
                return await Task.Run(() => RasterThumbnail.Create(bytes, mime));
            await LargeThumbnail.WaitAsync();
            try
            {
                return await Task.Run(() => RasterThumbnail.Create(bytes, mime));
            }
            finally
            {
                LargeThumbnail.Release();
            }
        }
        var r = await Run(DecodeOperation.Thumbnail, bytes, mime, CancellationToken.None);
        return new(r.Bytes, r.Mime, r.Width, r.Height);
    }

    internal async Task<RasterCodec.Variant> CropAsync(
        byte[] bytes,
        string mime,
        int x,
        int y,
        int width,
        int height,
        CancellationToken token
    )
    {
        if (!RasterCodec.IsHeif(mime) && !RasterCodec.IsSafeRaster(mime))
            throw new InvalidDataException(
                "image_crop supports PNG, JPEG, WebP, and HEIF images on this host."
            );
        if (tenant is null)
        {
            try
            {
                return RasterCrop.Crop(bytes, mime, x, y, width, height);
            }
            catch (RasterCrop.Outside bounds)
            {
                throw bounds.ForRectangle(x, y, width, height);
            }
        }
        var r = await Run(
            DecodeOperation.Crop,
            bytes,
            mime,
            token,
            x: x,
            y: y,
            width: width,
            height: height
        );
        return new(r.Bytes, r.Mime, r.Width, r.Height);
    }

    internal bool NeedsStagedProbe(string mime) =>
        tenant is not null && ImageInputPolicy.IsProviderImage(mime);

    // The queued request holds only the open, authorized staging stream. Charge its encoded
    // length while it waits; allocate once, after admission, and probe in that same slot.
    internal async Task<(byte[] Bytes, bool IsImage)> ProbeStagedAsync(
        Stream source,
        int length,
        string mime,
        CancellationToken token
    )
    {
        using var slot = await admission.EnterAsync(tenant!.Value, length, token);
        var bytes = new byte[length];
        await source.ReadExactlyAsync(bytes, token);
        if (source.Length != length)
            throw new ImageProcessingException();
        try
        {
            var probe = await worker.RunAsync(DecodeOperation.Probe, bytes, mime, token: token);
            return (bytes, (long)probe.Width * probe.Height <= HeifDecoder.MaxPixels);
        }
        catch (ImageInputException error) when (error is not ImageProcessingException)
        {
            // Same malformed-metadata handling as ordinary upload preflight: let canonical
            // ingress deliver its existing error/format semantics.
            return (bytes, true);
        }
    }

    internal async Task<string?> IdentifyFileAsync(string path, CancellationToken token)
    {
        if (tenant is null)
            return RasterCodec.IdentifyFile(path);
        try
        {
            // QQ already checks its 20 MiB media limit. Bound the opened file too if the source
            // is replaced or grows between that check and probing. No path goes to the codec.
            await using var file = File.OpenRead(path);
            long length = file.Length;
            if (length > DecoderProtocol.MaxBytes)
                return null;
            // Wait before buffering the spool, so a backlog of QQ probes cannot retain a
            // separate media-sized array for every waiting request.
            using var slot = await admission.EnterAsync(tenant.Value, length, token);
            var bytes = new byte[(int)length];
            await file.ReadExactlyAsync(bytes, token);
            var r = await worker.RunAsync(DecodeOperation.Identify, bytes, "", token: token);
            return r.Mime.Length == 0 ? null : r.Mime;
        }
        catch (Exception error)
            when (error is not ImageProcessingException
                && error is IOException or UnauthorizedAccessException
            )
        {
            return null;
        }
    }
}
