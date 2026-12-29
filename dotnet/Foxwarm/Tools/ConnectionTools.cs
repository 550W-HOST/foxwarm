using System.Text.Json.Nodes;
using Foxwarm.Secrets;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

[Flags]
internal enum ConnectionServices { None = 0, Cloudflare = 1, GitHub = 2, Both = Cloudflare | GitHub }

internal interface ICommandConnections
{
    int TenantId { get; }
    ConnectionServices Services { get; }
    void Attach(InstanceSecrets secrets);
    JsonObject Available(string agent, string provider);
    JsonObject Approval(Guid id, string agent, JsonObject target);
    Task<IReadOnlyDictionary<string, string>> EnvironmentAsync(JsonObject facts, string agent, InstanceSecrets secrets, CancellationToken token);
}

internal static class ConnectionTools
{
    internal static CtlCommand Command(CtlCommand command, ConnectionServices services) => services switch
    {
        ConnectionServices.GitHub => command with
        {
            Summary = "List GitHub repositories this Agent can use, with their connection IDs.",
            Parameters = [command.Parameters.Single() with { Values = ["github"], Help = "Service to list. Defaults to github." }],
        },
        ConnectionServices.Both => command,
        _ => command with { Parameters = [], Summary = "List Cloudflare connections and accounts this Agent can use for Workers publishing." },
    };

    internal static JsonObject ListDefinition(ConnectionServices services = ConnectionServices.Both)
    {
        var command = Command(CtlRegistry.Find("connection", "list")!, services);
        var properties = new JsonObject();
        if (command.Parameters is [var provider])
            properties["provider"] = new JsonObject
            {
                ["type"] = "string", ["description"] = provider.Help,
                ["enum"] = new JsonArray(provider.Values!.Select(v => JsonValue.Create(v)).ToArray()),
            };
        return new()
        {
            ["type"] = "function", ["name"] = "list_connections", ["strict"] = false,
            ["description"] = command.Summary,
            ["parameters"] = new JsonObject { ["type"] = "object", ["additionalProperties"] = false, ["properties"] = properties },
        };
    }

    internal static JsonObject List(ICommandConnections connections, string agent, JsonObject args)
    {
        var services = connections.Services;
        if (services == ConnectionServices.Cloudflare && args.Count != 0)
            throw new InvalidDataException("connection list takes no arguments.");
        var provider = args.Count == 0 ? services == ConnectionServices.GitHub ? "github" : "cloudflare" : SessionWait.Text(args["provider"]);
        if (args.Count > 1 || provider is not ("cloudflare" or "github") || provider == "cloudflare" && services == ConnectionServices.GitHub)
            throw new InvalidDataException("Choose an available service with --provider.");
        return connections.Available(agent, provider);
    }

    internal static JsonObject Parameter(ConnectionServices services)
    {
        static JsonObject Field(string description) => new() { ["type"] = "string", ["description"] = description };
        var properties = new JsonObject { ["id"] = Field("Connection ID.") };
        if (services.HasFlag(ConnectionServices.Cloudflare))
            properties["project"] = Field((services == ConnectionServices.Both ? "Cloudflare: " : "") + "Worker name to show for approval. This does not limit the credential to that Worker.");
        if (services.HasFlag(ConnectionServices.GitHub))
        {
            var prefix = services == ConnectionServices.Both ? "GitHub: " : "";
            properties["repositoryId"] = Field(prefix + "Repository ID from the list, as a string.");
            properties["access"] = Field(prefix + "Access the command needs: read to clone, fetch and read pull requests; push to push code; pr to create or update pull requests; push_pr for both in one command. Use the least that is enough.");
            properties["access"]!["enum"] = new JsonArray("read", "push", "pr", "push_pr");
        }
        return new()
        {
            ["type"] = "object",
            ["description"] = services switch
            {
                ConnectionServices.GitHub => "Run this command with temporary access to one GitHub repository from `ctl connection list`. Git can use its https://github.com/OWNER/REPO.git remote directly, and GH_TOKEN is set for gh. Later commands don't get this access. Each command needs administrator approval unless a rule already allows it. Omit secretEnv.",
                ConnectionServices.Both => "Run this command with a service from `ctl connection list`. For Cloudflare, pass id and project to publish a Worker; sets CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. For GitHub, pass id, repositoryId and access to use one repository: Git can use its https://github.com/OWNER/REPO.git remote directly, and GH_TOKEN is set for gh. Later commands don't get this access. Each command needs administrator approval unless a rule already allows it. Omit secretEnv.",
                _ => "Publish a Cloudflare Worker with a connection from `ctl connection list`. Each command needs administrator approval unless a rule already allows it. Sets CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. Omit secretEnv.",
            },
            ["properties"] = properties,
            ["required"] = services switch
            {
                ConnectionServices.Cloudflare => new JsonArray("id", "project"),
                ConnectionServices.GitHub => new JsonArray("id", "repositoryId", "access"),
                _ => new JsonArray("id"),
            },
            ["additionalProperties"] = false,
        };
    }

    internal static JsonObject Approval(ICommandConnections connections, JsonObject args, string agent)
    {
        if (!args.ContainsKey("secretEnv") && args["connection"] is JsonObject target
            && Guid.TryParseExact(SessionWait.Text(target["id"]), "D", out var id))
        {
            if (connections.Services.HasFlag(ConnectionServices.Cloudflare) && target.Count == 2
                && SessionWait.Text(target["project"]) is { Length: > 0 and <= 63 } project
                && project.All(c => char.IsAsciiLetterOrDigit(c) || c == '-')) return connections.Approval(id, agent, target);
            if (connections.Services.HasFlag(ConnectionServices.GitHub) && target.Count == 3
                && SessionWait.Text(target["repositoryId"]) is { Length: > 0 and <= 19 } repository && repository[0] != '0' && repository.All(char.IsAsciiDigit)
                && SessionWait.Text(target["access"]) is "read" or "push" or "pr" or "push_pr") return connections.Approval(id, agent, target);
        }
        throw new InvalidDataException(connections.Services switch
        {
            ConnectionServices.Cloudflare => "Use connection with an id and a Worker project name, without secretEnv.",
            ConnectionServices.GitHub => "Use connection with id, repositoryId and access for GitHub, without secretEnv.",
            _ => "Use id and project for Cloudflare, or id, repositoryId and access for GitHub. Do not mix them or include secretEnv.",
        });
    }

    internal static async Task<IReadOnlyDictionary<string, string>> EnvironmentAsync(
        SessionManager manager, SessionOwner owner, ResolvedTool resolved, string? cwd, CancellationToken token)
    {
        if (ToolApprovalScope.Current is not { Connection: { } facts } scope || !ReferenceEquals(scope.Owner, owner)
            || !ReferenceEquals(scope.Primary, resolved) || SessionWait.Text(facts["cwd"]) != cwd
            || manager.Capabilities.Connections is not { } connections || manager.Secrets is not { } secrets)
            throw new ToolAuthorizationDeniedException("This command needs administrator approval to use a connection.");
        return await connections.EnvironmentAsync(facts, owner.Agent, secrets, token);
    }

    private static bool Reconnect(string code) => code is "github_owner_required" or "github_installation_changed" or "registration_changed" or "admin_changed" or "grant_rejected"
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

    private static string GitHubExplanation(string code) => code switch
    {
        "github_owner_required" => "Ask a space administrator who owns the GitHub organization to reconnect it.",
        "github_installation_suspended" => "The GitHub App installation is suspended. Ask its owner to resume it on GitHub, then try again.",
        "github_permissions_required" => "The GitHub App is missing permissions. Ask the account or organization owner to approve them on GitHub, then try again.",
        "github_repository_unavailable" => "This repository is unavailable. It may have been renamed, moved or removed from the GitHub App installation. Ask an administrator to check it and reconnect if needed.",
        "github_sso_required" => "The organization requires single sign-on. Ask the administrator who connected it to sign in to the organization on GitHub, then reconnect.",
        _ when Reconnect(code) => "Ask an administrator to reconnect GitHub.",
        "not_allowed" => "This Agent cannot use that GitHub connection.",
        "paused" => "This GitHub connection is paused.",
        "github_invalid_client" => "The GitHub App configuration needs attention from the service operator.",
        "connection_changed" or "connection_not_found" => "The GitHub connection changed. Check `ctl connection list --provider github`.",
        _ => "GitHub couldn't be reached or is limiting requests. Try again later.",
    };

    internal sealed class ConnectionError(string code, bool approved = false, string provider = "cloudflare", string? repositoryId = null) : ToolAuthorizationDeniedException(
        (approved ? "The command was not started. " : "") + (provider == "github" ? GitHubExplanation(code) : Explanation(code)))
    {
        internal override string ErrorType => "connection_unavailable";
        internal override JsonObject ResultFields
        {
            get
            {
                var result = Explain(new() { ["provider"] = provider }, code);
                if (repositoryId is not null) result["repositoryId"] = repositoryId;
                return result;
            }
        }
    }
}
