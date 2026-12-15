using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Transfer;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private TransferService? transfers;

    private void RegisterTransferRoutes(WebApplication app)
    {
        if (sessions.TransferStorage() is not { } store)
            return;
        var service = transfers = new TransferService(
            sessions,
            store,
            app.Lifetime.ApplicationStopping
        );
        app.Lifetime.ApplicationStopped.Register(() =>
            service.DisposeAsync().AsTask().GetAwaiter().GetResult()
        );
        const string root = "/api/agent-transfers";
        const string job = root + "/{id:guid}";
        void Route(string path, string[] methods, Func<HttpContext, Task<IResult>> action) =>
            app.MapMethods(
                path,
                methods,
                async (HttpContext context) =>
                {
                    context.Response.Headers.CacheControl = "private, no-store";
                    if (
                        context.Features.Get<BrowserPrincipal>() is not { Role: "admin" }
                        || WebUiAccess.Request(context) != null
                    )
                        return Results.StatusCode(403);
                    try
                    {
                        return await action(context);
                    }
                    catch (TransferError failure)
                    {
                        if (failure.Status == 429)
                            context.Response.Headers.RetryAfter = "5";
                        return Results.Json(failure.Body(), statusCode: failure.Status);
                    }
                    catch (Exception error)
                        when (error
                                is JsonException
                                    or ArgumentException
                                    or InvalidDataException
                                    or FormatException
                        )
                    {
                        return Results.Json(TransferError.Invalid().Body(), statusCode: 400);
                    }
                    catch (Exception)
                        when (!context.Response.HasStarted
                            && !context.RequestAborted.IsCancellationRequested
                        )
                    {
                        return Results.Json(
                            new TransferError(
                                503,
                                "unavailable",
                                "The transfer service is temporarily unavailable."
                            ).Body(),
                            statusCode: 503
                        );
                    }
                }
            );
        static Guid Id(HttpContext context) =>
            Guid.Parse((string)context.Request.RouteValues["id"]!);
        static Task<IResult> Json(JsonNode data, int status = 200) =>
            Task.FromResult(Results.Json(data, statusCode: status));
        static int Page(HttpContext context, string key, int defaultValue)
        {
            var value = context.Request.Query[key];
            if (value.Count == 0)
                return defaultValue;
            return
                int.TryParse(value, out var number)
                && (
                    key == "offset"
                        ? number is >= 0 and <= int.MaxValue - 100
                        : number is > 0 and <= 100
                )
                ? number
                : throw TransferError.Invalid();
        }
        Route(
            root,
            ["GET"],
            ctx => Json(service.List(Page(ctx, "offset", 0), Page(ctx, "limit", 20)))
        );
        Route(job, ["GET"], ctx => Json(service.Present(service.Get(Id(ctx)))));
        Route(
            job + "/report",
            ["GET"],
            ctx => Json(service.Report(Id(ctx), Page(ctx, "offset", 0), Page(ctx, "limit", 100)))
        );
        Route(job, ["DELETE"], ctx => Json(service.Cancel(Id(ctx)).Public(), 202));
        Route(
            root,
            ["POST"],
            async ctx =>
            {
                var body = await TransferBody(ctx.Request);
                var login = ctx.Features.Get<BrowserPrincipal>()!;
                if (body["operation"]?.ToString() == "import")
                {
#if FOXWARM_HOSTED
                    if (store.CanImport)
                        return Results.Json(
                            service.Present(service.Receive(body, login.Kind + ":" + login.Id)),
                            statusCode: 202
                        );
#endif
                    throw TransferError.Missing();
                }
                if (
                    body.Count != 4
                    || body["requestId"] is not JsonValue request
                    || !request.TryGetValue<string>(out var key)
                    || !Guid.TryParseExact(key, "D", out var uuid)
                    || body["operation"]?.ToString() != "export"
                    || body["mode"]?.ToString() is not ("backup" or "migrate")
                    || body["agent"] is not JsonValue value
                    || !value.TryGetValue<string>(out var agent)
                )
                    throw TransferError.Invalid();
                var job = service.Create(
                    uuid,
                    login.Kind + ":" + login.Id,
                    agent,
                    body["mode"]!.ToString(),
                    ctx.RequestAborted
                );
                return Results.Json(job.Public(), statusCode: 202);
            }
        );
        Route(
            job + "/retry",
            ["POST"],
            async ctx =>
            {
                var body = await TransferBody(ctx.Request);
                if (
                    body.Count != 1
                    || body["attempt"] is not JsonValue raw
                    || !raw.TryGetValue<int>(out var attempt)
                    || attempt <= 0
                )
                    throw TransferError.Invalid();
                return Results.Json(
                    service.Retry(Id(ctx), attempt, ctx.RequestAborted).Public(),
                    statusCode: 202
                );
            }
        );
        Route(
            "/api/agents/{name}/unfreeze",
            ["POST"],
            async ctx =>
            {
                var name = (string)ctx.Request.RouteValues["name"]!;
                await sessions.UnfreezeAgentAsync(name, ctx.RequestAborted, wait: false);
                return Results.Json(
                    new JsonObject { ["agent"] = name, ["frozenForTransfer"] = false }
                );
            }
        );
        Route(
            job + "/content",
            ["GET", "HEAD"],
            ctx => DownloadTransfer(ctx, service, service.Get(Id(ctx)))
        );
#if FOXWARM_HOSTED
        if (store.CanImport)
        {
            Route(
                job + "/parts/{index:int}",
                ["PUT"],
                async ctx =>
                {
                    await service.UploadAsync(
                        Id(ctx),
                        int.Parse((string)ctx.Request.RouteValues["index"]!),
                        ctx.Request
                    );
                    return Results.NoContent();
                }
            );
            Route(
                job + "/plan",
                ["POST"],
                async ctx =>
                    Results.Json(
                        service.Plan(Id(ctx), await TransferBody(ctx.Request)).Public(),
                        statusCode: 202
                    )
            );
            Route(
                job + "/commit",
                ["POST"],
                async ctx =>
                    Results.Json(
                        service.Confirm(Id(ctx), await TransferBody(ctx.Request), ctx).Public(),
                        statusCode: 202
                    )
            );
        }
#endif
    }

    private static async Task<JsonObject> TransferBody(HttpRequest request)
    {
        if (request.Headers.ContentEncoding.Count != 0)
            throw new TransferError(415, "unsupported_encoding", "Send uncompressed JSON.");
        if (!request.HasJsonContentType())
            throw TransferError.Invalid();
        var bytes = new byte[65537];
        int length = 0;
        while (length < bytes.Length)
        {
            var count = await request.Body.ReadAsync(
                bytes.AsMemory(length),
                request.HttpContext.RequestAborted
            );
            if (count == 0)
                break;
            length += count;
        }
        if (length == bytes.Length)
            throw new TransferError(413, "too_large", "The transfer request exceeds 64 KiB.");
        PortableBounds.CheckJson(bytes.AsSpan(0, length), 2048);
        return JsonNode.Parse(bytes.AsSpan(0, length)) as JsonObject
            ?? throw TransferError.Invalid();
    }

    private static async Task<IResult> DownloadTransfer(
        HttpContext ctx,
        TransferService service,
        TransferJob job
    )
    {
        job.RequireReady();
        var length = job.Bytes!.Value;
        var response = ctx.Response;
        var headers = response.Headers;
        headers.CacheControl = "private, no-store, no-transform";
        var etag = "\"" + job.Sha256 + "\"";
        var request = ctx.Request.Headers;
        long start = 0,
            end = length - 1;
        var head = HttpMethods.IsHead(ctx.Request.Method);
        var partial = false;
        if (
            !head
            && (request.IfRange.Count == 0 || request.IfRange.ToString() == etag)
            && RangeHeaderValue.TryParse(request.Range.ToString(), out var range)
            && range.Unit.Equals("bytes", StringComparison.OrdinalIgnoreCase)
            && range.Ranges.Count == 1
        )
        {
            var item = range.Ranges.Single();
            start = item.From ?? Math.Max(0, length - item.To!.Value);
            if (item.From != null && item.To != null)
                end = Math.Min(end, item.To.Value);
            if (start >= length)
            {
                headers.ContentRange = $"bytes */{length}";
                response.StatusCode = 416;
                response.ContentLength = 0;
                return Results.Empty;
            }
            partial = true;
        }
        CancellationToken token = default;
        using var slot = head
            ? null
            : service.Open(job, partial ? start : null, ctx.RequestAborted, out token);
        headers.ETag = etag;
        headers.AcceptRanges = "bytes";
        headers.XContentTypeOptions = "nosniff";
        headers.ContentDisposition = $"attachment; filename=\"{job.Agent}.fwagent\"";
        response.ContentType = "application/octet-stream";
        if (head)
        {
            response.ContentLength = length;
            return Results.Empty;
        }
        if (partial)
        {
            headers.ContentRange = $"bytes {start}-{end}/{length}";
            response.StatusCode = 206;
        }
        response.ContentLength = end - start + 1;
        try
        {
            await response.StartAsync(token);
            using var storage = System.Buffers.MemoryPool<byte>.Shared.Rent(
                TransferReadStream.PartBytes
            );
            var part = storage.Memory[..TransferReadStream.PartBytes];
            while (start <= end)
            {
                token.ThrowIfCancellationRequested();
                var size = await service.ReadAsync(
                    job,
                    (int)(start / TransferReadStream.PartBytes),
                    part,
                    token
                );
                var offset = (int)(start % TransferReadStream.PartBytes);
                var count = (int)Math.Min(end - start + 1, size - offset);
                if (count <= 0)
                    throw new EndOfStreamException();
                await response.Body.WriteAsync(part.Slice(offset, count), token);
                start += count;
            }
        }
        catch (Exception)
        {
            ctx.Abort();
        }
        return Results.Empty;
    }
}
