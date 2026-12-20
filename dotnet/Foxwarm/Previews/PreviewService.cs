using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Previews;

/// <summary>Where a runtime's previews live and how their URLs are formed.</summary>
/// <param name="PublicOrigin">The tenant's (or installation's) WebUI origin: previews use its scheme and port.</param>
/// <param name="WebUiBase">The WebUI base URL, ending in a slash: the sign-in bounce goes to its <c>preview-enter</c>.</param>
/// <param name="Slug">The hosted tenant's slug; null in file mode.</param>
/// <param name="Tenant">The identity a grant and cookie bind: the hosted tenant ID, or <c>file</c>.</param>
/// <param name="SigningKey">The tenant's own key; previews derive their namespace <c>preview</c> from it.</param>
/// <param name="CredentialVersion">The credential generation; a rotation invalidates every grant and cookie.</param>
internal sealed record PreviewSettings(
    PreviewDomain Domain,
    Uri PublicOrigin,
    string WebUiBase,
    string? Slug,
    string Tenant,
    string SigningKey,
    long CredentialVersion
);

/// <summary>
/// A runtime's Node HTTP previews: the <c>previews</c> state document, URLs, grants and
/// cookies, port discovery and the upstream connections the proxy runs over. Previews are
/// private: only a signed-in full-access WebUI user gets a grant, and a preview host serves
/// nothing but the preview routes.
/// </summary>
internal sealed class PreviewService : IDisposable
{
    internal const string EnterPath = PreviewTickets.Enter;

    private readonly SessionManager sessions;
    private readonly PreviewCatalog catalog;
    private readonly Func<int, bool> mainListens;
    private readonly ConcurrentDictionary<string, CancellationTokenSource> revocations = new(StringComparer.Ordinal);

    internal PreviewService(SessionManager sessions, PreviewSettings settings, Func<int, bool> mainListens, TimeProvider? time = null)
    {
        this.sessions = sessions;
        this.mainListens = mainListens;
        Settings = settings;
        var limits = sessions.Capabilities.Limits;
        catalog = new PreviewCatalog(
            sessions.Storage.Documents.Open(StateDocumentName.Previews),
            limits?.Previews ?? FileModePreviews
        );
        Tickets = new PreviewTickets(settings.SigningKey, settings.Tenant, settings.CredentialVersion, time ?? TimeProvider.System);
        Tunnels = new PortTunnels(
            sessions.NodeProviders,
            limits?.PreviewStreams ?? FileModeStreams,
            TimeSpan.FromSeconds(limits?.PreviewIdleSeconds ?? FileModeIdleSeconds),
            mainListens
        );
    }

    // File mode has no tenant limits; these bound one installation's resources the same way.
    internal const int FileModePreviews = 256;
    internal const int FileModeStreams = 256;
    internal const int FileModeIdleSeconds = 600;

    internal PreviewSettings Settings { get; }
    internal PreviewTickets Tickets { get; }
    internal PortTunnels Tunnels { get; }
    internal bool HasSlug => Settings.Slug is not null;

    /// <summary>The preview cookie: <c>__Host-</c> prefixed and Secure under https.</summary>
    internal string CookieName => Settings.PublicOrigin.Scheme == "https" ? "__Host-foxwarm_preview" : "foxwarm_preview";

    internal string Host(Preview preview) => Settings.Domain.Host(preview.Id, Settings.Slug);

    /// <summary>The preview origin for a preview hostname, in the tenant URL's scheme and port.</summary>
    internal string Origin(string host)
    {
        var origin = Settings.PublicOrigin;
        return origin.Scheme + "://" + host.ToLowerInvariant() + (origin.IsDefaultPort ? "" : ":" + origin.Port);
    }

    internal string Url(Preview preview) => Origin(Host(preview)) + "/";

    internal JsonObject Present(Preview preview) =>
        new()
        {
            ["id"] = preview.Id,
            ["node"] = preview.Node,
            ["port"] = preview.Port,
            ["url"] = Url(preview),
        };

    internal Preview[] List(string? node = null) => catalog.List(node);

    internal Preview? Get(string id) => catalog.Get(id);

    internal static CodeServiceException OwnPort(int port) =>
        new("PortUnavailable", $"Port {port} belongs to the Foxwarm server itself and can't be previewed.", 403);

    /// <summary>
    /// Returns the preview for (Node, port), creating it on first use. The Node must be master
    /// (where this runtime has one) or a Node offering <c>port-tunnel</c>.
    /// </summary>
    internal async Task<Preview> CreateAsync(string node, int port, CancellationToken token)
    {
        if (port is < 1 or > 65535)
            throw new CodeServiceException("InvalidArgument", "port must be a TCP port number from 1 to 65535.", 400);
        if (Settings.Slug is { } slug)
            _ = Settings.Domain.Host("aaaaaaaaaa", slug);
        node = await RequireNodeAsync(node, token);
        if (node == "master" && mainListens(port))
            throw OwnPort(port);
        return catalog.Create(node, port);
    }

    internal bool Delete(string id)
    {
        var deleted = catalog.Delete(id);
        if (revocations.TryRemove(id, out var revoke))
        {
            revoke.Cancel();
            revoke.Dispose();
        }
        return deleted;
    }

    /// <summary>Cancelled when the preview is deleted: its open connections end with it.</summary>
    internal CancellationToken Revocation(string id) =>
        revocations.GetOrAdd(id, _ => new CancellationTokenSource()).Token;

    /// <summary>A grant URL for one navigation into the preview, valid for 60 seconds and once.</summary>
    internal string Grant(Preview preview, string path, byte[]? login)
    {
        if (!PreviewTickets.LocalPath(path))
            throw new CodeServiceException("InvalidArgument", "path must start with a single slash.", 400);
        var host = Host(preview);
        return Origin(host) + EnterPath + "?grant=" + Uri.EscapeDataString(Tickets.Grant(preview.Id, host, path, login));
    }

    /// <summary>The tenant WebUI's sign-in bounce for a preview host and path.</summary>
    internal string EnterUrl(string host, string path) =>
        Settings.WebUiBase + "preview-enter?host=" + Uri.EscapeDataString(host) + "&path=" + Uri.EscapeDataString(path);

    /// <summary>
    /// The TCP ports listening on a Node's loopback, without Main's own on master. Null when the
    /// Node's platform can't list them.
    /// </summary>
    internal Task<JsonArray?> ListeningAsync(string node, CancellationToken token) =>
        ListeningAsync(sessions, mainListens, node, token);

    internal static async Task<JsonArray?> ListeningAsync(
        SessionManager sessions,
        Func<int, bool> mainListens,
        string node,
        CancellationToken token
    )
    {
        node = await RequireNodeAsync(sessions, node, token);
        if (node == "master")
        {
            if (!LoopbackListeners.Supported)
                return null;
            var ports = new JsonArray();
            foreach (var listener in LoopbackListeners.Read())
                if (!mainListens(listener.Port))
                    ports.Add((JsonNode)Port(listener.Port, listener.Family, listener.ProcessName));
            return ports;
        }
        JsonObject result;
        try
        {
            result = await sessions.NodeProviders.RequestServiceAsync(
                node,
                PortTunnelProtocol.Service,
                "listening",
                new JsonObject(),
                token,
                PortTunnelProtocol.Version
            );
        }
        catch (CodeServiceException error) when (error.Code == "UnsupportedOperation")
        {
            return null;
        }
        var listed = new JsonArray();
        foreach (var item in (result["ports"] as JsonArray ?? []).OfType<JsonObject>())
            if (SessionWait.Number(item["port"]) is double number && number is >= 1 and <= 65535 && number == Math.Truncate(number))
                listed.Add((JsonNode)Port(
                    (int)number,
                    SessionWait.Text(item["family"]) is "ipv6" ? "ipv6" : "ipv4",
                    SessionWait.Text(item["processName"])
                ));
        return listed;
    }

    private static JsonObject Port(int port, string family, string? process)
    {
        var entry = new JsonObject { ["port"] = port, ["family"] = family };
        if (process is { Length: > 0 })
            entry["processName"] = process;
        return entry;
    }

    // master only where this runtime has one; another Node must offer the tunnel service.
    private Task<string> RequireNodeAsync(string node, CancellationToken token) => RequireNodeAsync(sessions, node, token);

    private static async Task<string> RequireNodeAsync(SessionManager sessions, string node, CancellationToken token)
    {
        node = node.Trim();
        NodeProviderRegistry.ValidateId(node);
        if (node == "master")
            return sessions.Capabilities.MasterNode ? node : throw RuntimeCapabilities.MasterUnavailable();
        await sessions.NodeProviders.ServiceAsync(node, PortTunnelProtocol.Service, PortTunnelProtocol.Version, token);
        return node;
    }

    public void Dispose()
    {
        Tunnels.Dispose();
        foreach (var revoke in revocations.Values)
        {
            revoke.Cancel();
            revoke.Dispose();
        }
        revocations.Clear();
    }
}
