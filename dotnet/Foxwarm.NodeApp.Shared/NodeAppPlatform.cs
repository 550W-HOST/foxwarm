using System.Globalization;
using System.Net.Http.Headers;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;

namespace Foxwarm.NodeApp;

internal enum NodeAppPlatform
{
    Windows,
    MacOS,
}

// Start at login. Windows: the Run value `FoxwarmNode` with `--background`, which the
// installer's task also writes. macOS: the app's LaunchAgent.
internal interface INodeAppLoginStart
{
    bool IsEnabled { get; }

    // Throws when the change could not be made; the host shows LoginStartFailed.
    void SetEnabled(bool enabled);

    // Called once, after the first successful pairing. A platform whose installer already
    // applied the user's choice (Windows) does nothing; macOS turns Start at login on.
    void ApplyDefault();
}

// Restart after a crash. Windows: RegisterApplicationRestart. macOS: the LaunchAgent's
// KeepAlive already does it, so Register does nothing.
internal interface INodeAppCrashRestart
{
    void Register();
}

// The channel manifest of the update check.
internal interface INodeAppUpdateFeed
{
    // Null when the manifest can't be fetched or read; failures are otherwise silent.
    Task<NodeAppRelease?> Latest(CancellationToken cancellation);
}

internal sealed record NodeAppRelease(string Version, long Build, string? File);

internal sealed record NodeAppVersion(string Version, long Build)
{
    // The product version and the release build number (0 in development builds).
    internal static NodeAppVersion Current { get; } = FromAssembly(typeof(NodeAppVersion).Assembly);

    internal static NodeAppVersion FromAssembly(Assembly assembly)
    {
        var version =
            assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
            ?? assembly.GetName().Version?.ToString(3)
            ?? "0.0.0";
        var plus = version.IndexOf('+', StringComparison.Ordinal);
        if (plus >= 0)
            version = version[..plus];
        var build = assembly
            .GetCustomAttributes<AssemblyMetadataAttribute>()
            .FirstOrDefault(attribute => attribute.Key == "FoxwarmBuild")
            ?.Value;
        return new(
            version,
            long.TryParse(build, NumberStyles.None, CultureInfo.InvariantCulture, out var number) ? number : 0
        );
    }

    // launchInfo.version: the version with the build number as build metadata.
    internal string LaunchVersion =>
        Build > 0 ? Version + "+" + Build.ToString(CultureInfo.InvariantCulture) : Version;
}

// Download channels on foxwarm.net (design 5.4). The suffix is the Node protocol channel.
internal static class NodeAppDownloads
{
    internal const string Base = "https://foxwarm.net/downloads/";

    internal static string ManifestUrl(int protocol) =>
        Base + "foxwarm-node-latest-v" + protocol.ToString(CultureInfo.InvariantCulture) + ".json";

    internal static string ChannelFile(NodeAppPlatform platform, int protocol) =>
        platform == NodeAppPlatform.Windows
            ? "foxwarm-node-win-x64-setup-latest-v" + protocol.ToString(CultureInfo.InvariantCulture) + ".exe"
            : "foxwarm-node-osx-arm64-latest-v" + protocol.ToString(CultureInfo.InvariantCulture) + ".zip";

    internal static string ChannelUrl(NodeAppPlatform platform, int protocol) => Base + ChannelFile(platform, protocol);

    // Incompatible: the channel of Main's newest protocol when it reported its range,
    // otherwise this app's own channel.
    internal static string IncompatibleUrl(NodeAppPlatform platform, NodeProtocolRange? master) =>
        ChannelUrl(platform, master?.Max ?? NodeClient.ProtocolMax);

    internal static string ManifestKey(NodeAppPlatform platform) =>
        platform == NodeAppPlatform.Windows ? "windows" : "macos";
}

internal static class NodeAppLinks
{
    // The install guide's section for this platform (How to connect…). Both languages of the
    // guide keep the same section anchors.
    internal static string Guide(NodeAppPlatform platform, NodeAppLanguage language) =>
        (language == NodeAppLanguage.SimplifiedChinese ? "https://foxwarm.net/zh/docs/installing/" : "https://foxwarm.net/docs/installing/")
        + (platform == NodeAppPlatform.Windows ? "#node-app-windows" : "#node-app-macos");

    // The server's Nodes view, through the WebUI's popup route.
    internal static string Nodes(string baseUrl) =>
        baseUrl.TrimEnd('/') + "/?foxwarmPopup=nodes&foxwarmPopupVersion=1";
}

// The notify-only update check: a plain GET of this app's channel manifest
// `{protocol, version, build, commit, windows:{file, sha256, bytes}, macos:{…}}` with no
// identifiers and the user agent `FoxwarmNode/<version> (<rid>)`.
internal sealed class NodeAppUpdateFeed(NodeAppPlatform platform, NodeAppVersion version, HttpMessageHandler? handler = null)
    : INodeAppUpdateFeed
{
    private readonly HttpClient http = CreateClient(version, handler);

    internal string Url { get; init; } = NodeAppDownloads.ManifestUrl(NodeClient.ProtocolMax);

    public async Task<NodeAppRelease?> Latest(CancellationToken cancellation)
    {
        try
        {
            using var response = await http.GetAsync(Url, cancellation);
            if (!response.IsSuccessStatusCode)
                return null;
            var text = await response.Content.ReadAsStringAsync(cancellation);
            return Parse(text, platform);
        }
        catch (Exception error) when (error is HttpRequestException or IOException or TaskCanceledException)
        {
            return null;
        }
    }

    internal static NodeAppRelease? Parse(string text, NodeAppPlatform platform)
    {
        try
        {
            if (JsonNode.Parse(text) is not JsonObject manifest)
                return null;
            if (
                manifest["version"] is not JsonValue versionValue
                || !versionValue.TryGetValue<string>(out var releaseVersion)
                || releaseVersion.Length is 0 or > 64
                || manifest["build"] is not JsonValue buildValue
                || !buildValue.TryGetValue<long>(out var build)
            )
                return null;
            string? file = null;
            if (
                manifest[NodeAppDownloads.ManifestKey(platform)] is JsonObject asset
                && asset["file"] is JsonValue fileValue
                && fileValue.TryGetValue<string>(out var name)
                && name.Length > 0
                && !name.Contains('/')
                && !name.Contains('\\')
                && !name.Contains("..", StringComparison.Ordinal)
            )
                file = name;
            return new(releaseVersion, build, file);
        }
        catch (Exception error) when (error is System.Text.Json.JsonException or InvalidOperationException or FormatException)
        {
            return null;
        }
    }

    private static HttpClient CreateClient(NodeAppVersion version, HttpMessageHandler? handler)
    {
        var client = handler is null ? new HttpClient() : new HttpClient(handler);
        client.Timeout = TimeSpan.FromSeconds(30);
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("FoxwarmNode", version.Version));
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("(" + RuntimeInformation.RuntimeIdentifier + ")"));
        return client;
    }
}
