using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Code;

internal sealed partial class CodeWorkbench
{
    private readonly PublicWebAddress publicAddress;
    private readonly string applicationRoot;
    private readonly string dataRoot;
    private readonly string? appConfig;
    private readonly string? modelsConfig;
    private readonly string extensionRoot;
    private readonly string installedAssets;
    private readonly HttpAssets payloadAssets;
    private readonly HttpAssets externalAssets;
    private readonly string defaultFolder;
    private readonly string workspacePath;
    private readonly bool hasPty;
    private readonly Foxwarm.Nodes.NodeProviderRegistry nodes;
    // The per-Node workspaces of a runtime without master; null where they are master files.
    private readonly CodeWorkspaceDocument? workspaces;
    private readonly IAgentStore? agentStore;
    private readonly object workspaceGate = new();
    private readonly string capabilityRoute =
        "webview/" + Convert.ToHexString(RandomNumberGenerator.GetBytes(24)).ToLowerInvariant();
    private static readonly JsonObject PrivacyDefaults = new()
    {
        ["redhat.telemetry.enabled"] = false,
        ["yaml.schemaStore.enable"] = false,
        ["yaml.kubernetesCRDStore.enable"] = false,
        ["yaml.extension.recommendations"] = false,
    };

    internal CodeWorkbench(SessionManager sessions, PublicWebAddress address, bool hasPty)
    {
        this.hasPty = hasPty;
        nodes = sessions.NodeProviders;
        agentStore = sessions.AgentStore;
        workspaces = nodes.MasterNode
            ? null
            : new CodeWorkspaceDocument(
                sessions.Storage.Documents.Open(StateDocumentName.CodeWorkspaces)
            );
        publicAddress = address;
        dataRoot = sessions.DataRoot;
        var config = sessions.Models.ConfigurationOwner;
        applicationRoot =
            config?.Paths.ApplicationRoot
            ?? Path.TrimEndingDirectorySeparator(Path.GetFullPath(AppContext.BaseDirectory));
        var resources = config?.Paths.ResourceRoot ?? AppContext.BaseDirectory;
        appConfig = config?.Documents.PhysicalPath(ConfigDocumentName.Config);
        modelsConfig = config?.Documents.PhysicalPath(ConfigDocumentName.Models);
        payloadAssets = new HttpAssets(resources, additionalPack: HttpAssets.CodePack);
        externalAssets = new HttpAssets(applicationRoot, HttpAssets.CodePack);
        extensionRoot = Path.Combine(resources, "packages", "vscode-web");
        installedAssets = Path.Combine(applicationRoot, "packages", "vscode-web", "assets");
        defaultFolder = FoxwarmUri(applicationRoot);
        workspacePath = Path.Combine(dataRoot, "state", "vscode-web", "foxwarm.code-workspace");
    }

    // Payload Code wins over the separately installed optional component. Lookup is
    // live, so installing a pack or preparing loose assets needs only a browser reload.
    private bool PayloadHasCode =>
        payloadAssets.Exists(AssetRoot + "/out/nls.messages.js")
        || Directory.Exists(Path.Combine(extensionRoot, "assets", "vscode-web"));
    private HttpAssets CodeAssets => PayloadHasCode ? payloadAssets : externalAssets;
    private string Assets => PayloadHasCode ? Path.Combine(extensionRoot, "assets") : installedAssets;
    internal const string RoutePath = "/vscode-web";
    private const string AssetRoot = HttpAssets.CodePrefix + "/vscode-web";
    private const string YamlRoot = HttpAssets.CodePrefix + "/extensions/redhat.vscode-yaml";

    internal bool Prepared =>
        new[]
        {
            "out/nls.messages.js",
            "out/vs/workbench/workbench.web.main.internal.css",
            "out/vs/workbench/workbench.web.main.internal.js",
        }.All(file => CodeAssets.Exists(AssetRoot + "/" + file));
    private bool HasYaml => CodeAssets.Exists(YamlRoot + "/package.json");

    internal JsonObject Roots()
    {
        static JsonObject Descriptor(string path) =>
            new() { ["nodeId"] = "master", ["path"] = CodeNativePaths.Transport(path) };
        // The App and Data commands and the YAML associations name master paths.
        if (!nodes.MasterNode)
            return new()
            {
                ["version"] = 1,
                ["roots"] = new JsonObject(),
                ["configFiles"] = null,
            };
        return new()
        {
            ["version"] = 1,
            ["roots"] = new JsonObject
            {
                ["app"] = Descriptor(applicationRoot),
                ["data"] = Descriptor(dataRoot),
            },
            ["configFiles"] = appConfig is null || modelsConfig is null ? null : new JsonObject
            {
                ["app"] = Descriptor(appConfig),
                ["models"] = Descriptor(modelsConfig),
            },
        };
    }

    internal static string FoxwarmUri(string path) =>
        "foxwarm://node+master"
        + string.Join('/', CodeNativePaths.Transport(path).Split('/').Select(Uri.EscapeDataString));

    private static JsonObject UriParts(string text)
    {
        if (text.StartsWith("foxwarm://", StringComparison.Ordinal))
        {
            var match = Regex.Match(text, "^foxwarm://([^/?#]+)([^?#]*)(?:\\?([^#]*))?(?:#(.*))?$");
            if (!match.Success)
                throw new CodeServiceException("InvalidPath", "Invalid Code workspace URI.");
            return new()
            {
                ["scheme"] = "foxwarm",
                ["authority"] = match.Groups[1].Value,
                // Official foxwarm URI readers decode each path segment once.
                ["path"] = match.Groups[2].Value.Length > 0 ? match.Groups[2].Value : "/",
                ["query"] = match.Groups[3].Value,
                ["fragment"] = match.Groups[4].Value,
            };
        }
        if (!Uri.TryCreate(text, UriKind.Absolute, out var uri))
            throw new CodeServiceException("InvalidPath", "Invalid Code workspace URI.");
        return new()
        {
            ["scheme"] = uri.Scheme,
            ["authority"] = uri.Authority,
            ["path"] = uri.AbsolutePath,
            ["query"] = uri.Query.TrimStart('?'),
            ["fragment"] = uri.Fragment.TrimStart('#'),
        };
    }

    private string NodeWorkspacePath(string nodeId) =>
        Path.Combine(
            Path.GetDirectoryName(workspacePath)!,
            "node-" + Uri.EscapeDataString(nodeId) + ".code-workspace"
        );

    private static string FolderNode(string uri)
    {
        var parts = UriParts(uri);
        var authority = parts["authority"]!.GetValue<string>();
        var nodeId =
            authority.StartsWith("node+", StringComparison.Ordinal)
                ? Uri.UnescapeDataString(authority[5..])
            : authority == "node"
                ? Uri.UnescapeDataString(parts["path"]!.GetValue<string>().Split('/')[1])
            : "master";
        Foxwarm.Nodes.NodeProviderRegistry.ValidateId(nodeId);
        return nodeId;
    }

    private static void WriteWorkspace(string path, JsonObject workspace) =>
        new AtomicJsonFile(Path.GetDirectoryName(path)!, Path.GetFileName(path)).WriteTextPayload(
            workspace.ToJsonText(indented: true),
            default
        );

    internal static Dictionary<string, JsonNode?[]> LegacyWorkspaceFolders(JsonObject legacy)
    {
        var groups = (legacy["folders"]?.AsArray() ?? new JsonArray())
            .GroupBy(folder =>
                folder?["uri"] is JsonValue uri ? FolderNode(uri.GetValue<string>()) : "master"
            )
            .ToDictionary(group => group.Key, group => group.ToArray());
        if (groups.Count == 0)
            groups["master"] = Array.Empty<JsonNode?>();
        return groups;
    }

    internal static JsonObject NodeWorkspace(
        JsonObject? existing,
        JsonObject legacy,
        JsonNode?[] group
    )
    {
        var workspace = (existing ?? legacy).DeepClone().AsObject();
        var folders = existing != null ? workspace["folders"]!.AsArray() : new JsonArray();
        foreach (var folder in group)
            if (!folders.Any(item => JsonNode.DeepEquals(item, folder)))
                folders.Add(folder!.DeepClone());
        if (folders.Parent == null)
            workspace["folders"] = folders;
        return workspace;
    }

    private void MigrateWorkspace()
    {
        if (!File.Exists(workspacePath))
            return;
        var legacy = JsonNode.Parse(File.ReadAllText(workspacePath))!.AsObject();
        foreach (var (nodeId, group) in LegacyWorkspaceFolders(legacy))
        {
            var destination = NodeWorkspacePath(nodeId);
            var existing = File.Exists(destination)
                ? JsonNode.Parse(File.ReadAllText(destination))!.AsObject()
                : null;
            WriteWorkspace(destination, NodeWorkspace(existing, legacy, group));
        }
        File.Move(workspacePath, workspacePath + ".migrated", true);
    }

    private string Workspace(string folder, string nodeId, bool seedFolder)
    {
        if (!folder.StartsWith("foxwarm://", StringComparison.Ordinal))
            throw new CodeServiceException(
                "InvalidPath",
                "folderUri must use the foxwarm:// scheme."
            );
        _ = UriParts(folder);
        if (workspaces is not null)
            return DocumentWorkspace(folder, nodeId, seedFolder);
        var targetPath = NodeWorkspacePath(nodeId);
        lock (workspaceGate)
        {
            MigrateWorkspace();
            if (!File.Exists(targetPath))
            {
                WriteWorkspace(
                    targetPath,
                    new JsonObject
                    {
                        ["folders"] = seedFolder
                            ? new JsonArray(new JsonObject { ["uri"] = folder })
                            : new JsonArray(),
                        ["settings"] = PrivacyDefaults.DeepClone(),
                    }
                );
            }
            else
            {
                try
                {
                    if (JsonNode.Parse(File.ReadAllText(targetPath)) is JsonObject workspace)
                    {
                        var settings = workspace["settings"] as JsonObject;
                        var changed = settings is null;
                        if (settings is null)
                            workspace["settings"] = settings = new();
                        foreach (var setting in PrivacyDefaults)
                            if (!settings.ContainsKey(setting.Key))
                            {
                                settings[setting.Key] = setting.Value!.DeepClone();
                                changed = true;
                            }
                        if (changed)
                            WriteWorkspace(targetPath, workspace);
                    }
                }
                catch (System.Text.Json.JsonException)
                { /* Keep malformed persisted workspaces for Code to report. */
                }
            }
        }
        return FoxwarmUri(targetPath);
    }

    // The same bootstrap and privacy-default backfill as the file store, in one document entry.
    private string DocumentWorkspace(string folder, string nodeId, bool seedFolder)
    {
        RequireNode(nodeId);
        workspaces!.Update(
            nodeId,
            current =>
            {
                if (current is null)
                    return new JsonObject
                    {
                        ["folders"] = seedFolder
                            ? new JsonArray(new JsonObject { ["uri"] = folder })
                            : new JsonArray(),
                        ["settings"] = PrivacyDefaults.DeepClone(),
                    }.ToJsonText(indented: true);
                try
                {
                    if (JsonNode.Parse(current.Text) is not JsonObject workspace)
                        return null;
                    var settings = workspace["settings"] as JsonObject;
                    var changed = settings is null;
                    if (settings is null)
                        workspace["settings"] = settings = new();
                    foreach (var setting in PrivacyDefaults)
                        if (!settings.ContainsKey(setting.Key))
                        {
                            settings[setting.Key] = setting.Value!.DeepClone();
                            changed = true;
                        }
                    return changed ? workspace.ToJsonText(indented: true) : null;
                }
                catch (System.Text.Json.JsonException)
                {
                    // Keep malformed persisted workspaces for Code to report.
                    return null;
                }
            }
        );
        return CodeWorkspaceDocument.WorkspaceUri(nodeId);
    }

    /// <summary>Refuses master where there is no master Node, before any local effect.</summary>
    private void RequireNode(string nodeId)
    {
        if (nodeId == "master" && !nodes.MasterNode)
            throw MasterUnavailable();
    }

    internal static CodeServiceException MasterUnavailable() =>
        new("UnsupportedNode", RuntimeCapabilities.MasterUnavailable().Message);

    internal string Bootstrap(HttpContext context)
    {
        var address = publicAddress;
        var origin = address.Origin;
        var member = Channels.WebUi.MemberNodeAccess.For(context);
        var agentWorkspace = context.Request.Query.ContainsKey("agentFiles");
        if (agentWorkspace && context.Request.Query.ContainsKey("nodeId"))
            throw new CodeServiceException("InvalidPath", "Choose one Code workspace.");
        if (agentWorkspace && agentStore is null)
            throw new CodeServiceException("UnsupportedOperation", "No Agent store is available.");
        var persistentWorkspace = agentWorkspace ||
            context.Request.Query.ContainsKey("nodeId")
            || context.Request.Query["embedded"] == "true";
        var folder =
            context
                .Request.Query[persistentWorkspace ? "initialFolderUri" : "folderUri"]
                .FirstOrDefault() ?? defaultFolder;
        if (!folder.StartsWith("foxwarm://", StringComparison.Ordinal))
            throw new CodeServiceException(
                "InvalidPath",
                "folderUri must use the foxwarm:// scheme."
            );
        var nodeId = agentWorkspace ? CodeWorkspaceDocument.AgentFilesKey : context.Request.Query["nodeId"].FirstOrDefault() ?? FolderNode(folder);
        if (agentWorkspace)
        {
            if (!folder.StartsWith("foxwarm://agent-files/", StringComparison.Ordinal)) folder = "foxwarm://agent-files/";
        }
        else
        {
            Foxwarm.Nodes.NodeProviderRegistry.ValidateId(nodeId);
            RequireNode(nodeId);
            if (FolderNode(folder) != nodeId)
                folder = "foxwarm://node+" + Uri.EscapeDataString(nodeId) + "/";
        }
        if (member is not null)
        {
            persistentWorkspace = false;
            var path = CodeNativePaths.Transport(member.Cwd);
            folder = "foxwarm://node+" + Uri.EscapeDataString(member.NodeId)
                + string.Join('/', path.Split('/').Select(Uri.EscapeDataString));
        }
        var route = address.Prefix.ToUriComponent() + RoutePath;
        var baseUrl = origin + route + "/static";
        var extensions = new JsonArray();
        void Add(string name) => extensions.Add(UriParts(origin + route + "/extensions/" + name));
        Add("foxwarm-fs");
        if (member?.Git != false) Add("foxwarm-scm");
        if (member is null) Add("foxwarm-webui");
        if (hasPty && !agentWorkspace && member?.Terminal != false) Add("foxwarm-terminal");
        if (member is null && HasYaml) Add("redhat-vscode-yaml");
        var configuration = new JsonObject
        {
            [persistentWorkspace ? "workspaceUri" : "folderUri"] = UriParts(
                persistentWorkspace
                    ? Workspace(
                        folder,
                        nodeId,
                        context.Request.Query.ContainsKey("initialFolderUri")
                            || !context.Request.Query.ContainsKey("nodeId")
                    )
                    : folder
            ),
            ["callbackRoute"] = route + "/callback",
            ["productConfiguration"] = new JsonObject
            {
                ["enableTelemetry"] = false,
                ["webEndpointUrlTemplate"] = baseUrl,
                ["webviewContentExternalBaseUrlTemplate"] =
                    origin + route + "/" + capabilityRoute + "/{{uuid}}/",
            },
            ["additionalBuiltinExtensions"] = extensions,
            ["configurationDefaults"] = new JsonObject { ["window.menuBarVisibility"] = "visible" },
        };
        foreach (var setting in PrivacyDefaults)
            configuration["configurationDefaults"]![setting.Key] = setting.Value!.DeepClone();
        return WorkbenchTemplate
            .Replace("@@INITIALTHEME@@", InitialThemeStyle(context))
            .Replace("@@CONFIGURATION@@", WebUtility.HtmlEncode(configuration.ToJsonText()))
            .Replace(
                "@@ASSETBASE@@",
                context.Request.Path.Value?.EndsWith('/') == true ? "./static" : route + "/static"
            )
            .Replace("@@BASEURL@@", JsonValue.Create(baseUrl)!.ToHtmlJson())
            .Replace("@@WEBVIEWROUTE@@", JsonValue.Create(capabilityRoute)!.ToHtmlJson())
            .Replace("@@CALLBACK@@", JsonValue.Create(route + "/callback")!.ToHtmlJson())
            .Replace("@@WORKSESSION@@", member is null ? "null" : new JsonObject
            {
                ["sessionId"] = member.SessionId,
                ["nodeId"] = member.NodeId,
            }.ToHtmlJson());
    }

    private static (string? Color, bool Dark) InitialThemeFromCookie(HttpContext context)
    {
        var raw = context.Request.Cookies["foxwarm_canvas"];
        if (raw is null || (raw.Length != 6 && raw.Length != 8) || !raw.All(Uri.IsHexDigit))
            return (null, false);
        var r = Convert.ToInt32(raw[..2], 16);
        var g = Convert.ToInt32(raw[2..4], 16);
        var b = Convert.ToInt32(raw[4..6], 16);
        var dark = (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128;
        return ("#" + raw.ToLowerInvariant(), dark);
    }

    private static string InitialThemeStyle(HttpContext context)
    {
        var (color, dark) = InitialThemeFromCookie(context);
        if (color is not null)
            return $"<style id=\"foxwarm-code-initial-theme\" class=\"initialShellColors\">:root,body{{color-scheme:{(dark ? "dark" : "light")};background-color:{color}}}</style>";
        return "<style id=\"foxwarm-code-initial-theme\" class=\"initialShellColors\">:root,body{color-scheme:light dark;background-color:#f6f3ef}@media (prefers-color-scheme:dark){:root,body{background-color:#24262a}}</style>";
    }

    private static readonly string WorkbenchTemplate = ReadResource("workbench.html")
        .Replace("@@WORKBENCHFRAME@@", ReadResource("workbenchFrame.js"));

    private static string ReadResource(string name)
    {
        using var resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("Foxwarm.Code." + name)!;
        using var reader = new StreamReader(resource);
        return reader.ReadToEnd();
    }

    private static string PatchWorkbench(string source)
    {
        // Upstream minification changes names; retain the supported helper shape instead.
        var functionMatch = Regex.Match(
            source,
            """async function [A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*\)\{if\(!crypto\.subtle\)throw new Error\("'crypto\.subtle' is not available[^;]+;[\s\S]*?return [A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*\)\}""",
            RegexOptions.ECMAScript
        );
        if (!functionMatch.Success)
            throw new CodeServiceException(
                "Unavailable",
                "Code webview assets do not match the supported workbench."
            );
        var original = functionMatch.Value;
        var patched = new Regex("""if\(!crypto\.subtle\)throw new Error\("[^\"]+"\);""").Replace(
            original,
            "",
            1
        );
        patched = new Regex(
            """crypto\.subtle\.digest\("sha-256",([A-Za-z_$][\w$]*)\)""",
            RegexOptions.ECMAScript
        ).Replace(
            patched,
            "(crypto.subtle ? crypto.subtle.digest(\"sha-256\",$1) : globalThis.__foxwarmSha256Digest(\"sha-256\",$1))",
            1
        );
        if (patched == original || !patched.Contains("__foxwarmSha256Digest"))
            throw new CodeServiceException(
                "Unavailable",
                "Code webview hash fallback is incompatible with these assets."
            );
        source =
            source[..functionMatch.Index]
            + patched
            + source[(functionMatch.Index + original.Length)..];
        var clipboardMatch = Regex.Match(
            source,
            """async hasResources\(\)\{try\{let ([A-Za-z_$][\w$]*)=await ([A-Za-z_$][\w$]*)\(\)\.navigator\.clipboard\.read\(\);""",
            RegexOptions.ECMAScript
        );
        if (!clipboardMatch.Success)
            throw new CodeServiceException(
                "Unavailable",
                "Code Explorer clipboard assets are incompatible."
            );
        var clipboard =
            "async hasResources(){if(/Firefox\\//.test(navigator.userAgent))return this.resources.length>0;try{let "
            + clipboardMatch.Groups[1].Value
            + "=await "
            + clipboardMatch.Groups[2].Value
            + "().navigator.clipboard.read();";
        return source[..clipboardMatch.Index]
            + clipboard
            + source[(clipboardMatch.Index + clipboardMatch.Length)..];
    }

    private static string PatchPre(string source)
    {
        const string flag =
            "const disableServiceWorker = searchParams.has('disableServiceWorker');";
        const string fallback =
            "const disableServiceWorker = searchParams.has('disableServiceWorker') || !window.isSecureContext || (() => { try { return new URL(searchParams.get('parentOrigin')).origin === window.location.origin; } catch { return false; } })();";
        const string check =
            "if (new URL(parentOrigin).origin === new URL(location.href).origin) {\n\t\t\t\t\treturn start(parentOrigin);\n\t\t\t\t}";
        var html = source
            .Replace(flag, fallback)
            .Replace(
                "if (hostname === parentOriginHash || hostname.startsWith(parentOriginHash + '.')) {",
                "if (new URL(parentOrigin).origin === new URL(location.href).origin || hostname === parentOriginHash || hostname.startsWith(parentOriginHash + '.')) {"
            );
        html = Regex.Replace(
            html,
            "(const hostname = location\\.hostname;)\\s*(if \\(!crypto\\.subtle\\) \\{)",
            "$1\n\n\t\t\t\t" + check + "\n\n\t\t\t\t$2"
        );
        var script = Regex.Match(html, "<script async type=\"module\">([\\s\\S]*?)</script>");
        if (!html.Contains(fallback) || !html.Contains(check) || !script.Success)
            throw new CodeServiceException(
                "Unavailable",
                "Code webview bootstrap assets are incompatible."
            );
        var hash = Convert.ToBase64String(
            SHA256.HashData(Encoding.UTF8.GetBytes(script.Groups[1].Value))
        );
        var updated = Regex.Replace(
            html,
            "script-src 'sha256-[^']+' 'self'",
            "script-src 'sha256-" + hash + "' 'self'"
        );
        if (updated == html)
            throw new CodeServiceException(
                "Unavailable",
                "Code webview CSP assets are incompatible."
            );
        return updated;
    }
}
