using System.Formats.Tar;
using System.IO.Compression;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Nodes;

internal sealed partial class NodeBootstrap(
    NodeConnectionHub hub,
    PublicWebAddress address,
    bool hasConfiguredUrl = true,
    bool usePublicTemplateUrl = false
)
{
    private static readonly string[] Templates =
    [
        "run-shell.sh",
        "run-shell.ps1",
        "run.sh",
        "run-docker.sh",
        "run-interactive.sh",
        "run.ps1",
        "docker-compose.yaml",
        "start-sandbox-node.sh",
    ];
    internal static string NativeDownloadUrl =>
        $"https://foxwarm.net/downloads/native-cli-node-latest-v{NodeConnectionHub.CurrentProtocolVersion}.tar.gz";

    internal static string NativePlatformDownloadUrl(string platform, string extension) =>
        $"https://foxwarm.net/downloads/native-cli-node-{platform}-latest-v{NodeConnectionHub.CurrentProtocolVersion}.{extension}";

    /// <summary>
    /// The Foxwarm Node desktop app downloads on the Main protocol channel, so a Main only links an
    /// app that speaks its protocol.
    /// </summary>
    internal static JsonObject AppDownloads() =>
        new()
        {
            ["windows"] =
                $"https://foxwarm.net/downloads/foxwarm-node-win-x64-setup-latest-v{NodeConnectionHub.CurrentProtocolVersion}.exe",
            ["macos"] =
                $"https://foxwarm.net/downloads/foxwarm-node-osx-arm64-latest-v{NodeConnectionHub.CurrentProtocolVersion}.zip",
        };

    private static readonly string[] Sources =
    [
        "packages/shared",
        "packages/cli-node",
        "packages/cli-node-runtime",
    ];

    internal static bool IsPublicPath(PathString path) =>
        path == "/node/browser-extension.zip"
        || path == "/node/browser-extension-firefox.zip"
        || path == "/node/source.tar.gz"
        || Templates.Any(name => path == "/node/" + name)
        || path == "/node/run-cli-node.sh";

    private string InstructionBaseUrl =>
        hasConfiguredUrl
            ? address.BaseUrl.TrimEnd('/')
            : $"http://YOUR_MASTER:{new Uri(address.Origin).Port}";

    private static string Quote(string value) => "'" + value.Replace("'", "'\"'\"'") + "'";

    private static string PowerShellQuote(string value) => "'" + value.Replace("'", "''") + "'";

    private static string ComposeQuote(string value) => "'" + value.Replace("'", "\\'") + "'";

    /// <summary>
    /// Bare-metal installation roots used when the caller gives none, by command key. Both are in
    /// the home directory of the user who runs the command, so the generated command needs no
    /// sudo; run.sh expands the leading <c>~</c> on the Node's machine and the command keeps it quoted.
    /// </summary>
    internal const string LinuxInstallDirectory = "~/foxwarm-node";
    internal const string MacInstallDirectory = "~/foxwarm-node";
    /// <summary>The Linux default before 2026-12-18, where Nodes without reported launch facts were installed.</summary>
    internal const string EarlierLinuxInstallDirectory = "/opt/foxwarm-node";

    internal JsonObject Commands(
        string? baseUrl = null,
        string? id = null,
        string? directory = null,
        string? authToken = null,
        bool storedCredentials = false,
        JsonObject? launch = null
    )
    {
        var url = baseUrl is null ? InstructionBaseUrl : NormalizeBaseUrl(baseUrl);
        var shellId = id ?? "my-shell";
        id ??= "my-node";
        ApprovedNodeRegistry.ValidateId(id);
        if (directory is not null && (directory.Length == 0 || directory.Any(c => c is '\0' or '\r' or '\n')))
            throw new InvalidDataException("Enter an installation directory.");
        // An explicit directory applies to every platform; otherwise each platform keeps its default.
        var macDirectory = directory ?? MacInstallDirectory;
        directory ??= LinuxInstallDirectory;
        string Download(string name) =>
            "curl -fsSL " + Quote(url + "/node/" + name) + " | bash -s --";
        var credential = authToken ?? (storedCredentials ? "" : hub.Registry.PairingToken);
        var arguments =
            " --host="
            + Quote(url)
            + (storedCredentials ? "" : (authToken is null ? " --pairing=" : " --auth-token=") + Quote(credential))
            + " --node-id="
            + Quote(id);
        var stateDir = launch?["stateDir"]?.GetValue<string>();
        var sourceDir = launch?["sourceDir"]?.GetValue<string>();
        var directoryPrefix = launch?["installDir"] is null ? "" : "cd " + Quote(directory) + " && ";
        var pathArgs = (stateDir is null ? "" : " --state-dir=" + Quote(stateDir))
            + (sourceDir is null ? "" : " --source-dir=" + Quote(sourceDir));
        return new JsonObject
        {
            ["baseUrl"] = url,
            ["defaultInstallDirs"] = new JsonObject
            {
                ["bareMetal"] = LinuxInstallDirectory,
                ["macos"] = MacInstallDirectory,
            },
            ["commands"] = new JsonObject
            {
                ["shell"] = ShellCommand(url, shellId, authToken ?? "YOUR_PER_NODE_AUTH_TOKEN"),
                ["windowsShell"] =
                    PowerShellDownload(url, "run-shell.ps1")
                    + " -HostUrl "
                    + PowerShellQuote(url)
                    + " -AuthToken "
                    + PowerShellQuote(authToken ?? "YOUR_PER_NODE_AUTH_TOKEN")
                    + " -NodeId "
                    + PowerShellQuote(shellId),
                ["bareMetal"] = Download("run.sh") + " --dir=" + Quote(directory) + arguments,
                ["bareMetalBackground"] =
                    Download("run.sh") + " --dir=" + Quote(directory) + arguments + " -d",
                ["bareMetalInstall"] =
                    Download("run.sh") + " --dir=" + Quote(directory) + arguments + " --install",
                ["macos"] = Download("run.sh") + " --dir=" + Quote(macDirectory) + arguments,
                ["macosBackground"] =
                    Download("run.sh") + " --dir=" + Quote(macDirectory) + arguments + " -d",
                ["docker"] = directoryPrefix + Download("run-docker.sh") + arguments
                    + (stateDir is null ? "" : " --state-dir=" + Quote(stateDir))
                    + (launch?["composeFile"] is null ? "" : " --compose-file=" + Quote(launch["composeFile"]!.GetValue<string>()))
                    + (launch?["envFile"] is null ? "" : " --env-file=" + Quote(launch["envFile"]!.GetValue<string>())),
                ["interactive"] = directoryPrefix + Download("run-interactive.sh") + arguments + pathArgs,
                ["manualCompose"] =
                    "curl -fsSL "
                    + Quote(url + "/node/docker-compose.yaml")
                    + " -o docker-compose.yaml\numask 077\ncat > .env <<'FOXWARM_NODE_ENV'\n"
                    + "NODE_HOST="
                    + ComposeQuote(url)
                    + "\nNODE_SOURCE_URL="
                    + ComposeQuote(url + "/node/source.tar.gz")
                    + "\nNODE_PAIRING_TOKEN="
                    + ComposeQuote(authToken is null ? credential : "")
                    + "\nNODE_AUTH_TOKEN="
                    + ComposeQuote(authToken ?? "")
                    + "\nNODE_ID="
                    + ComposeQuote(id)
                    + "\nNODE_DATA_DIR=./data\nFOXWARM_NODE_ENV\nchmod 600 .env\n\ndocker compose up -d --build",
                ["windows"] =
                    (launch is null ? "" : "& { Set-Location -LiteralPath " + PowerShellQuote(directory) + " -ErrorAction Stop; ")
                    + PowerShellDownload(url, "run.ps1")
                    + " -HostUrl "
                    + PowerShellQuote(url)
                    + (storedCredentials ? "" : (authToken is null ? " -Pairing " : " -AuthToken ") + PowerShellQuote(credential))
                    + " -NodeId "
                    + PowerShellQuote(id)
                    + (launch is null ? "" : " -StateDir " + PowerShellQuote(stateDir ?? directory.TrimEnd('\\', '/') + "\\data")
                        + " -SourceDir " + PowerShellQuote(sourceDir ?? directory.TrimEnd('\\', '/') + "\\foxwarm-node"))
                    + (SessionWait.Text(launch?["mode"]) == "interactive" ? " -Interactive" : "")
                    + (launch is null ? "" : " }"),
            },
        };
    }

    internal static JsonObject AndroidPairing(string baseUrl, string nodeId, string authToken) =>
        new()
        {
            ["type"] = "foxwarm-node",
            ["version"] = 1,
            ["baseUrl"] = baseUrl,
            ["nodeId"] = nodeId,
            ["authToken"] = authToken,
        };

    // Browser command suggestions and downloaded-script defaults have different owners.
    internal static string OnboardingBaseUrl(JsonObject body, string? configured)
    {
        var raw =
            body.ContainsKey("baseUrl") ? body["baseUrl"]
            : configured is { Length: > 0 } ? JsonValue.Create(configured)
            : body["fallbackUrl"];
        if (raw is not JsonValue value || !value.TryGetValue<string>(out var text))
            throw new InvalidDataException("Enter an address reachable from the new Node.");
        return NormalizeBaseUrl(text);
    }

    private static string NormalizeBaseUrl(string input)
    {
        var url = input.Trim();
        if (
            url.Any(c => c <= '\x1f' || c == '\x7f')
            || url.Contains('\\')
            || url.Contains('?')
            || url.Contains('#')
            || !System.Text.RegularExpressions.Regex.IsMatch(
                url,
                "^https?://",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase
            )
            || !Uri.TryCreate(url, UriKind.Absolute, out var parsed)
            || parsed.Host.Length == 0
            || parsed.UserInfo.Length > 0
        )
            throw new InvalidDataException(
                "Enter an HTTP or HTTPS address without a username, password, query, or fragment."
            );
        return parsed.AbsoluteUri.TrimEnd('/');
    }

    internal static string InferRequestBaseUrl(HttpRequest request)
    {
        static string? First(string? value) =>
            value?.Split(',')[0].Trim() is { Length: > 0 } first ? first : null;
        static string? Protocol(string? value) =>
            value?.ToLowerInvariant() is "http" or "https" ? value.ToLowerInvariant() : null;
        var host =
            First(request.Headers["X-Forwarded-Host"].FirstOrDefault())
            ?? First(request.Headers.Host.FirstOrDefault());
        if (
            host is null
            || !System.Text.RegularExpressions.Regex.IsMatch(host, "^[A-Za-z0-9.\\-:\\[\\]]+$")
        )
            return "";
        var protocol =
            Protocol(First(request.Headers["X-Forwarded-Proto"].FirstOrDefault()))
            ?? Protocol(request.Scheme)
            ?? "http";
        return protocol + "://" + host;
    }

    private string? TemplateBaseUrl(HttpRequest request)
    {
        if (!usePublicTemplateUrl)
            return InferRequestBaseUrl(request);
        if (hasConfiguredUrl)
            return address.BaseUrl.TrimEnd('/');

        // Both tenant listeners preserve the original HTTP Host. The mesh address, bind
        // address and caller-provided forwarding headers aren't public origins.
        var authority = request.Host.Value;
        if (request.Scheme is not ("http" or "https") || string.IsNullOrEmpty(authority)
            || !System.Text.RegularExpressions.Regex.IsMatch(authority, @"\A[A-Za-z0-9.\-:\[\]]+\z")
            || !Uri.TryCreate(request.Scheme + "://" + authority, UriKind.Absolute, out var origin)
            || origin.Port == 0 || origin.IsLoopback)
            return null;
        var host = origin.IdnHost.TrimEnd('.');
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase))
            return null;
        if (System.Net.IPAddress.TryParse(host, out var ip))
        {
            if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
            if (System.Net.IPAddress.IsLoopback(ip) || ip.Equals(System.Net.IPAddress.Any) || ip.Equals(System.Net.IPAddress.IPv6Any))
                return null;
        }
        return origin.GetLeftPart(UriPartial.Authority);
    }

    private static string PowerShellDownload(string url, string name) =>
        "& ([ScriptBlock]::Create((Invoke-WebRequest -UseBasicParsing -Uri "
        + PowerShellQuote(url.TrimEnd('/') + "/node/" + name)
        + ").Content))";

    internal string ShellCommand(string url, string id, string auth) =>
        "curl -fsSL "
        + Quote(url.TrimEnd('/') + "/node/run-shell.sh")
        + " | NODE_AUTH_TOKEN="
        + Quote(auth)
        + " sh -s -- --host="
        + Quote(url.TrimEnd('/'))
        + " --node-id="
        + Quote(id);

    internal JsonObject Info()
    {
        var result = Commands();
        result["pairingToken"] = hub.Registry.PairingToken;
        result["endpoints"] = new JsonArray(
            Templates
                .Append("source.tar.gz")
                .Select(name => (JsonNode?)JsonValue.Create(InstructionBaseUrl + "/node/" + name))
                .ToArray()
        );
        result["instruction"] = hasConfiguredUrl
            ? "Commands use the configured public address. Check that it is reachable from the new Node."
            : "Replace YOUR_MASTER in the command you copy with a reachable host.";
        return result;
    }

    internal void Register(WebApplication app)
    {
        foreach (var template in Templates.Append("run-cli-node.sh"))
        {
            var name = template == "run-cli-node.sh" ? "run-interactive.sh" : template;
            app.MapGet(
                "/node/" + template,
                async (HttpContext context) =>
                {
                    var path =
                        name == "start-sandbox-node.sh"
                            ? Path.Combine(AppContext.BaseDirectory, "scripts", name)
                            : Path.Combine(AppContext.BaseDirectory, "templates", "node", name);
                    if (!File.Exists(path))
                    {
                        context.Response.StatusCode = 503;
                        return;
                    }
                    var baseUrl = TemplateBaseUrl(context.Request);
                    if (baseUrl is null)
                    {
                        context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                        await context.Response.WriteAsync("A reachable public URL is required to download this Node script. Configure the deployment URL or use the tenant’s public hostname.", context.RequestAborted);
                        return;
                    }
                    context.Response.ContentType =
                        name.EndsWith(".yaml") ? "text/yaml"
                        : name == "run-shell.sh" ? "text/x-shellscript; charset=utf-8"
                        : "text/plain; charset=utf-8";
                    var text = await File.ReadAllTextAsync(path, context.RequestAborted);
                    await context.Response.WriteAsync(
                        text.Replace(
                                "__FOXWARM_DEFAULT_BASE_URL__",
                                baseUrl
                            )
                            .Replace("__FOXWARM_NATIVE_CLI_URL__", NativeDownloadUrl)
                            .Replace(
                                "__FOXWARM_NATIVE_CLI_WIN_URL__",
                                NativePlatformDownloadUrl("win-x64", "zip")
                            )
                            .Replace(
                                "__FOXWARM_NATIVE_CLI_OSX_URL__",
                                NativePlatformDownloadUrl("osx-arm64", "tar.gz")
                            ),
                        context.RequestAborted
                    );
                }
            );
        }
        foreach (var firefox in new[] { false, true })
            app.MapGet(
                firefox ? "/node/browser-extension-firefox.zip" : "/node/browser-extension.zip",
                async (HttpContext context) =>
                {
                    var root = Path.Combine(AppContext.BaseDirectory, "packages", "browser-node");
                    var manifest = firefox ? "manifest.firefox.json" : "manifest.json";
                    if (!File.Exists(Path.Combine(root, manifest)))
                    {
                        context.Response.StatusCode = 503;
                        return;
                    }
                    context.Response.ContentType = "application/zip";
                    context.Response.Headers.ContentDisposition = firefox
                        ? "attachment; filename=foxwarm-browser-node-firefox.zip"
                        : "attachment; filename=foxwarm-browser-node.zip";
                    using var buffer = new MemoryStream();
                    using (
                        var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true)
                    )
                    {
                        foreach (
                            var path in Directory.EnumerateFiles(
                                root,
                                "*",
                                SearchOption.AllDirectories
                            )
                        )
                        {
                            var name = Path.GetRelativePath(root, path).Replace('\\', '/');
                            if (name == "package.json")
                                continue;
                            if (name == "manifest.firefox.json")
                            {
                                if (!firefox)
                                    continue;
                                name = "manifest.json";
                            }
                            else if (firefox && name == "manifest.json")
                                continue;
                            // Each archive omits the other browser's page driver; the CDP
                            // operations serve only the Chrome driver.
                            if (
                                firefox
                                    ? name is "background/cdp.js" or "background/cdpOps.js"
                                    : name == "background/firefox.js"
                            )
                                continue;
                            var entry = archive.CreateEntry(name, CompressionLevel.Fastest);
                            await using var output = entry.Open();
                            if (firefox && name == "background/pageDriver.js")
                            {
                                await output.WriteAsync(
                                    "export * from './firefox.js';\n"u8.ToArray(),
                                    context.RequestAborted
                                );
                            }
                            else
                            {
                                await using var input = File.OpenRead(path);
                                await input.CopyToAsync(output, context.RequestAborted);
                            }
                        }
                    }
                    buffer.Position = 0;
                    await buffer.CopyToAsync(context.Response.Body, context.RequestAborted);
                }
            );
        app.MapGet(
            "/node/source.tar.gz",
            async (HttpContext context) =>
            {
                var root = AppContext.BaseDirectory;
                if (Sources.Any(source => !Directory.Exists(Path.Combine(root, source))))
                {
                    context.Response.StatusCode = 503;
                    return;
                }
                context.Response.ContentType = "application/gzip";
                context.Response.Headers.ContentDisposition =
                    "attachment; filename=foxwarm-node-source.tar.gz";
                await using var gzip = new GZipStream(
                    context.Response.Body,
                    CompressionLevel.Fastest,
                    leaveOpen: true
                );
                await using var tar = new TarWriter(gzip, leaveOpen: true);
                foreach (var source in Sources)
                foreach (
                    var path in Directory.EnumerateFiles(
                        Path.Combine(root, source),
                        "*",
                        SearchOption.AllDirectories
                    )
                )
                    await tar.WriteEntryAsync(
                        path,
                        Path.GetRelativePath(root, path).Replace('\\', '/'),
                        context.RequestAborted
                    );
                var script = Path.Combine(root, "scripts", "start-sandbox-node.sh");
                if (File.Exists(script))
                    await tar.WriteEntryAsync(
                        script,
                        "scripts/start-sandbox-node.sh",
                        context.RequestAborted
                    );
            }
        );
    }
}
