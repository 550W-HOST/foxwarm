using System.Text.Json.Nodes;
using Foxwarm.Secrets;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal interface ICommandConnections
{
    int TenantId { get; }
    void Attach(InstanceSecrets secrets);
    JsonObject Available(string agent);
    JsonObject Approval(Guid id, string agent, string project);
    Task<IReadOnlyDictionary<string, string>> EnvironmentAsync(Guid id, Guid version, string agent, InstanceSecrets secrets, CancellationToken token);
}

internal static class ConnectionTools
{
    internal static JsonObject ListDefinition() => new()
    {
        ["type"] = "function", ["name"] = "list_connections", ["strict"] = false,
        ["description"] = "List Cloudflare connections and accounts this Agent can use for Workers publishing.",
        ["parameters"] = new JsonObject { ["type"] = "object", ["additionalProperties"] = false, ["properties"] = new JsonObject() },
    };

    internal static JsonObject Parameter() => new()
    {
        ["type"] = "object",
        ["description"] = "Publish a Cloudflare Worker with a connection from `ctl connection list`. Each command needs administrator approval unless a rule already allows it. Sets CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. Omit secretEnv.",
        ["properties"] = new JsonObject
        {
            ["id"] = new JsonObject { ["type"] = "string", ["description"] = "Connection ID." },
            ["project"] = new JsonObject { ["type"] = "string", ["description"] = "Worker name to show for approval. This does not limit the credential to that Worker." },
        },
        ["required"] = new JsonArray("id", "project"), ["additionalProperties"] = false,
    };

    internal static JsonObject Approval(ICommandConnections connections, JsonObject args, string agent)
    {
        if (args.ContainsKey("secretEnv") || args["connection"] is not JsonObject { Count: 2 } target
            || !Guid.TryParseExact(SessionWait.Text(target["id"]), "D", out var id)
            || SessionWait.Text(target["project"]) is not { Length: > 0 and <= 63 } project
            || project.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-'))
            throw new InvalidDataException("Use connection with an id and a Worker project name, without secretEnv.");
        return connections.Approval(id, agent, project);
    }

    internal static async Task<IReadOnlyDictionary<string, string>> EnvironmentAsync(
        SessionManager manager, SessionOwner owner, ResolvedTool resolved, string? cwd, CancellationToken token)
    {
        if (ToolApprovalScope.Current is not { Connection: { } facts } scope || !ReferenceEquals(scope.Owner, owner)
            || !ReferenceEquals(scope.Primary, resolved) || SessionWait.Text(facts["cwd"]) != cwd
            || manager.Capabilities.Connections is not { } connections || manager.Secrets is not { } secrets)
            throw new ToolAuthorizationDeniedException("This command needs administrator approval to use a connection.");
        return await connections.EnvironmentAsync(Guid.Parse((string)facts["id"]!), Guid.Parse((string)facts["version"]!), owner.Agent, secrets, token);
    }

    private static bool Reconnect(string code) => code is "registration_changed" or "admin_changed" or "grant_rejected"
        or "refresh_unknown" or "expired" or "insufficient_lifetime";

    internal static JsonObject Explain(JsonObject result, string code)
    {
        result["reason"] = Reconnect(code) ? "reconnect" : code;
        if (Reconnect(code)) result["reconnectReason"] = code;
        return result;
    }

    private static string Explanation(string code) => code switch
    {
        _ when Reconnect(code) => "Ask an administrator to reconnect Cloudflare before publishing.",
        "not_allowed" => "This Agent cannot use that Cloudflare connection.",
        "paused" => "This Cloudflare connection is paused.",
        "cloudflare_invalid_client" => "The Cloudflare client configuration needs attention from the service operator.",
        "cloudflare_rate_limited" or "cloudflare_connect_failed" => "Cloudflare couldn't be reached or is limiting requests. Try again later.",
        "connection_changed" or "connection_not_found" => "The Cloudflare connection changed. Check `ctl connection list` before publishing.",
        _ => "Could not obtain a Cloudflare credential. Check `ctl connection list` before publishing.",
    };

    internal sealed class ConnectionError(string code, bool approved = false) : ToolAuthorizationDeniedException(
        (approved ? "The command was not started. " : "") + Explanation(code))
    {
        internal override string ErrorType => "connection_unavailable";
        internal override JsonObject ResultFields => Explain(new() { ["provider"] = "cloudflare" }, code);
    }
}
