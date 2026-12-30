using System.Net;
using Foxwarm.Sessions;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Code;

internal sealed partial class CodeWorkbench
{
    private bool SourceCheckout => HostPaths.IsSourceCheckout(applicationRoot);

    private string SourceOptionsHtml()
    {
        var assetsPath = $"<span class=\"path\">{WebUtility.HtmlEncode(Assets)}</span>";
        return SourceCheckout
            ? $$"""
                <section class="option">
                  <strong>{{Localized(
                "Build the MIT-licensed Code - OSS workbench from source",
                "从源码构建 MIT 许可的 Code - OSS 工作台"
            )}}</strong>
                  <code>npm run build:code</code>
                </section>
                <section class="option">
                  <strong>{{Localized(
                "Download Microsoft's prebuilt workbench for development or licensed internal use",
                "下载 Microsoft 预构建的工作台，用于开发或获得许可的内部使用"
            )}}</strong>
                  <code>npm run download:code</code>
                </section>
                <p class="hint">{{Localized(
                $"The npm commands require a source checkout. Code assets are stored in {assetsPath}.",
                $"npm 命令需要源码检出。Code 资源保存在 {assetsPath}。"
            )}}</p>
                """
            : "";
    }

    // This page is served before the WebUI bundle could run, so it carries both languages and a
    // small script shows one by the WebUI's rule: the stored choice, otherwise the browser
    // language. Both texts are HTML.
    private static string Localized(string english, string chinese) =>
        $"<span lang=\"en\">{english}</span><span lang=\"zh-CN\">{chinese}</span>";

    private const string LocaleScript = """
        (() => {
          const root = document.documentElement
          const pick = () => {
            let choice = null
            try { choice = localStorage.getItem('foxwarm_locale_v1') } catch {}
            const languages = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || '']
            const locale = choice === 'en' || choice === 'zh-CN' ? choice : /^zh(?:-|_|$)/i.test((languages[0] || '').trim()) ? 'zh-CN' : 'en'
            root.lang = locale
            root.dataset.locale = locale
            document.title = locale === 'zh-CN' ? root.dataset.titleZh : root.dataset.titleEn
          }
          pick()
          addEventListener('storage', pick)
          addEventListener('languagechange', pick)
        })()
        """;

    internal string UnavailableHtml(HttpContext context, bool denied = false)
    {
        var title = denied ? "Access expired" : "Code is not installed";
        var titleZh = denied ? "访问已失效" : "Code 未安装";
        var (cookieColor, cookieDark) = InitialThemeFromCookie(context);
        var htmlAttrs = cookieColor is not null
            ? $" data-theme=\"{(cookieDark ? "dark" : "light")}\" style=\"--fw-bg:{cookieColor}\""
            : "";
        htmlAttrs += $" data-title-en=\"{title} · Foxwarm\" data-title-zh=\"{titleZh} · Foxwarm\"";
        return $$"""
            <!doctype html>
            <html lang="en"{{htmlAttrs}}>
            <head>
              <meta charset="utf-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1" />
              <title>{{title}} · Foxwarm</title>
              <script>{{LocaleScript}}</script>
              <style>
                :root[data-locale="zh-CN"] [lang="en"], :root:not([data-locale="zh-CN"]) [lang="zh-CN"] { display: none; }
                :root { color-scheme: light dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
                :root[data-theme="light"] { color-scheme: light; }
                :root[data-theme="dark"] { color-scheme: dark; }
                * { box-sizing: border-box; }
                body { min-height: 100vh; margin: 0; display: grid; place-items: center; background: var(--fw-bg, #f6f3ef); color: #2f251f; padding: 24px; }
                main { width: min(720px, 100%); border: 1px solid #e3dad0; border-radius: 16px; background: #fffefd; padding: clamp(24px, 5vw, 44px); box-shadow: 0 16px 50px rgba(47, 37, 31, .09); }
                .eyebrow { margin: 0 0 10px; color: #a94b1e; font-size: 13px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
                h1 { margin: 0; font-size: clamp(28px, 5vw, 42px); letter-spacing: -.03em; }
                p { color: #4e4137; line-height: 1.6; }
                .option { margin-top: 18px; border: 1px solid #e3dad0; border-radius: 12px; padding: 16px; }
                .option strong { display: block; margin-bottom: 8px; }
                code { display: block; overflow-x: auto; border-radius: 8px; background: #211c18; color: #e6dace; padding: 12px 14px; white-space: pre; }
                .hint { margin-top: 20px; font-size: 13px; color: #756253; }
                .path { overflow-wrap: anywhere; }
                :root[data-theme="dark"] body { background: var(--fw-bg, #24262a); color: #f0f1f3; }
                :root[data-theme="dark"] main { border-color: #41444b; background: #2e3035; box-shadow: none; }
                :root[data-theme="dark"] .eyebrow { color: #e9a56d; }
                :root[data-theme="dark"] p, :root[data-theme="dark"] .hint { color: #aaadb5; }
                :root[data-theme="dark"] .option { border-color: #41444b; }
                :root[data-theme="dark"] code { background: #202226; }
                @media (prefers-color-scheme: dark) {
                  :root:not([data-theme="light"]) body { background: var(--fw-bg, #24262a); color: #f0f1f3; }
                  :root:not([data-theme="light"]) main { border-color: #41444b; background: #2e3035; box-shadow: none; }
                  :root:not([data-theme="light"]) .eyebrow { color: #e9a56d; }
                  :root:not([data-theme="light"]) p, :root:not([data-theme="light"]) .hint { color: #aaadb5; }
                  :root:not([data-theme="light"]) .option { border-color: #41444b; }
                  :root:not([data-theme="light"]) code { background: #202226; }
                }
                @media (max-height: 480px) {
                  body { padding: 12px; }
                  main { padding: 14px 20px; }
                  main p { margin-block: 6px; }
                  .eyebrow { display: none; }
                  h1 { font-size: 22px; }
                  .option { margin-top: 10px; padding: 10px 14px; }
                }
              </style>
            </head>
            <body>
              <main>
                <p class="eyebrow">{{(denied ? "Code" : Localized("Optional component", "可选组件"))}}</p>
                <h1>{{Localized(title, titleZh)}}</h1>
            {{(denied ? "" : nodes.MasterNode && Channels.WebUi.MemberNodeAccess.For(context) is null ? InstallOptionsHtml() : MissingInDeploymentHtml)}}
              </main>
            </body>
            </html>
            """;
    }

    // Only someone who runs the Main server can install the component. Without a master Node the
    // runtime is a hosted deployment whose operator does that, so the page shows no commands.
    private static readonly string MissingInDeploymentHtml =
        $"    <p>{Localized("The Code component isn't installed in this deployment.", "这个部署没有安装 Code 组件。")}</p>";

    private string InstallOptionsHtml()
    {
        var version = WebUtility.HtmlEncode(ProductVersion.Value);
        return $$"""
                <p>{{Localized(
                "This Foxwarm server doesn't have the Code component yet."
                    + (SourceCheckout ? " Choose one preparation method, then reload this page." : ""),
                "这个 Foxwarm 还没有安装 Code 组件。"
                    + (SourceCheckout ? "选择一种准备方式，完成后重新加载此页面。" : "")
            )}}</p>
                <section class="option">
                  <strong>{{Localized(
                $"Download Code OSS for Foxwarm {version}",
                $"下载适用于 Foxwarm {version} 的 Code OSS"
            )}}</strong>
                  <p>{{Localized(
                "Run on the computer running Foxwarm, then reload this page.",
                "在运行 Foxwarm 的电脑上执行，然后重新加载此页面。"
            )}}</p>
                  <details><summary>Linux / macOS</summary><code>{{WebUtility.HtmlEncode(
                InstallCommand(Assets, false)
            )}}</code></details>
                  <details><summary>Windows PowerShell</summary><code>{{WebUtility.HtmlEncode(
                InstallCommand(Assets, true)
            )}}</code></details>
                </section>
            {{SourceOptionsHtml()}}
            """;
    }

    internal bool IsCapabilityRequest(HttpContext context) =>
        context.Request.Method == "GET" && PreFile(context.Request.Path, out _);

    private bool PreFile(PathString requestPath, out string file)
    {
        file = "";
        if (!requestPath.StartsWithSegments("/vscode-web/" + capabilityRoute, out var rest))
            return false;
        var relative = rest.Value?.TrimStart('/') ?? "";
        var segments = relative.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Length >= 2 || relative.EndsWith('/'))
            relative = string.Join('/', segments.Skip(1));
        if (relative.Length == 0)
            relative = "index.html";
        if (!HttpAssets.ValidPath(relative))
            return false;
        file = AssetRoot + "/out/vs/workbench/contrib/webview/browser/pre/" + relative;
        return true;
    }

    private static string? Text(JsonObject? body, string key) =>
        body?[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static async Task<JsonObject> Body(HttpContext context)
    {
        try
        {
            return await JsonNode.ParseAsync(
                    context.Request.Body,
                    cancellationToken: context.RequestAborted
                ) as JsonObject
                ?? throw new CodeServiceException("InvalidPath", "A JSON object is required.");
        }
        catch (JsonException error)
        {
            throw new CodeServiceException("InvalidPath", "Invalid JSON.", inner: error);
        }
    }

    private static async Task Guard(HttpContext context, Func<Task> action)
    {
        try
        {
            await action();
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested) { }
        catch (Exception error) when (!context.Response.HasStarted)
        {
            var mapped = error switch
            {
                AgentFileConflictException => new CodeServiceException("FileExists", error.Message),
                AgentStoreQuotaException => new CodeServiceException("PayloadTooLarge", error.Message),
                AgentFilePathException or AgentFilePathTooLongException => new CodeServiceException("InvalidPath", error.Message),
                _ => (CodeServiceException)CodeServiceException.FileError(error),
            };
            context.Response.StatusCode = mapped.Status;
            await context.Response.WriteAsJsonAsync(
                new JsonObject
                {
                    ["error"] = mapped.Message,
                    ["code"] = JsonData.WebNode(mapped.Code),
                },
                context.RequestAborted
            );
        }
    }

    private static Task Json(HttpContext context, JsonNode value) =>
        context.Response.WriteAsJsonAsync(JsonData.WebNode(value), context.RequestAborted);

    private static string Target(HttpContext context, JsonObject? body = null)
    {
        RefuseWorkspaceOperation(context);
        return CodeFileService.PathValue(
            context.Request.Query["path"].FirstOrDefault() ?? Text(body, "path")
        );
    }

    private static string GitTarget(HttpContext context)
    {
        RefuseWorkspaceOperation(context);
        return CodeFileService.PathValue(context.Request.Query["workspace"].FirstOrDefault());
    }

    private static string NodeId(HttpContext context, JsonObject? body = null) =>
        CodeFileService.Node(
            context.Request.Query["nodeId"].FirstOrDefault() ?? Text(body, "nodeId")
        );

    private Task<JsonObject> Fs(
        HttpContext context,
        string operation,
        JsonObject args,
        Func<JsonObject> local,
        JsonObject? body = null
    )
    {
        RefuseWorkspaceOperation(context);
        var nodeId = NodeId(context, body);
        RequireNode(nodeId);
        return nodeId == "master"
            ? Task.FromResult(local())
            : nodes.RequestServiceAsync(
                nodeId,
                "vscode-fs",
                operation,
                args,
                context.RequestAborted
            );
    }

    private CodeAgentFiles? AgentTarget(HttpContext context)
    {
        if (!context.Request.Query.TryGetValue("agentFiles", out var paths)) return null;
        if (context.Request.Query.ContainsKey(WorkspaceQuery) || context.Request.Query.ContainsKey("nodeId"))
            throw new CodeServiceException("InvalidPath", "Choose one Code filesystem.");
        if (agentStore is null) throw new CodeServiceException("UnsupportedOperation", "No Agent store is available.");
        return CodeAgentFiles.Resolve(agentStore, paths.Count == 1 ? paths[0] : null);
    }

    // A persisted workspace document, separate from both Agent files and Node paths.
    private const string WorkspaceQuery = "codeWorkspace";

    private static void RefuseWorkspaceOperation(HttpContext context)
    {
        if (context.Request.Query.ContainsKey(WorkspaceQuery))
            throw new CodeServiceException(
                "NoPermissions",
                "Code workspaces can only be read and written."
            );
    }

    private (CodeWorkspaceDocument Document, string NodeId)? WorkspaceTarget(HttpContext context)
    {
        if (!context.Request.Query.TryGetValue(WorkspaceQuery, out var names))
            return null;
        if (workspaces is null)
            throw new CodeServiceException(
                "UnsupportedOperation",
                "Code workspaces are files on master in this installation."
            );
        var nodeId =
            names.Count == 1 ? CodeWorkspaceDocument.KeyOf(names[0]) : null;
        if (nodeId is null)
            throw new CodeServiceException("FileNotFound", "Code workspace not found.");
        RequireNode(nodeId);
        return (workspaces, nodeId);
    }

    private static readonly System.Text.UTF8Encoding StrictUtf8 = new(false, true);

    private async Task<JsonObject> WriteWorkspaceAsync(
        HttpContext context,
        CodeWorkspaceDocument document,
        string nodeId,
        bool create,
        bool overwrite
    )
    {
        if (context.Request.ContentLength > CodeWorkspaceDocument.MaxEntryBytes)
            throw new CodeServiceException(
                "PayloadTooLarge",
                "The Code workspace exceeds its size limit."
            );
        var bytes = await CodeFileService.ReadBoundedAsync(
            context.Request.Body,
            CodeWorkspaceDocument.MaxEntryBytes,
            context.RequestAborted
        );
        string text;
        try
        {
            text = StrictUtf8.GetString(bytes);
        }
        catch (System.Text.DecoderFallbackException error)
        {
            throw new CodeServiceException(
                "InvalidPath",
                "A Code workspace must be UTF-8 text.",
                inner: error
            );
        }
        var entry = document.Update(
            nodeId,
            current =>
                current is not null && !overwrite
                    ? throw new CodeServiceException("FileExists", "Code workspace exists.")
                : current is null && !create
                    ? throw new CodeServiceException("FileNotFound", "Code workspace not found.")
                : text
        )!;
        return new() { ["success"] = true, ["stat"] = CodeWorkspaceDocument.Stat(entry) };
    }

    // The read route of a workspace entry; null when the request names a Node path instead.
    internal byte[]? ReadWorkspace(HttpContext context)
    {
        if (WorkspaceTarget(context) is not var (document, nodeId))
            return null;
        var entry =
            document.Read(nodeId)
            ?? throw new CodeServiceException("FileNotFound", "Code workspace not found.");
        return System.Text.Encoding.UTF8.GetBytes(entry.Text);
    }

    private async Task<JsonObject> Git(
        HttpContext context,
        string operation,
        JsonObject args,
        int minimumVersion = 1
    )
    {
        var nodeId = NodeId(context);
        RequireNode(nodeId);
        var result = await nodes.RequestServiceAsync(
            nodeId,
            "vscode-git",
            operation,
            args,
            context.RequestAborted,
            minimumVersion
        );
        result["nodeId"] = nodeId;
        return result;
    }

    internal static byte[] Binary(JsonObject value, long limit)
    {
        var encoded = Text(value, "contentBase64");
        if (encoded is null || encoded.Length > ((limit + 2) / 3) * 4)
            throw new CodeServiceException(
                "NodeServiceError",
                "Invalid or oversized Node content response.",
                502
            );
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(encoded);
        }
        catch (FormatException error)
        {
            throw new CodeServiceException(
                "NodeServiceError",
                "Invalid Node content response.",
                502,
                error
            );
        }
        if (bytes.Length > limit)
            throw new CodeServiceException(
                "PayloadTooLarge",
                "Node content exceeds the Code size limit."
            );
        return bytes;
    }

    internal static Task DownloadAsync(
        HttpContext context,
        Foxwarm.Nodes.NodeProviderRegistry nodes,
        CodeWorkbench? code = null
    ) =>
        Guard(
            context,
            async () =>
            {
                if (code?.AgentTarget(context) is { } file)
                {
                    await ServeFileAsync(context, context.Request.Query["agentFiles"].ToString(), await file.ReadAsync(context.RequestAborted));
                    return;
                }
                if (code?.ReadWorkspace(context) is { } workspace)
                {
                    context.Response.ContentType = "application/octet-stream";
                    context.Response.Headers.CacheControl = "no-store";
                    await context.Response.Body.WriteAsync(workspace, context.RequestAborted);
                    return;
                }
                RefuseWorkspaceOperation(context);
                if (NodeId(context) == "master" && !nodes.MasterNode)
                    throw new CodeServiceException(
                        "UnsupportedNode",
                        RuntimeCapabilities.MasterUnavailable().Message
                    );
                var bytes =
                    NodeId(context) == "master"
                        ? await CodeFileService.ReadFileAsync(
                            Target(context),
                            context.RequestAborted
                        )
                        : Binary(
                            await nodes.RequestServiceAsync(
                                NodeId(context),
                                "vscode-fs",
                                "read-file",
                                new() { ["path"] = Target(context) },
                                context.RequestAborted
                            ),
                            CodeFileService.MaxFileBytes
                        );
                await ServeFileAsync(context, Target(context), bytes);
            }
        );

    private static Task ServeFileAsync(HttpContext context, string path, byte[] bytes)
    {
        context.Response.Headers.CacheControl = "no-store";
        var type = context.Request.Query["inline"].FirstOrDefault() == "1"
            ? RawView(context.Response, path, bytes)
            : "application/octet-stream";
        // Media players seek with byte ranges, and WebKit requires them for video.
        return Results.Bytes(bytes, type, enableRangeProcessing: true).ExecuteAsync(context);
    }

    // The WebUI's "open in a new browser tab": the file as the browser renders it. Everything but
    // PDF (whose viewer refuses a sandboxed document) is a sandboxed document with an opaque
    // origin, so an HTML or SVG file can't act with the WebUI's credentials. A `.pdf` file goes
    // unsandboxed only when it carries the PDF header; anything else under that name downloads.
    // Sets the view's headers and returns its content type.
    private static string RawView(HttpResponse response, string path, byte[] bytes)
    {
        var name = path[(path.LastIndexOf('/') + 1)..];
        var extension = Path.GetExtension(name).ToLowerInvariant();
        var type = RawViewTypes.GetValueOrDefault(extension);
        if (type == "application/pdf" && !IsPdf(bytes))
            return RawAttachment(response, name);
        if (type is null && !bytes.AsSpan(0, Math.Min(bytes.Length, 8192)).Contains((byte)0))
            type = "text/plain; charset=utf-8";
        var disposition = new Microsoft.Net.Http.Headers.ContentDispositionHeaderValue(
            type is null ? "attachment" : "inline"
        );
        disposition.SetHttpFileName(name.Length == 0 ? "download" : name);
        response.Headers.ContentDisposition = disposition.ToString();
        response.Headers.XContentTypeOptions = "nosniff";
        if (type != "application/pdf")
            response.Headers.ContentSecurityPolicy =
                "sandbox allow-scripts allow-popups allow-modals";
        return type ?? "application/octet-stream";
    }

    // PDF readers accept the header within the first kilobyte.
    private static bool IsPdf(byte[] bytes) =>
        bytes.AsSpan(0, Math.Min(bytes.Length, 1024)).IndexOf("%PDF-"u8) >= 0;

    private static string RawAttachment(HttpResponse response, string name)
    {
        var disposition = new Microsoft.Net.Http.Headers.ContentDispositionHeaderValue(
            "attachment"
        );
        disposition.SetHttpFileName(name.Length == 0 ? "download" : name);
        response.Headers.ContentDisposition = disposition.ToString();
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers.ContentSecurityPolicy = "sandbox";
        return "application/octet-stream";
    }

    private static readonly Dictionary<string, string> RawViewTypes = new(StringComparer.Ordinal)
    {
        [".pdf"] = "application/pdf",
        [".html"] = "text/html; charset=utf-8",
        [".htm"] = "text/html; charset=utf-8",
        [".svg"] = "image/svg+xml",
        [".png"] = "image/png",
        [".jpg"] = "image/jpeg",
        [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif",
        [".webp"] = "image/webp",
        [".avif"] = "image/avif",
        [".bmp"] = "image/bmp",
        [".ico"] = "image/x-icon",
        [".mp4"] = "video/mp4",
        [".m4v"] = "video/mp4",
        [".webm"] = "video/webm",
        [".mov"] = "video/quicktime",
        [".mp3"] = "audio/mpeg",
        [".m4a"] = "audio/mp4",
        [".aac"] = "audio/aac",
        [".wav"] = "audio/wav",
        [".ogg"] = "audio/ogg",
        [".oga"] = "audio/ogg",
        [".opus"] = "audio/ogg",
        [".flac"] = "audio/flac",
        [".json"] = "application/json; charset=utf-8",
    };

    internal void Register(WebApplication app)
    {
        app.MapGet(
            "/api/vscode-web/fs/workspace-roots",
            context =>
                Guard(
                    context,
                    () =>
                    {
                        context.Response.Headers.CacheControl = "no-store";
                        return Json(context, Roots());
                    }
                )
        );
        app.MapGet(
            "/api/vscode-web/fs/stat",
            context =>
                Guard(
                    context,
                    async () =>
                        await Json(
                            context,
                            AgentTarget(context) is { } file ? file.Stat() : WorkspaceTarget(context) is var (document, nodeId)
                                ? CodeWorkspaceDocument.Stat(
                                    document.Read(nodeId)
                                        ?? throw new CodeServiceException(
                                            "FileNotFound",
                                            "Code workspace not found."
                                        )
                                )
                                : await Fs(
                                context,
                                "stat",
                                new JsonObject { ["path"] = Target(context) },
                                () => CodeFileService.StatFile(Target(context))
                            )
                        )
                )
        );
        app.MapGet(
            "/api/vscode-web/fs/read-directory",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        var home = context.Request.Query["path"].FirstOrDefault() == CodeFileOperations.HomeDirectory;
                        await Json(
                            context,
                            AgentTarget(context) is { } file ? file.List() : await Fs(
                                context,
                                "read-directory",
                                new JsonObject { ["path"] = home ? CodeFileOperations.HomeDirectory : Target(context) },
                                () => home ? CodeFileOperations.ReadHomeDirectory() : CodeFileService.ReadDirectory(Target(context))
                            )
                        );
                    }
                )
        );
        app.MapPut(
            "/api/vscode-web/fs/write-file",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        var create = CodeFileService.Bool(
                            JsonValue.Create(context.Request.Query["create"].FirstOrDefault())
                        );
                        var overwrite = CodeFileService.Bool(
                            JsonValue.Create(context.Request.Query["overwrite"].FirstOrDefault())
                        );
                        if (AgentTarget(context) is { } file)
                        {
                            await Json(context, await file.WriteAsync(context, create, overwrite));
                            return;
                        }
                        if (WorkspaceTarget(context) is var (document, nodeId))
                        {
                            await Json(
                                context,
                                await WriteWorkspaceAsync(
                                    context,
                                    document,
                                    nodeId,
                                    create,
                                    overwrite
                                )
                            );
                            return;
                        }
                        var path = Target(context);
                        RequireNode(NodeId(context));
                        if (context.Request.ContentLength > CodeFileService.MaxFileBytes)
                            throw new CodeServiceException(
                                "PayloadTooLarge",
                                "Content exceeds the Code write limit."
                            );
                        if (
                            context.Features.Get<IHttpMaxRequestBodySizeFeature>() is
                            { IsReadOnly: false } size
                        )
                            size.MaxRequestBodySize = CodeFileService.MaxFileBytes + 1;
                        JsonObject result;
                        if (NodeId(context) == "master")
                            result = await CodeFileService.WriteFileAsync(
                                path,
                                context.Request.Body,
                                create,
                                overwrite,
                                context.RequestAborted
                            );
                        else
                        {
                            var bytes = await CodeFileService.ReadBoundedAsync(
                                context.Request.Body,
                                CodeFileService.MaxFileBytes,
                                context.RequestAborted
                            );
                            result = await nodes.RequestServiceAsync(
                                NodeId(context),
                                "vscode-fs",
                                "write-file",
                                new()
                                {
                                    ["path"] = path,
                                    ["contentBase64"] = Convert.ToBase64String(bytes),
                                    ["create"] = create,
                                    ["overwrite"] = overwrite,
                                },
                                context.RequestAborted
                            );
                        }
                        await Json(context, result);
                    }
                )
        );
        app.MapPost(
            "/api/vscode-web/fs/create-directory",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        var body = await Body(context);
                        if (AgentTarget(context) is { } file)
                        {
                            await Json(context, await file.MutateAsync("create-directory", body, context.RequestAborted));
                            return;
                        }
                        var path = Target(context, body);
                        await Json(
                            context,
                            await Fs(
                                context,
                                "create-directory",
                                new() { ["path"] = path },
                                () => CodeFileService.CreateDirectory(path),
                                body
                            )
                        );
                    }
                )
        );
        app.MapPost(
            "/api/vscode-web/fs/delete",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        var body = await Body(context);
                        if (AgentTarget(context) is { } file)
                        {
                            await Json(context, await file.MutateAsync("delete", body, context.RequestAborted));
                            return;
                        }
                        var path = Target(context, body);
                        var recursive = CodeFileService.Bool(body["recursive"]);
                        await Json(
                            context,
                            await Fs(
                                context,
                                "delete",
                                new() { ["path"] = path, ["recursive"] = recursive },
                                () => CodeFileService.Delete(path, recursive),
                                body
                            )
                        );
                    }
                )
        );
        app.MapPost(
            "/api/vscode-web/fs/rename",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        var body = await Body(context);
                        if (AgentTarget(context) is { } file)
                        {
                            await Json(context, await file.MutateAsync("rename", body, context.RequestAborted));
                            return;
                        }
                        var oldPath = CodeFileService.PathValue(Text(body, "oldPath"));
                        var newPath = CodeFileService.PathValue(Text(body, "newPath"));
                        var overwrite = CodeFileService.Bool(body["overwrite"]);
                        await Json(
                            context,
                            await Fs(
                                context,
                                "rename",
                                new()
                                {
                                    ["path"] = oldPath,
                                    ["newPath"] = newPath,
                                    ["overwrite"] = overwrite,
                                },
                                () => CodeFileService.Rename(oldPath, newPath, overwrite),
                                body
                            )
                        );
                    }
                )
        );
        app.MapGet(
            "/api/vscode-web/git/status",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        RequireNode(NodeId(context));
                        await Json(
                            context,
                            NodeId(context) == "master"
                                ? await CodeGitService.StatusAsync(
                                    GitTarget(context),
                                    context.RequestAborted
                                )
                                : await Git(
                                    context,
                                    "status",
                                    new() { ["workspace"] = GitTarget(context) }
                                )
                        );
                    }
                )
        );
        app.MapGet(
            "/api/vscode-web/git/commit",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        RequireNode(NodeId(context));
                        context.Response.Headers.CacheControl = "no-store";
                        await Json(
                            context,
                            NodeId(context) == "master"
                                ? await CodeGitService.CommitAsync(
                                    GitTarget(context),
                                    context.Request.Query["id"].FirstOrDefault(),
                                    context.RequestAborted
                                )
                                : await Git(
                                    context,
                                    "commit",
                                    new()
                                    {
                                        ["workspace"] = GitTarget(context),
                                        ["id"] = context.Request.Query["id"].FirstOrDefault(),
                                    },
                                    2
                                )
                        );
                    }
                )
        );
        app.MapGet(
            "/api/vscode-web/git/content",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        RequireNode(NodeId(context));
                        var bytes =
                            NodeId(context) == "master"
                                ? await CodeGitService.ContentAsync(
                                    GitTarget(context),
                                    context.Request.Query["path"].FirstOrDefault(),
                                    context.Request.Query["side"].FirstOrDefault(),
                                    context.Request.Query["ref"].FirstOrDefault(),
                                    context.RequestAborted
                                )
                                : Binary(
                                    await nodes.RequestServiceAsync(
                                        NodeId(context),
                                        "vscode-git",
                                        "content",
                                        new()
                                        {
                                            ["workspace"] = GitTarget(context),
                                            ["path"] = context
                                                .Request.Query["path"]
                                                .FirstOrDefault(),
                                            ["side"] =
                                                context.Request.Query["side"].FirstOrDefault()
                                                ?? "base",
                                            ["ref"] = context.Request.Query["ref"].FirstOrDefault(),
                                        },
                                        context.RequestAborted
                                    ),
                                    10 * 1024 * 1024
                                );
                        context.Response.ContentType = "text/plain; charset=utf-8";
                        context.Response.Headers.CacheControl = "no-store";
                        await context.Response.Body.WriteAsync(bytes, context.RequestAborted);
                    }
                )
        );
        app.MapGet(
            RoutePath,
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        context.Response.Headers.CacheControl = "no-store";
                        context.Response.Headers.Vary = "Cookie";
                        context.Response.ContentType = "text/html; charset=utf-8";
                        if (!Prepared)
                        {
                            context.Response.StatusCode = 503;
                            await context.Response.WriteAsync(
                                UnavailableHtml(context),
                                context.RequestAborted
                            );
                        }
                        else
                            await context.Response.WriteAsync(
                                Bootstrap(context),
                                context.RequestAborted
                            );
                    }
                )
        );
        app.MapGet(
            "/vscode-web/callback",
            context =>
                context.Response.WriteAsync(
                    "<!doctype html><meta charset=\"utf-8\"><title>Foxwarm Code callback</title><script>window.close();</script>"
                )
        );
        app.MapGet(
            "/vscode-web/static/{**path}",
            context =>
                Guard(
                    context,
                    () =>
                        Static(
                            context,
                            CodeAssets,
                            AssetRoot,
                            context.Request.RouteValues["path"]?.ToString(),
                            workbench: true
                        )
                )
        ).DisableRateLimiting();
        foreach (
            var name in (
                hasPty
                    ? new[]
                    {
                        "foxwarm-fs",
                        "foxwarm-scm",
                        "foxwarm-webui",
                        "foxwarm-terminal",
                        "redhat-vscode-yaml",
                    }
                    : new[] { "foxwarm-fs", "foxwarm-scm", "foxwarm-webui", "redhat-vscode-yaml" }
            )
        )
        {
            var extension = "packages/vscode-web/" + name;
            app.MapGet(
                "/vscode-web/extensions/" + name + "/{**path}",
                context =>
                    Guard(
                        context,
                        () =>
                            Static(
                                context,
                                name == "redhat-vscode-yaml" ? CodeAssets : payloadAssets,
                                name == "redhat-vscode-yaml" ? YamlRoot : extension,
                                context.Request.RouteValues["path"]?.ToString()
                            )
                    )
            ).DisableRateLimiting();
        }
        app.MapGet(
            "/vscode-web/" + capabilityRoute + "/{**path}",
            context =>
                Guard(
                    context,
                    async () =>
                    {
                        if (
                            !Prepared
                            || !PreFile(context.Request.Path, out var file)
                            || !CodeAssets.Exists(file)
                        )
                        {
                            context.Response.StatusCode = 404;
                            return;
                        }
                        context.Response.Headers.CacheControl = "no-store";
                        if (Path.GetFileName(file) == "index.html")
                        {
                            context.Response.ContentType = "text/html; charset=utf-8";
                            await context.Response.WriteAsync(
                                PatchPre(
                                    await CodeAssets.ReadTextAsync(file, context.RequestAborted)
                                ),
                                context.RequestAborted
                            );
                        }
                        else
                            await CodeAssets.ServeAsync(context, file);
                    }
                )
        ).DisableRateLimiting();
    }

    private async Task Static(
        HttpContext context,
        HttpAssets assets,
        string root,
        string? relative,
        bool workbench = false
    )
    {
        var file = root + "/" + relative;
        if ((workbench && !Prepared) || !HttpAssets.ValidPath(relative) || !assets.Exists(file))
        {
            context.Response.StatusCode = 404;
            return;
        }
        if (workbench && relative == "out/vs/workbench/workbench.web.main.internal.js")
        {
            context.Response.ContentType = "text/javascript; charset=utf-8";
            context.Response.Headers.CacheControl = "no-store";
            await context.Response.WriteAsync(
                PatchWorkbench(await assets.ReadTextAsync(file, context.RequestAborted)),
                context.RequestAborted
            );
        }
        else
            // Code's own paths are unversioned; only bundler-hashed files (extension chunks and
            // fonts) are immutable.
            await assets.ServeAsync(context, file, immutableIfHashed: true);
    }
}
