using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    // A file in an Agent's own store, served as the physical download route serves a host file:
    // to the administrator, or to a request with a capability bound to this Agent and store path
    // under the tenant's download key. The store path is a query value, as the physical path is.
    private void RegisterAgentFileRoutes(WebApplication app, IAgentStore store)
    {
        app.MapPost(
            "/api/agents/{agentId}/files/download",
            async (string agentId, HttpRequest request) =>
            {
                var input = await request.ReadFromJsonAsync<JsonObject>() ?? new JsonObject();
                var path = WebUiDownloadSignatures.Text(input, "path");
                if (AgentFileProblem(agentId, path) is { } problem)
                    return problem;
                if (!StoredFile(store, agentId, path!))
                    return Results.NotFound(new JsonObject { ["error"] = "File not found." });
                var grant = downloads.Issue("agent-file", path!, input, agentId);
                request.HttpContext.Response.Headers.CacheControl = "no-store";
                return Results.Ok(
                    new JsonObject
                    {
                        ["url"] = "files" + grant.Query,
                        ["expiresAt"] = grant.ExpiresAt,
                    }
                );
            }
        );
        app.MapMethods(
                "/api/agents/{agentId}/files",
                ["GET", "HEAD"],
                async (string agentId, HttpContext context) =>
                {
                    var path = WebUiDownloadSignatures.Text(context.Request.Query, "path");
                    if (AgentFileProblem(agentId, path) is { } problem)
                        return problem;
                    try
                    {
                        var kind = store.Kind(agentId, path!);
                        if (kind is null)
                            return Results.NotFound(
                                new JsonObject { ["error"] = "File not found." }
                            );
                        if (kind.Kind != "file")
                            return Results.BadRequest(
                                new JsonObject { ["error"] = "Path is not a regular file." }
                            );
                        var name = path![(path.LastIndexOf('/') + 1)..];
                        var filename = WebUiDownloadSignatures.FileName(
                            WebUiDownloadSignatures.Text(context.Request.Query, "filename"),
                            name
                        );
                        var mime =
                            WebUiDownloadSignatures.Text(context.Request.Query, "preview") == "1"
                                ? WebUiDownloadSignatures.PreviewMime(name)
                                : null;
                        DownloadDisposition(context.Response, filename, mime is not null);
                        context.Response.Headers.XContentTypeOptions = "nosniff";
                        context.Response.Headers.CacheControl = "private, no-cache";
                        if (HttpMethods.IsHead(context.Request.Method))
                        {
                            context.Response.ContentType = mime ?? "application/octet-stream";
                            context.Response.ContentLength = kind.Length;
                            return Results.Empty;
                        }
                        // One committed version, its length and digest verified by the store.
                        var content = await store.ReadAsync(
                            agentId,
                            path,
                            context.RequestAborted
                        );
                        return Results.File(content.Bytes, mime ?? "application/octet-stream", enableRangeProcessing: true);
                    }
                    catch (Exception error)
                        when (error is FileNotFoundException or DirectoryNotFoundException)
                    {
                        return Results.NotFound(new JsonObject { ["error"] = "File not found." });
                    }
                    catch (Exception error) when (error is IOException or InvalidDataException)
                    {
                        return Results.Problem("File download failed.", statusCode: 500);
                    }
                }
            )
            .WithMetadata(new WebUiDownloadResource("agent-file"));
    }

    private static IResult? AgentFileProblem(string agent, string? path) =>
        !AgentCatalog.IsValidName(agent)
            ? Results.NotFound(new JsonObject { ["error"] = "File not found." })
        : string.IsNullOrEmpty(path) || AgentFilePaths.Problem(path) is not null
            ? Results.BadRequest(new JsonObject { ["error"] = "A valid Agent file path is required." })
        : null;

    private static bool StoredFile(IAgentStore store, string agent, string path)
    {
        try
        {
            return store.Kind(agent, path)?.Kind == "file";
        }
        catch (Exception error) when (error is DirectoryNotFoundException or IOException)
        {
            return false;
        }
    }
}
