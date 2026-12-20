using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Terminal;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Channels.WebUi;

// The initiating Session and its current Node are both part of a member request. No grant
// survives a move to a different Node, even if another work Session still uses the old one.
internal sealed record MemberNodeAccess(string SessionId, string NodeId, string Cwd, bool Code, bool Git, bool Terminal)
{
    internal static MemberNodeAccess? For(HttpContext context) => context.Features.Get<MemberNodeAccess>();

    internal static TerminalOwner? Owner(HttpContext context)
    {
        if (For(context) is not { } access) return null;
        var principal = context.Features.GetRequiredFeature<BrowserPrincipal>();
        return new(principal.Kind + ":" + principal.Id, access.NodeId);
    }

    private static string? Service(HttpContext context) =>
        (context.Request.Method, (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText) switch
        {
            ("GET", "/vscode-web" or "/api/vscode-web/fs/stat" or "/api/vscode-web/fs/read-directory"
                or "/api/vscode-web/fs/read-file") => "vscode-fs",
            ("PUT", "/api/vscode-web/fs/write-file") => "vscode-fs",
            ("POST", "/api/vscode-web/fs/create-directory" or "/api/vscode-web/fs/delete"
                or "/api/vscode-web/fs/rename") => "vscode-fs",
            ("GET", "/api/vscode-web/git/status" or "/api/vscode-web/git/content"
                or "/api/vscode-web/git/commit") => "vscode-git",
            ("GET" or "POST", "/api/terminals") => "vscode-pty",
            ("GET" or "DELETE", "/api/terminals/{id}") => "vscode-pty",
            ("GET" or "CONNECT", "/api/terminals/stream") => "vscode-pty",
            _ => null,
        };

    internal static bool Route(HttpContext context) => Service(context) is not null
        || context.Request.Method == "GET" && (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText is
            "/vscode-web/static/{**path}" or "/vscode-web/extensions/foxwarm-fs/{**path}"
            or "/vscode-web/extensions/foxwarm-scm/{**path}" or "/vscode-web/extensions/foxwarm-terminal/{**path}";

    private bool Offers(string service) => service switch
    {
        "vscode-fs" => Code,
        "vscode-git" => Git,
        "vscode-pty" => Terminal,
        _ => false,
    };

    internal static async Task<MemberNodeAccess?> ResolveAsync(
        SessionManager manager, WebUiRequest viewer, string requested, CancellationToken token
    )
    {
        var (id, row) = await manager.Catalog.QueryAsync(() =>
        {
            var id = viewer.Bind(requested);
            return (id, manager.Catalog.Get(id));
        });
        if (row is null || SessionCatalog.Text(row["agent"]) is not { } agent)
            throw new WebUiAccessException();
        viewer.RequireAgent(agent);
        var node = SessionManager.ResolveExecutionNode(row);
        var providers = manager.NodeProviders;
        if (!manager.Capabilities.CodeWorkbench || node == "master" && !manager.Capabilities.MasterNode)
            return null;
        try
        {
            if (providers.IsProviderNode(node) && !providers.Online(node))
                await providers.RefreshAsync(node, token);
            if (node != "master" && !providers.Definitions(node).Any(tool => SessionWait.Text(tool?["name"]) == "exec"))
                return null;
            bool Offers(string service) => node == "master"
                ? service != "vscode-pty" || manager.Capabilities.MainTerminals && TerminalRegistry.IsSupported
                : providers.Advertises(node, service, 1);
            if (!Offers("vscode-fs") && !Offers("vscode-pty") && !Offers("vscode-git"))
                return null;
            if (!await manager.AllowsFreeExecAsync(id, agent, node, token))
                return null;
            var cwd = SessionCatalog.Text(row["cwd"]);
            if (string.IsNullOrWhiteSpace(cwd))
                cwd = node == "master" ? manager.AgentCatalog.AgentDirectory(agent) : providers.DefaultCwd(node);
            return new(id, node, string.IsNullOrWhiteSpace(cwd) ? "/" : cwd,
                Offers("vscode-fs"), Offers("vscode-git"), Offers("vscode-pty"));
        }
        catch (Exception error) when (error is InvalidDataException or InvalidOperationException or NodeProviderException or ToolAuthorizationUnavailableException)
        {
            return null;
        }
    }

    internal static async Task InvokeAsync(HttpContext context, WebUiRequest viewer, SessionManager manager, Func<Task> next)
    {
        if (Service(context) is not { } service)
        {
            await next();
            return;
        }
        var query = context.Request.Query;
        if (query.ContainsKey("agentFiles") || query.ContainsKey("codeWorkspace")
            || query["sessionId"].Count != 1 || query["nodeId"].Count != 1)
            throw new WebUiAccessException();
        var requested = query["sessionId"].ToString();
        var node = query["nodeId"].ToString();
        var access = await ResolveAsync(manager, viewer, requested, context.RequestAborted);
        if (access is null || access.NodeId != node || !access.Offers(service))
            throw new WebUiAccessException();
        context.Features.Set(access);
        viewer.RequireWork(requested);
        // The policy authority also reloads direct file edits on read. Re-evaluate long
        // requests, including quiet PTYs, without relying on a concurrent tool invocation.
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
        var monitor = access.MonitorAsync(context, viewer, manager, service, stop.Token);
        try
        {
            await next();
        }
        finally
        {
            stop.Cancel();
            await monitor;
        }
    }

    private async Task MonitorAsync(HttpContext context, WebUiRequest viewer, SessionManager manager, string service, CancellationToken token)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        try
        {
            while (await timer.WaitForNextTickAsync(token))
            {
                var current = await ResolveAsync(manager, viewer, SessionId, token);
                if (current is null || current.SessionId != SessionId || current.NodeId != NodeId || !current.Offers(service))
                    break;
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception) { /* A connection needs a positive decision to stay open. */ }
        if (!token.IsCancellationRequested)
            context.Abort();
    }
}
