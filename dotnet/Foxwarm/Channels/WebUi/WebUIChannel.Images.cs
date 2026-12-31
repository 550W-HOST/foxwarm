using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    // Multipart boundaries, part headers and small form fields around the one file.
    internal const long UploadOverheadBytes = 1024 * 1024;

    private static string AttachmentMime(string? declared, string filename) =>
        WebUiUploadedFiles.Mime(declared, filename);

    private void RegisterUploadAndImageRoutes(WebApplication app)
    {
        RegisterSessionImageRoutes(app);
        app.MapPost(
            "/api/upload",
            async (HttpContext context) =>
            {
                var uploads = new WebUiUploadedFiles(sessions);
                var uploadLimit = uploads.UploadLimit;
                var bodyLimit = Math.Min(uploadLimit, long.MaxValue - UploadOverheadBytes) + UploadOverheadBytes;
                if (
                    context.Features.Get<IHttpMaxRequestBodySizeFeature>() is
                    { IsReadOnly: false } limit
                )
                    // Source limits each file, not the complete multipart body. A hosted tenant's
                    // request is limited as it streams too: its file plus bounded multipart
                    // overhead, whatever length it declares.
                    limit.MaxRequestBodySize = sessions.Capabilities.Limits is null
                        ? null
                        : bodyLimit;
                // The declared length includes the multipart framing; the file itself is held to
                // the exact limit below.
                if (context.Request.ContentLength > bodyLimit)
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = uploads.TooLarge,
                            ["maxBytes"] = uploadLimit,
                        },
                        statusCode: 413
                    );
                var scoped = WebUiAccess.Request(context);
                var uploadSession =
                    context.Request.Query["sessionId"].Count == 1
                        ? context.Request.Query["sessionId"].ToString().Trim()
                        : "";
                if (scoped is not null)
                {
                    if (uploadSession.Length == 0)
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] = "WebUI identity upload requires a bound sessionId.",
                            }
                        );
                    scoped.Bind(uploadSession);
                }
                if (!context.Request.HasFormContentType)
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "A multipart file is required." }
                    );
                static IResult Full() => Results.Json(new JsonObject
                {
                    ["error"] = "Too many files are waiting to be sent. Send or remove some attachments, then try again.",
                }, statusCode: 429);
                var staging = sessions.UploadStaging;
                if (staging is not null && !staging.ReserveMultipart(context.Response))
                    return Full();
                try
                {
                    var form = await context.Request.ReadFormAsync(
                        new FormOptions
                        {
                            MultipartBodyLengthLimit = uploadLimit,
                            ValueLengthLimit = 1024 * 1024,
                        },
                        context.RequestAborted
                    );
                    if (form.Files.Count != 1 || form.Files[0].Name != "file")
                        return Results.BadRequest(
                            new JsonObject { ["error"] = "One file is required." }
                        );
                    var file = form.Files[0];
                    var mimeType = AttachmentMime(file.ContentType, file.FileName);
                    if (file.Length > uploadLimit)
                        return Results.Json(
                            new JsonObject { ["error"] = uploads.TooLarge },
                            statusCode: 413
                        );
                    Directory.CreateDirectory(uploads.Root);
                    var original = Path.GetFileName(file.FileName.Replace('\\', '/'));
                    var extension = Path.GetExtension(original);
                    var path = Path.Combine(
                        uploads.Root,
                        Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16)) + extension
                    );
                    if (staging is not null && !staging.Reserve(path, file.Length))
                        return Full();
                    var created = false;
                    try
                    {
                        await using (
                            var output = new FileStream(
                                path,
                                FileMode.CreateNew,
                                FileAccess.Write,
                                FileShare.None,
                                65536,
                                FileOptions.Asynchronous
                            )
                        )
                        {
                            created = true;
                            await file.CopyToAsync(output, context.RequestAborted);
                            await output.FlushAsync(context.RequestAborted);
                        }
                        scoped?.Require(uploadSession);
                        scoped?.RegisterUpload(uploadSession, path);
                        staging?.Published(path, scoped is null ? null : scoped.ConsumeUpload);
                    }
                    catch
                    {
                        void Cleanup()
                        {
                            if (created) uploads.DeleteStaged(path);
                        }
                        if (staging is null) Cleanup();
                        else staging.CancelWrite(path, created, Cleanup);
                        throw;
                    }
                    return Results.Ok(
                        new JsonObject
                        {
                            ["path"] = path,
                            ["filename"] = original,
                            ["mimeType"] = mimeType,
                            ["size"] = file.Length,
                        }
                    );
                }
                catch (Exception error)
                    when (error is InvalidDataException or IOException or BadHttpRequestException)
                {
                    if (
                        error is InvalidDataException
                            && error.Message.Contains(
                                "Multipart body length limit",
                                StringComparison.Ordinal
                            )
                        || error is BadHttpRequestException { StatusCode: 413 }
                    )
                        return Results.Json(
                            new JsonObject { ["error"] = uploads.TooLarge },
                            statusCode: 413
                        );
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] =
                                "File upload failed: " + ImageTransport.SafeText(error.Message),
                        }
                    );
                }
            }
        );
        app.MapPost(
            "/api/blobs/{blobId}/download",
            async (string blobId, HttpRequest request) =>
            {
                try
                {
                    if (!sessions.Images.Exists(blobId))
                        return Results.NotFound(
                            new JsonObject { ["error"] = "Image is unavailable." }
                        );
                    var input = await request.ReadFromJsonAsync<JsonObject>() ?? new JsonObject();
                    var grant = downloads.Issue("blob", blobId, input);
                    return SignedDownload(request, Uri.EscapeDataString(blobId), grant);
                }
                catch (ImageInputException)
                {
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "Image is unavailable or invalid." }
                    );
                }
            }
        );
        app.MapMethods(
                "/api/blobs/{blobId}",
                ["GET", "HEAD"],
                async (string blobId, HttpContext context) =>
                {
                    return await BlobResultAsync(blobId, context);
                }
            )
            .WithMetadata(new WebUiDownloadResource("blob"));
    }

    // `?thumb=<version>` on either blob route, after that route's own access check.
    private async Task<IResult> ThumbnailResultAsync(string blobId, HttpContext context)
    {
        const string LongLived = "private, max-age=31536000, immutable";
        var headers = context.Response.Headers;
        var tag = ImageBlobStore.ThumbnailTag(blobId);
        headers.XContentTypeOptions = "nosniff";
        if (context.Request.Headers.IfNoneMatch.ToString() == tag)
        {
            Recheck();
            headers.ETag = tag;
            headers.CacheControl = LongLived;
            return Results.StatusCode(304);
        }
        var thumbnail = await sessions.Images.ThumbnailAsync(blobId, context.RequestAborted);
        Recheck();
        // A browser would paint the readable part of a damaged image, which looks like a real one.
        if (thumbnail.Broken)
        {
            headers.CacheControl = "private, no-store";
            return Results.Json(new JsonObject { ["error"] = "Image is damaged." }, statusCode: 422);
        }
        // An original sent because the thumbnail failed isn't kept under the thumbnail's URL.
        headers.CacheControl = thumbnail.Settled ? LongLived : "private, no-store";
        if (thumbnail.Settled)
            headers.ETag = tag;
        return Results.File(thumbnail.Bytes, thumbnail.MimeType);

        // Access may have been withdrawn since the route admitted the request.
        void Recheck()
        {
            if (!downloads.Authorizes(context))
                WebUiAccess.Request(context)?.Require();
        }
    }

    private async Task<IResult> BlobResultAsync(string blobId, HttpContext context)
    {
        try
        {
            if (!sessions.Images.Exists(blobId))
                return Results.NotFound(new JsonObject { ["error"] = "Image is unavailable." });
            if (context.Request.Query.ContainsKey("thumb") && ImageBlobStore.SafeMime(blobId) is not null)
                return await ThumbnailResultAsync(blobId, context);
            var reference = new JsonObject { ["blobId"] = blobId, ["sha256"] = blobId[..64] };
            var bytes = await sessions.Images.ReadAsync(reference, context.RequestAborted);
            if (!downloads.Authorizes(context))
                WebUiAccess.Request(context)?.Require();
            var etag = '"' + blobId[..64] + '"';
            context.Response.Headers.ETag = etag;
            context.Response.Headers.CacheControl = "private, max-age=31536000, immutable";
            context.Response.Headers.XContentTypeOptions = "nosniff";
            if (context.Request.Headers.IfNoneMatch.ToString() == etag)
                return Results.StatusCode(304);
            var audio = ImageBlobStore.SafeAudioMime(blobId);
            var mime = ImageBlobStore.SafeMime(blobId) ?? audio;
            if (
                mime is null
                || context.Request.Query["preview"] == "0"
                || context.Request.Query["download"] == "1"
            )
                DownloadDisposition(
                    context.Response,
                    WebUiDownloadSignatures.FileName(
                        WebUiDownloadSignatures.Text(context.Request.Query, "filename"),
                        blobId
                    ),
                    inline: false
                );
            // Audio players seek with byte ranges.
            return Results.File(
                bytes,
                mime ?? "application/octet-stream",
                enableRangeProcessing: audio is not null
            );
        }
        catch (ImageInputException)
        {
            return Results.BadRequest(
                new JsonObject { ["error"] = "Image is unavailable or invalid." }
            );
        }
    }
}
