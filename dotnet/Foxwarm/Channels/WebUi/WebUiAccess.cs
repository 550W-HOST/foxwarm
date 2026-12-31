using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;

namespace Foxwarm.Channels.WebUi;

internal sealed record BrowserPrincipal(
    string Kind,
    string? Id,
    string Role,
    IReadOnlyList<string> Sessions,
    string? DisplayName = null,
    string? AvatarUrl = null,
    IReadOnlyList<string>? WorkAgents = null,
    string? PersonalAgent = null
)
{
    internal static readonly BrowserPrincipal Instance = new("instance", null, "admin", []);
    internal bool Administrator => Role == "admin";

    /// <summary>Whose seen results these are (<see cref="SessionSeen"/>); guests have none.</summary>
    internal string? Viewer => Role == "guest" ? null : Id is null ? Kind : $"{Kind}:{Id}";

    internal IReadOnlyList<string> Agents => WorkAgents ?? [];
    internal bool CanWorkIn(string? agent) => Administrator || Role == "member" && agent is not null && Agents.Contains(agent);

    internal bool AllowsRoute(HttpContext context) => Administrator
        || Role is "guest" or "member" && WebUiAccess.BrowserRoute(context, Kind)
        || Role == "member" && (WebUiAccess.WorkRoute(context) || MemberNodeAccess.Route(context));
}

internal class WebUiAccessException()
    : InvalidOperationException("Session access denied.");

internal sealed class UploadAccessException : WebUiAccessException;

internal sealed class WebUiAccess(SessionRuntime runtime, AccessConfiguration configuration)
    : IDisposable
{
    private readonly ConcurrentDictionary<Registration, WebUiRequest> requests = new();
    private readonly ConcurrentDictionary<string, UploadOwner> uploads = new(
        StringComparer.Ordinal
    );

    // Optional scheduling seam after a tracked request is selected for revocation.
    internal Action? BeforeRequestAbort { get; init; }

    private sealed record UploadOwner(string Kind, string Id, string Token, string SessionId);

    private static readonly object RequestKey = new();

    internal static WebUiRequest? Request(HttpContext context) =>
        context.Items.TryGetValue(RequestKey, out var value) ? value as WebUiRequest : null;

    internal static WebUiRequest? Request(HttpRequest request) => Request(request.HttpContext);

    internal static JsonObject AuthPayload(HttpContext context)
    {
        var principal = context.Features.GetRequiredFeature<BrowserPrincipal>();
        var payload = new JsonObject
        {
            ["role"] = principal is { Kind: "identity", Role: "guest" } ? "webui" : principal.Role,
            ["features"] = Features(principal.Administrator, principal.Role == "member"),
        };
        if (principal.Role == "guest")
            payload["sessionIds"] = Request(context)!.SessionIds();
        if (principal.Role == "member")
        {
            var catalog = Request(context)!.AgentCatalog;
            payload["agents"] = JsonData.WebNode(principal.Agents);
            payload["agentNames"] = JsonData.WebNode(principal.Agents.ToDictionary(id => id, catalog.DisplayName));
            if (principal.CanWorkIn(principal.PersonalAgent)) payload["personalAgent"] = principal.PersonalAgent;
            payload["sessions"] = JsonData.WebNode(principal.Sessions);
        }
        if (principal.Kind == "identity") payload["identityId"] = principal.Id;
        if (principal.Kind == "account")
        {
            payload["accountId"] = principal.Id;
            payload["sessions"] = new JsonArray(principal.Sessions.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray());
        }
        return payload;
    }

    internal static JsonObject Sender(HttpRequest request) =>
        request.HttpContext.Features.GetRequiredFeature<BrowserPrincipal>() switch
        {
            { Kind: "account", Id: { } id } account => InputSender.Account(id, account.Administrator),
            { Kind: "identity", Id: { } id } => InputSender.Identity(id),
            { Kind: "instance", Administrator: true } => InputSender.Administrator(),
            _ => throw new WebUiAccessException(),
        };

    // Only this presentation snapshot is shared with other participants. Provider
    // profiles can fall back to the login email when the user has no name.
    internal static JsonObject? Author(HttpRequest request)
    {
        var principal = request.HttpContext.Features.GetRequiredFeature<BrowserPrincipal>();
        if (principal.Kind == "instance") return null;
        var name = principal.DisplayName?.Trim().Replace('\r', ' ').Replace('\n', ' ');
        var author = new JsonObject();
        if (string.IsNullOrEmpty(name) || name.Contains('@'))
            author["fallback"] = principal.Role;
        else
            author["displayName"] = name;
        if (principal.AvatarUrl is { } avatar) author["avatarUrl"] = avatar;
        return author;
    }

    internal SessionManager Manager => runtime.Manager;

    internal BrowserPrincipal? PushIdentity(string id, Func<string, bool> matches) =>
        configuration.Snapshot.TryGetValue(id, out var identity) && identity.WebUi
            && identity.Role != "guest" && matches(identity.Token)
            ? new("identity", id, identity.Role, identity.Sessions, WorkAgents: identity.Agents) : null;

    internal void Start()
    {
        configuration.Changed += Revoke;
        runtime.TopologyChanged += CheckBindings;
    }

    public void Dispose()
    {
        configuration.Changed -= Revoke;
        runtime.TopologyChanged -= CheckBindings;
    }

    internal string? Canonical(string id) =>
        SessionCatalog.Text(runtime.Catalog.Resolve(id)["sessionId"]);

    internal bool Allows(IReadOnlyList<string> sessions, string requested, IReadOnlyList<string>? agents = null)
    {
        var id = Canonical(requested);
        if (id is null)
            return false;
        var row = runtime.Catalog.Get(id);
        if (row is null)
            return false;
        return agents?.Contains(SessionCatalog.Text(row["agent"])!) == true || sessions.Any(binding =>
            AccessConfiguration.ScopeAgent(binding) is { } agent
                ? SessionCatalog.Text(row["agent"]) == agent
                : Canonical(binding) == id
        );
    }

    internal bool Work(BrowserPrincipal principal, string requested) => Canonical(requested) is { } id
        && principal.CanWorkIn(SessionCatalog.Text(runtime.Catalog.Get(id)?["agent"]));

    internal string[] Project(BrowserPrincipal principal) =>
        principal.Sessions.Concat(principal.Agents.Select(agent => agent + "/*")).SelectMany(binding =>
                AccessConfiguration.ScopeAgent(binding) is { } agent
                    ? runtime
                        .Catalog.OffsetPage(int.MaxValue, 0, agent)
                        .Select(row => SessionCatalog.Text(row["id"])!)
                        .ToArray()
                : Canonical(binding) is { } id ? new[] { id }
                : []
            )
            .Distinct(StringComparer.Ordinal)
            .ToArray();

    internal WebUiRequest? Authenticate(HttpContext context)
    {
        string? token = null;
        if (
            context.Request.Headers.Authorization.Count == 1
            && context
                .Request.Headers.Authorization.ToString()
                .StartsWith("Bearer ", StringComparison.Ordinal)
        )
            token = context.Request.Headers.Authorization.ToString()[7..].Trim();
        var fromCookie = token is null;
        token ??= context.Request.Cookies["foxwarm_token"];
        if (configuration.Authenticate(token) is not { } verified)
            return null;
        var principal = new BrowserPrincipal("identity", verified.Id, verified.Identity.Role, verified.Identity.Sessions,
            verified.Id, WorkAgents: verified.Identity.Agents);
        return Scope(context, principal, verified.Identity.Token, fromCookie,
            () => configuration.Current(verified.Id, verified.Identity));
    }

    internal WebUiRequest Scope(HttpContext context, BrowserPrincipal principal, string token, bool fromCookie, Func<bool> current)
    {
        var request = new WebUiRequest(this, principal, token, fromCookie, current);
        context.Items[RequestKey] = request;
        return request;
    }

    // Explicit allowlist: all newly added endpoints remain administrator-only.
    internal static bool BrowserRoute(HttpContext context, string kind)
    {
        if (
            context.Request.Method == "GET"
            && (
                context.Request.Path is { Value: "/" or "/login.html" or Foxwarm.Previews.PreviewHttp.EnterPage }
                || context.Request.Path.StartsWithSegments("/assets")
                || HttpServer.IsBrandAsset(context.Request.Path)
            )
        )
            return true;
        var route = (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText;
        return (context.Request.Method, route) switch
        {
            (
                "GET",
                "/api/auth/session"
                    or "/api/sessions"
                    or "/api/webui/stream"
                    or "/api/sessions/{id}/artifacts/{artifactId}/{revision}"
                    or "/api/sessions/{id}/artifacts/{artifactId}/{revision}/resources/{resource}"
                    or "/api/sessions/{id}/brief"
                    or "/api/sessions/{id}/history"
                    or "/api/sessions/{id}/history/continuous"
                    or "/api/sessions/{id}/history/conversation"
                    or "/api/sessions/{id}/history/conversation/details"
                    or "/api/sessions/{id}/history/find"
                    or "/api/sessions/{id}/history/turns"
                    or "/api/sessions/{id}/stream"
                    or "/api/sessions/{id}/questions"
                    or "/api/sessions/{id}/messages/{seq}/redaction"
            ) => true,
            (
                "POST",
                "/api/upload"
                    or "/api/session-sequence"
                    or "/api/sessions/{id}/message"
                    or "/api/sessions/{id}/message-scope"
                    or "/api/sessions/{id}/message-close"
                    or "/api/sessions/{id}/questions/{questionId}/answer"
                    or "/api/sessions/{id}/blobs/{blobId}/download"
            ) => true,
            ("POST", "/api/auth/signout") => kind == "account",
            ("GET" or "POST", "/api/sessions/{id}/approvals/{approvalId}") => kind == "identity",
            ("CONNECT", "/api/webui/stream") => true,
            ("GET" or "HEAD", "/api/sessions/{id}/blobs/{blobId}") => true,
            _ => false,
        };
    }

    internal static bool WorkRoute(HttpContext context) =>
        (context.Request.Method, (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText) switch
        {
            ("GET", "/api/session-list/sidebar" or "/api/session-list/search" or "/api/session-list/architecture" or "/api/session-list/archived"
                or "/api/session-list/topics" or "/api/session-list/seen" or "/api/session-list/descendants/{id}" or "/api/sessions/{id}/subtree"
                or "/api/sessions/{id}/node-access" or "/api/history/status" or "/api/history/search" or "/api/history/window" or "/api/tasks" or "/api/tasks/waiting" or "/api/tasks/{id}" or "/api/models") => true,
            ("POST", "/api/push/{operation}" or "/api/session-list/by-id" or "/api/session-list/seen" or "/api/session-list/children" or "/api/session-list/group-pages"
                or "/api/session-list/descendant-activity" or "/api/sessions" or "/api/sessions/{id}/children"
                or "/api/sessions/{id}/fork" or "/api/sessions/{id}/name" or "/api/sessions/{id}/stop"
                or "/api/sessions/{id}/continue" or "/api/sessions/{id}/retry-now" or "/api/sessions/{id}/model"
                or "/api/sessions/{id}/child-model" or "/api/sessions/{id}/acp-model"
                or "/api/tasks" or "/api/tasks/{id}/claim" or "/api/tasks/{id}/assign" or "/api/tasks/{id}/complete"
                or "/api/tasks/{id}/cancel" or "/api/tasks/{id}/comments") => true,
            ("POST" or "DELETE", "/api/sessions/{id}/queue/{clientMessageId}") => true,
            ("PATCH", "/api/tasks/{id}") => true,
            _ => false,
        };

    internal IDisposable Track(HttpContext context, WebUiRequest request)
    {
        var registration = new Registration(this, context);
        requests[registration] = request;
        return registration;
    }

    private sealed class Registration(WebUiAccess access, HttpContext context) : IDisposable
    {
        private readonly object gate = new();
        private HttpContext? current = context;

        internal void Abort()
        {
            lock (gate)
                current?.Abort();
        }

        public void Dispose()
        {
            // Enumeration may already have captured this registration. Close its context
            // access before middleware returns and Kestrel disposes or reuses that context.
            lock (gate)
                current = null;
            access.requests.TryRemove(this, out _);
        }
    }

    private void CheckBindings()
    {
        var tracked = requests.ToArray();
        if (tracked.Length == 0)
            return;
        runtime.QueueBindingCheck(() => CheckBindingsAsync(tracked));
    }

    private async Task CheckBindingsAsync(KeyValuePair<Registration, WebUiRequest>[] tracked)
    {
        foreach (var (registration, request) in tracked)
        {
            bool valid;
            try
            {
                valid = request.Current && await runtime.Catalog.QueryAsync(request.BindingsCurrent);
            }
            catch (Exception)
            {
                valid = false;
            }
            if (!valid)
                Abort(registration);
        }
    }

    private void Abort(Registration registration)
    {
        BeforeRequestAbort?.Invoke();
        registration.Abort();
    }

    private Task Revoke(AccessChange change)
    {
        foreach (var (registration, request) in requests)
            if (request.Principal is { Kind: "identity", Id: { } id } && change.WebUi.Contains(id))
                Abort(registration);
        var failures = new List<Exception>();
        foreach (var (path, owner) in uploads)
        {
            if (owner.Kind != "identity" || !change.WebUi.Contains(owner.Id))
                continue;
            if (
                change.Current.TryGetValue(owner.Id, out var current)
                && current.Token == owner.Token
                && current.WebUi
                && Allows(current.Sessions, owner.SessionId, current.Agents)
            )
                continue;
            if (uploads.TryRemove(path, out _))
                try
                {
                    new WebUiUploadedFiles(runtime.Manager).DeleteStaged(path);
                }
                catch (Exception error)
                {
                    failures.Add(error);
                }
        }
        return failures.Count == 0
            ? Task.CompletedTask
            : Task.FromException(new AggregateException(failures));
    }

    internal void RevokeAccountUploads(Guid account, byte[]? digest)
    {
        var token = digest is null ? null : Convert.ToHexString(digest);
        foreach (var (path, owner) in uploads)
            if (owner.Kind == "account" && owner.Id == account.ToString()
                && (token is null || token == owner.Token) && uploads.TryRemove(path, out _))
                new WebUiUploadedFiles(runtime.Manager).DeleteStaged(path);
    }

    internal void RegisterUpload(WebUiRequest request, string session, string path)
    {
        request.Require(session);
        uploads[path] = new(request.Principal.Kind, request.Principal.Id!, request.Token, session);
        // Publication and revocation are synchronous; a concurrent change must not leave stale authority.
        if (!request.Current)
        {
            uploads.TryRemove(path, out _);
            new WebUiUploadedFiles(runtime.Manager).DeleteStaged(path);
            throw new WebUiAccessException();
        }
    }

    internal void RequireUpload(WebUiRequest request, string session, string path)
    {
        request.Require(session);
        if (
            !uploads.TryGetValue(path, out var owner)
            || owner.Kind != request.Principal.Kind || owner.Id != request.Principal.Id
            || owner.Token != request.Token
            || Canonical(owner.SessionId) != Canonical(session)
            || !request.Allows(owner.SessionId)
        )
            throw new UploadAccessException();
    }

    internal void ConsumeUpload(string path) => uploads.TryRemove(path, out _);

    internal static JsonObject Features(bool admin, bool member = false) =>
        new()
        {
            ["chat"] = true,
            ["attachments"] = true,
            ["commands"] = admin,
            ["terminal"] = admin,
            ["workspace"] = admin,
            ["setup"] = admin,
            ["settings"] = admin,
            ["sessionManagement"] = admin || member,
            ["debug"] = admin,
            ["modelSelection"] = admin || member,
            ["sidebar"] = admin || member,
        };

    internal JsonObject SafeSession(JsonObject source)
    {
        var result = new JsonObject();
        foreach (
            var key in new[]
            {
                "id",
                "agent",
                "aliases",
                "busy",
                "busyStartedAt",
                "queueLength",
                "messageCount",
                "latestMessageSeq",
                "historyVersion",
                "runtimeState",
                "currentNode",
                "cwd",
                "model",
                "modelKey",
                "defaultModelKey",
                "effectiveEffort",
                "effortAllowed",
                "effortDefault",
                "childModelPolicySource",
                "effectiveChildModelKey",
                "effectiveChildEffort",
                "childEffortAllowed",
                "childModelEffortDefault",
                "effectiveCompactThresholdTokens",
                "questions",
                "notifyDeliveries",
            }
        )
            SessionCatalog.Copy(source, result, key);
        // An ACP agent owns its context; the scoped view hides the runtime, so it gets no
        // compaction threshold that would present the Session as native.
        var external = ExternalRuntimeState.IsExternalKind(SessionCatalog.Text(source["runtime"]));
        SessionDisplayFields.CopyScoped(source, result, external);
        if (external)
            result.Remove("effectiveCompactThresholdTokens");
        var id = SessionCatalog.Text(source["id"]);
        var row = id is null ? null : runtime.Catalog.Get(id);
        result["aliases"] = row?["aliases"]?.DeepClone() ?? new JsonArray();
        result["archived"] = row is not null && SessionCatalog.Flag(row["archived"]);
        return result;
    }
}

internal sealed class WebUiRequest(
    WebUiAccess access,
    BrowserPrincipal principal,
    string token,
    bool fromCookie,
    Func<bool> current
)
{
    private readonly ConcurrentDictionary<string, string> bindings = new(StringComparer.Ordinal);
    internal bool FromCookie => fromCookie;
    internal BrowserPrincipal Principal => principal;
    internal AgentCatalog AgentCatalog => access.Manager.AgentCatalog;
    internal string Token => token;
    internal bool Current => current();

    internal bool Allows(string id) => Current && access.Allows(principal.Sessions, id, principal.Agents);
    internal bool CanWork(string id) => Current && access.Work(principal, id);
    internal void RequireWork(string id)
    {
        if (!CanWork(id)) throw new WebUiAccessException();
    }

    internal void RequireAgent(string agent)
    {
        if (!Current || !principal.CanWorkIn(agent)) throw new WebUiAccessException();
    }

    internal bool Owns(JsonObject sender) => principal.Kind == "account"
        ? SessionWait.Text(sender["accountId"]) == principal.Id
        : SessionWait.Text(sender["kind"]) == "identity" && SessionWait.Text(sender["id"]) == principal.Id;

    internal T ForViewer<T>(T data) where T : JsonNode => InputSender.Without(data, Owns)!;

    internal bool BindingsCurrent() =>
        bindings.All(pair => Allows(pair.Key) && access.Canonical(pair.Key) == pair.Value);

    internal void ResetBindings() => bindings.Clear();

    internal void UnbindDeleted(string canonical)
    {
        foreach (var binding in bindings)
            if (binding.Value == canonical) bindings.TryRemove(binding);
    }

    internal string Bind(string requested)
    {
        Require(requested);
        var canonical = access.Canonical(requested)!;
        bindings[requested] = canonical;
        return canonical;
    }

    internal void Require(string? id = null)
    {
        if (!Current || !BindingsCurrent() || id is not null && !Allows(id))
            throw new WebUiAccessException();
    }

    internal string[] VisibleIds() => access.Project(principal);

    internal JsonArray SessionIds() =>
        new(VisibleIds().Select(id => (JsonNode?)JsonValue.Create(id)).ToArray());

    internal JsonObject Session(JsonObject source)
    {
        var result = access.SafeSession(source);
        if (principal.Role == "member") result.Remove("childPolicyChain");
        return result;
    }

    internal void RegisterUpload(string session, string path) =>
        access.RegisterUpload(this, session, path);

    internal void RequireUpload(string session, string path) =>
        access.RequireUpload(this, session, path);

    internal void ConsumeUpload(string path) => access.ConsumeUpload(path);
}
