using System.Text.Json.Nodes;
using Foxwarm.Tools;
using Microsoft.Net.Http.Headers;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    // Physical files on master, or Agent-store files without master; both modes deliver to the
    // WebUI through the same readiness callback.
    private void RegisterFileRoutes(WebApplication app)
    {
        app.Lifetime.ApplicationStarted.Register(() =>
            sessions.RegisterWebUiFileDelivery(FileReady)
        );
        app.Lifetime.ApplicationStopped.Register(() => sessions.RegisterWebUiFileDelivery(null));
        if (sessions.Capabilities.MasterNode)
            RegisterPathDownloadRoutes(app);
        else if (sessions.AgentStore is { } store)
            RegisterAgentFileRoutes(app, store);
    }

    private void RegisterPathDownloadRoutes(WebApplication app)
    {
        app.MapPost(
            "/api/download/sign",
            async (HttpRequest request) =>
            {
                var input = await request.ReadFromJsonAsync<JsonObject>() ?? new JsonObject();
                var path = WebUiDownloadSignatures.Text(input, "path");
                if (string.IsNullOrEmpty(path) || !Path.IsPathFullyQualified(path))
                    return Results.BadRequest(
                        new JsonObject { ["error"] = "An absolute file path is required." }
                    );
                if (!WorkspaceTools.RegularFile(path))
                    return Results.NotFound(new JsonObject { ["error"] = "File not found." });
                var grant = downloads.Issue("path", path, input);
                return SignedDownload(request, "download", grant);
            }
        );
        app.MapMethods(
                "/download",
                ["GET", "HEAD"],
                async (HttpContext context) =>
                {
                    var path = WebUiDownloadSignatures.Text(context.Request.Query, "path");
                    if (string.IsNullOrEmpty(path) || !Path.IsPathFullyQualified(path))
                        return Results.BadRequest(
                            new JsonObject { ["error"] = "An absolute file path is required." }
                        );
                    try
                    {
                        if (!File.Exists(path))
                            return Results.NotFound(
                                new JsonObject { ["error"] = "File not found." }
                            );
                        if (!WorkspaceTools.RegularFile(path))
                            return Results.BadRequest(
                                new JsonObject { ["error"] = "Path is not a regular file." }
                            );
                        var stream = new FileStream(
                            path,
                            FileMode.Open,
                            FileAccess.Read,
                            FileShare.ReadWrite | FileShare.Delete,
                            65536,
                            FileOptions.Asynchronous | FileOptions.SequentialScan
                        );
                        if (!WorkspaceTools.RegularFileHandle(stream, path))
                        {
                            await stream.DisposeAsync();
                            return Results.BadRequest(
                                new JsonObject { ["error"] = "Path is not a regular file." }
                            );
                        }
                        var filename = WebUiDownloadSignatures.FileName(
                            WebUiDownloadSignatures.Text(context.Request.Query, "filename"),
                            Path.GetFileName(path)
                        );
                        var mime =
                            WebUiDownloadSignatures.Text(context.Request.Query, "preview") == "1"
                                ? WebUiDownloadSignatures.PreviewMime(path)
                                : null;
                        DownloadDisposition(context.Response, filename, mime is not null);
                        context.Response.Headers.XContentTypeOptions = "nosniff";
                        context.Response.Headers.CacheControl = "private, no-cache";
                        // Byte ranges let media players seek (WebKit requires them for video)
                        // and let a download resume.
                        return Results.File(
                            stream,
                            mime ?? "application/octet-stream",
                            enableRangeProcessing: true
                        );
                    }
                    catch (Exception error)
                        when (error is FileNotFoundException or DirectoryNotFoundException)
                    {
                        return Results.NotFound(new JsonObject { ["error"] = "File not found." });
                    }
                    catch (Exception error)
                        when (error
                                is IOException
                                    or UnauthorizedAccessException
                                    or ArgumentException
                        )
                    {
                        return Results.Problem("File download failed.", statusCode: 500);
                    }
                }
            )
            .WithMetadata(new WebUiDownloadResource("path"));
    }

    private static IResult SignedDownload(
        HttpRequest request,
        string path,
        (string Query, long ExpiresAt) grant
    )
    {
        request.HttpContext.Response.Headers.CacheControl = "no-store";
        return Results.Ok(
            new JsonObject { ["url"] = path + grant.Query, ["expiresAt"] = grant.ExpiresAt }
        );
    }

    private static void DownloadDisposition(HttpResponse response, string filename, bool inline)
    {
        var disposition = new ContentDispositionHeaderValue(inline ? "inline" : "attachment");
        disposition.SetHttpFileName(filename);
        response.Headers.ContentDisposition = disposition.ToString();
    }

    // Successful WebUI delivery means that the caller's paired result can link this host file,
    // or, without master, the Agent-store copy its receipt names. There is no target-chat event,
    // queue input or channel-side binary transfer.
    private void FileReady(string conversation, string path, string? caption) { }
}
