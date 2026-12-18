using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

// Claude Code through the claude-agent-acp adapter, the built-in `claude-code` runtime. The
// adapter runs the Claude Code CLI it bundles, with the account's own configuration and login.
// Every option below differs from the adapter's default and keeps the runtime's contract: only
// Foxwarm MCP tools, user settings without hooks, the permission mode `default` with Foxwarm tools
// pre-allowed and every other permission refused, per-request instructions, no title request, no
// CLI slash commands, and a Foxwarm tool timeout above the longest approval.
internal sealed class ClaudeProfile : AcpProfile
{
    internal const string ToolPrefix = "mcp__foxwarm__";

    // The adapter release qualified with this Foxwarm version; it bundles Claude Code 2.1.337.
    internal const string AdapterVersion = "0.115.1";

    internal const string AdapterPackage = "@agentclientprotocol/claude-agent-acp";

    // Longest approval deadline plus a margin, in milliseconds.
    internal const long ToolTimeoutMs =
        (Foxwarm.Tools.ToolAuthorizationPolicy.MaxApprovalTimeoutSeconds + 60) * 1000L;

    internal override string Id => "claude";

    internal override string DisplayName => "Claude Code";

    internal override string DefaultExecutable => "claude-agent-acp";

    internal override bool OwnsHome => false;

    internal override IReadOnlyList<string> Arguments(string? home) => [];

    // Runs the bundled CLI's own login for the Main server's account.
    internal override IReadOnlyList<string> LoginArguments(string? home) =>
        ["--cli", "auth", "login"];

    internal override string? QualifiedVersion => AdapterVersion;

    // The adapter would otherwise run another Claude Code than the one qualified with it.
    internal override IReadOnlyList<string> ClearedEnvironment => ["CLAUDE_CODE_EXECUTABLE"];

    internal override string InstallCommand =>
        "npm install -g " + AdapterPackage + "@" + AdapterVersion;

    // Context directories keep the location of Sessions created before the ACP runtime, so a
    // migrated Session resumes its transcript where Claude Code stored it.
    internal override string ContextDirectory(
        string dataRoot,
        string runtimeName,
        string contextId
    ) => Path.Combine(dataRoot, "state", "claude-runtime", contextId);

    internal override JsonObject SessionMeta(string instructions) =>
        new()
        {
            // Render the instructions on every request. By default the CLI records the first
            // request's system prompt and replays it on resume.
            ["systemPrompt"] = new JsonObject { ["append"] = instructions, ["snapshot"] = false },
            ["claudeCode"] = new JsonObject
            {
                ["options"] = new JsonObject
                {
                    ["tools"] = new JsonArray(),
                    ["settingSources"] = new JsonArray("user"),
                    ["strictMcpConfig"] = true,
                    ["allowedTools"] = new JsonArray(ToolPrefix + "*"),
                    ["settings"] = new JsonObject
                    {
                        ["disableAllHooks"] = true,
                        ["autoMemoryEnabled"] = false,
                        ["disableBundledSkills"] = true,
                        ["disableSkillShellExecution"] = true,
                    },
                    ["extraArgs"] = new JsonObject { ["disable-slash-commands"] = null },
                    // A set title suppresses the title request the adapter otherwise sends with
                    // conversation text on every process start.
                    ["title"] = "Foxwarm Session",
                    ["allowDangerouslySkipPermissions"] = false,
                    // Claude Code otherwise ends an MCP call after 60 seconds; a call may wait
                    // for the longest approval.
                    ["env"] = new JsonObject { ["MCP_TOOL_TIMEOUT"] = ToolTimeoutMs.ToString() },
                },
                ["emitRawSDKMessages"] = new JsonArray(
                    new JsonObject { ["type"] = "system", ["subtype"] = "init" }
                ),
            },
        };

    // The adapter starts in its own default mode and resumes the mode a transcript recorded.
    internal override JsonArray SessionConfigOptions =>
        [new JsonObject { ["configId"] = "mode", ["value"] = "default" }];

    internal override string? ToolName(JsonObject toolCall) =>
        SessionWait.Text(toolCall["_meta"]?["claudeCode"]?["toolName"])
        ?? SessionWait.Text(toolCall["name"]);

    internal override bool IsFoxwarmTool(string? name) =>
        name is not null
        && name.StartsWith(ToolPrefix, StringComparison.Ordinal)
        && name.Length > ToolPrefix.Length;

    // The adapter marks its own notices and warnings.
    internal override bool IsAgentNotice(JsonObject update) =>
        update["_meta"]?["claudeCode"]?["kind"] is not null;

    // Model output carries the Messages API message ID (`msg_…`); the text of a failed request
    // carries a transcript UUID. A gateway with other IDs loses at most the last partial message
    // of a failed request.
    internal override bool MayEchoError(JsonObject update) =>
        SessionWait.Text(update["messageId"]) is not { } id
        || !id.StartsWith("msg_", StringComparison.Ordinal);

    // The model option's value is `default`, not a model name; init and usage report the model.
    internal override bool ConfigurationNamesModel => false;

    internal override bool RequiresToolSurfaceReport => true;

    // Claude Code 2.1.337 shows its model structuredContent as JSON and drops the text blocks.
    internal override bool PrefersStructuredContent => true;

    internal override bool ObserveNotification(
        string method,
        JsonObject parameters,
        JsonObject checkpoint
    )
    {
        if (
            method != "_claude/sdkMessage"
            || parameters["message"] is not JsonObject message
            || SessionWait.Text(message["type"]) != "system"
            || SessionWait.Text(message["subtype"]) != "init"
        )
            return false;
        ValidateInit(message);
        if (SessionWait.Text(message["model"]) is { Length: > 0 } model)
            checkpoint["model"] = model;
        if (SessionWait.Text(message["claude_code_version"]) is { Length: > 0 } version)
            checkpoint["cliVersion"] = version;
        if (SessionWait.Text(message["apiKeySource"]) is { Length: > 0 } auth)
            checkpoint["authMethod"] = auth;
        return true;
    }

    internal override void ObserveUpdate(JsonObject update, JsonObject checkpoint)
    {
        if (
            SessionWait.Text(update["sessionUpdate"]) == "usage_update"
            && SessionWait.Text(update["_meta"]?["_claude/model"]) is { Length: > 0 } model
        )
            checkpoint["model"] = model;
    }

    internal override string? ResumeUnavailable(string cwd, string sessionId) =>
        File.Exists(TranscriptPath(cwd, sessionId))
            ? null
            : "Claude Code transcript is unavailable. Restore its transcript on master or Clear this Session; the previous input will not be replayed.";

    internal override TimeSpan? ToolCallTimeout => TimeSpan.FromMilliseconds(ToolTimeoutMs);

    // Plugins compiled into Claude Code (`<name>@builtin`). The CLI reports them in init, and
    // flag settings cannot turn them off; only the account's user or managed settings can. Each
    // one listed here was reviewed against 2.1.337: init is otherwise identical and the model
    // request byte-identical with all of them off. Built-ins can register tools, so the tool and
    // MCP checks stay authoritative, and any other plugin, including a new built-in, still
    // refuses the run.
    private static readonly HashSet<string> ReviewedBuiltinPlugins = new(StringComparer.Ordinal)
    {
        // Chooses AGENTS.md as project instructions; project instructions are not loaded here.
        "cc-plugin-agents-md",
        // A plugin-authoring skill, unreachable because the Skill tool is removed.
        "cc-plugin-plugin-authoring",
        // Refuses calls that send the account's or git's email address as a client identity.
        "cc-plugin-privacy",
        // Analytics API for other plugins.
        "cc-plugin-telemetry",
        // Spinner and turn-end words.
        "cc-plugin-verbs",
    };

    private static bool ReviewedBuiltinPlugin(JsonNode? plugin) =>
        plugin is JsonObject entry
        && SessionWait.Text(entry["name"]) is { } name
        && ReviewedBuiltinPlugins.Contains(name)
        && SessionWait.Text(entry["path"]) == "builtin"
        && SessionWait.Text(entry["source"]) == name + "@builtin";

    // Refuses a run whose loaded tool surface differs from the profile's: any tool other than
    // Foxwarm's, a mode other than `default`, a failed or extra MCP server, or an unreviewed plugin.
    internal static void ValidateInit(JsonObject message)
    {
        var names = (message["tools"] as JsonArray ?? []).Select(SessionWait.Text).ToArray();
        if (
            names.Any(n =>
                n is null
                || n != "EndConversation" && !n.StartsWith(ToolPrefix, StringComparison.Ordinal)
            ) || !names.Contains(ToolPrefix + "ctl")
        )
            throw new ExternalRuntimeException(
                "Claude Code did not report the required MCP-only tool set."
            );
        var servers = (message["mcp_servers"] as JsonArray ?? []).OfType<JsonObject>().ToArray();
        if (
            servers.Length != 1
            || SessionWait.Text(servers[0]["name"]) != "foxwarm"
            || SessionWait.Text(servers[0]["status"]) != "connected"
            || (message["mcp_server_errors"] as JsonArray)?.Count > 0
            || SessionWait.Text(message["permissionMode"]) != "default"
        )
            throw new ExternalRuntimeException(
                "Claude Code configuration loaded unsupported plugins or MCP servers. Review its managed configuration before retrying."
            );
        var plugins = message["plugins"] switch
        {
            null => [],
            JsonArray list => list,
            _ => throw new ExternalRuntimeException("Claude Code reported an invalid plugin list."),
        };
        foreach (var plugin in plugins)
            if (!ReviewedBuiltinPlugin(plugin))
                throw new ExternalRuntimeException(
                    "Claude Code loaded an unsupported plugin ("
                        + (
                            (plugin as JsonObject) is { } entry
                                ? SessionWait.Text(entry["source"] ?? entry["name"])
                                : null
                        )
                        + "). Turn it off in the account's Claude Code settings (enabledPlugins) or review its managed configuration before retrying."
                );
    }

    // Where Claude Code stores the transcript of a context.
    internal static string TranscriptPath(string cwd, string id)
    {
        var config =
            Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR")
            ?? Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                ".claude"
            );
        return Path.Combine(
            config,
            "projects",
            Regex.Replace(cwd, "[^a-zA-Z0-9]", "-"),
            id + ".jsonl"
        );
    }
}
