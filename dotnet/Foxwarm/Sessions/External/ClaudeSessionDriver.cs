using System.Diagnostics;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

// Claude Code's NDJSON protocol over `claude -p --input-format stream-json`.
internal sealed class ClaudeSessionDriver(
    SessionManager manager,
    SessionOwner owner,
    LocalSessionTurnHost host
) : ExternalSessionDriver(manager, owner, host)
{
    // Longest approval deadline plus a margin, in milliseconds.
    internal const long RuntimeToolTimeoutMs =
        (Foxwarm.Tools.ToolAuthorizationPolicy.MaxApprovalTimeoutSeconds + 60) * 1000L;

    private ClaudeRuntimeConfiguration config = null!;
    private string? runDirectory;

    protected override string DisplayName => "Claude Code";

    protected override string RuntimeKind => ExternalRuntimeState.ClaudeCode;

    protected override TimeSpan CredentialLifetime => config.CredentialLifetime;

    protected override void Configure(JsonObject envelope) =>
        config = ClaudeRuntimeConfiguration.Capture(
            Manager.Models.ConfigurationOwner?.AppConfiguration
        );

    protected override string ContextDirectory(string externalId) =>
        ContextDirectory(Manager.DataRoot, externalId);

    protected override string? UnavailableReason(string cwd) =>
        config.UnavailableReason(Manager, cwd);

    protected override void ValidateResume()
    {
        if (
            SessionWait.Text(Checkpoint["transcript"]) is not string transcript
            || !File.Exists(transcript)
        )
            throw new ExternalRuntimeException(
                "Claude Code transcript is unavailable. Restore its transcript on master or Clear this Session; the previous input will not be replayed."
            );
    }

    protected override void PrepareCheckpoint()
    {
        base.PrepareCheckpoint();
        Checkpoint["transcript"] ??= TranscriptPath(Cwd, ExternalId);
    }

    protected override JsonObject TextInput(string text) =>
        new() { ["type"] = "text", ["text"] = text };

    protected override JsonObject ImageInput(JsonObject inline) =>
        new()
        {
            ["type"] = "image",
            ["source"] = new JsonObject
            {
                ["type"] = "base64",
                ["media_type"] = inline["mimeType"]?.DeepClone(),
                ["data"] = inline["data"]?.DeepClone(),
            },
        };

    protected override async Task ExecuteAsync(IReadOnlyList<JsonObject> inputParts)
    {
        if (!OperatingSystem.IsLinux())
            throw new PlatformNotSupportedException();
        var endpoint = Manager.RuntimeMcpEndpoint!;
        runDirectory = Path.Combine(Manager.DataRoot, "state", "runtime-runs", Run.Id);
        Directory.CreateDirectory(runDirectory);
        File.SetUnixFileMode(
            runDirectory,
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
        );
        var mcpFile = Path.Combine(runDirectory, "mcp.json");
        var settingsFile = Path.Combine(runDirectory, "settings.json");
        var promptFile = Path.Combine(runDirectory, "instructions.md");
        await PrivateFileAsync(
            mcpFile,
            new JsonObject
            {
                ["mcpServers"] = new JsonObject
                {
                    ["foxwarm"] = new JsonObject
                    {
                        ["type"] = "http",
                        ["url"] = endpoint.AbsoluteUri,
                        // Claude Code otherwise ends HTTP MCP requests after 60 seconds and
                        // idle ones after 5 minutes. Foxwarm tools keep their own bounds and
                        // Stop; this lets a call wait for the longest approval deadline.
                        ["timeout"] = RuntimeToolTimeoutMs,
                        ["headers"] = new JsonObject { ["Authorization"] = "Bearer " + Run.Token },
                    },
                },
            }.ToJsonText()
        );
        await PrivateFileAsync(
            settingsFile,
            new JsonObject
            {
                ["disableAllHooks"] = true,
                ["autoMemoryEnabled"] = false,
                ["disableBundledSkills"] = true,
                ["disableSkillShellExecution"] = true,
                ["permissions"] = new JsonObject { ["defaultMode"] = "dontAsk" },
            }.ToJsonText()
        );
        // The external runtime is a model-facing request: apply the same secret stage.
        await PrivateFileAsync(promptFile, Instructions());
        var process = StartProcess(
            Command(config.Executable, Cwd, mcpFile, settingsFile, promptFile, ResumeId, ExternalId)
        );
        BeginDraft();
        var input = new JsonObject
        {
            ["type"] = "user",
            ["session_id"] = ExternalId,
            ["message"] = new JsonObject
            {
                ["role"] = "user",
                ["content"] = new JsonArray(inputParts.Select(p => (JsonNode)p).ToArray()),
            },
            ["parent_tool_use_id"] = null,
        };
        await MarkSubmittedAsync();
        await process.Input.WriteLineAsync(RedactInput(input).ToJsonText());
        await process.Input.FlushAsync();
        process.Input.Close();
        var resultSeen = false;
        while (await process.Output.ReadAsync(Run.Cancellation.Token) is { } line)
        {
            if (line.Length == 0)
                continue;
            if (JsonNode.Parse(line) is not JsonObject message)
                throw new ExternalRuntimeException("Claude Code emitted an invalid NDJSON event.");
            if (SessionWait.Text(message["session_id"]) is { } reported && reported != ExternalId)
                throw new ExternalRuntimeException(
                    "Claude Code reported a different external Session ID."
                );
            await ObserveAsync(async () =>
            {
                if (SessionWait.Text(message["type"]) == "result")
                {
                    resultSeen = true;
                    // Fence admission before result publication and process termination.
                    Manager.RuntimeCredentials.Retire(Run);
                    await ResultAsync(message);
                    return;
                }
                await ObserveMessageAsync(message);
            });
            if (resultSeen)
                break;
        }
        if (!resultSeen)
            throw new ExternalRuntimeException(
                "Claude Code ended without a result. The input outcome is unknown and will not be replayed automatically."
            );
        await process.StopAsync();
    }

    protected override void Cleanup()
    {
        if (runDirectory is not null && Directory.Exists(runDirectory))
            Directory.Delete(runDirectory, recursive: true);
    }

    private async Task ObserveMessageAsync(JsonObject message)
    {
        var type = SessionWait.Text(message["type"]);
        var subtype = SessionWait.Text(message["subtype"]);
        if (type == "system" && subtype == "init")
        {
            ValidateInit(message);
            if (SessionWait.Text(message["model"]) is { } model)
                Checkpoint["model"] = model;
            if (SessionWait.Text(message["apiKeySource"] ?? message["authMethod"]) is { } auth)
                Checkpoint["authMethod"] = auth;
            await SaveCheckpointAsync();
        }
        if (type == "stream_event" && message["parent_tool_use_id"] is null)
        {
            var delta = message["event"]?["delta"];
            if (SessionWait.Text(delta?["type"]) == "text_delta")
                Text.Append(SessionWait.Text(delta?["text"]));
            if (SessionWait.Text(delta?["type"]) == "thinking_delta")
                Reasoning.Append(SessionWait.Text(delta?["thinking"]));
            PublishDraft();
        }
        if (type == "assistant" && message["parent_tool_use_id"] is null)
        {
            if (!FirstObservation(SessionWait.Text(message["uuid"] ?? message["message"]?["id"])))
                return;
            var parts = new JsonArray();
            foreach (
                var content in (
                    message["message"]?["content"] as JsonArray ?? []
                ).OfType<JsonObject>()
            )
            {
                if (
                    SessionWait.Text(content["type"]) == "text"
                    && SessionWait.Text(content["text"]) is { Length: > 0 } value
                )
                    parts.Add(new JsonObject { ["text"] = value });
                if (
                    SessionWait.Text(content["type"]) == "thinking"
                    && SessionWait.Text(content["thinking"]) is { } thought
                )
                    parts.Add(new JsonObject { ["thinking"] = thought });
                if (SessionWait.Text(content["type"]) == "tool_use")
                    await ObservationAsync(
                        "tool_use",
                        new JsonObject
                        {
                            ["name"] = content["name"]?.DeepClone(),
                            ["id"] = content["id"]?.DeepClone(),
                        }
                    );
            }
            if (parts.Count > 0)
                await AssistantAsync(parts);
        }
        if (type == "system" && subtype is "compact_boundary" or "microcompact_boundary")
            await ObservationAsync(
                "compaction",
                message["compact_metadata"] as JsonObject ?? new JsonObject()
            );
        if (
            type == "user"
            && message["parent_tool_use_id"] is null
            && (message["message"]?["content"] as JsonArray)
                ?.OfType<JsonObject>()
                .Any(c => SessionWait.Text(c["type"]) == "tool_result") == true
        )
            await ObservationAsync("tool_result", new JsonObject());
    }

    private async Task ResultAsync(JsonObject result)
    {
        if (
            result["is_error"]?.GetValue<bool>() == true
            || SessionWait.Text(result["subtype"]) is { } subtype && subtype != "success"
        )
            throw new ExternalRuntimeException(
                "Claude Code reported a failed result; its input and tool outcomes will not be replayed automatically."
            );
        if (LastAssistant is null && SessionWait.Text(result["result"]) is { Length: > 0 } final)
            await AssistantAsync(new JsonArray(new JsonObject { ["text"] = final }));
        var usage = new JsonObject { ["source"] = ExternalRuntimeState.ClaudeCode };
        foreach (
            var key in new[]
            {
                "usage",
                "modelUsage",
                "total_cost_usd",
                "duration_ms",
                "duration_api_ms",
                "num_turns",
                "stop_reason",
            }
        )
            if (result.ContainsKey(key))
                usage[key] = result[key]?.DeepClone();
        // CLI cost may be cumulative across resume; preserve its latest estimate without adding it to API cost.
        await CompleteAsync(usage);
    }

    // Plugins compiled into Claude Code (`<name>@builtin`). The CLI reports them in init even
    // under the runtime's overlay, and flag settings cannot turn them off; only the account's
    // user or managed settings can. Each one listed here was reviewed against 2.1.337: init is
    // otherwise identical and the model request byte-identical with all of them off. Built-ins
    // can register tools, so the tool and MCP checks above stay authoritative, and any other
    // plugin, including a new built-in, still refuses the run.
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

    internal static void ValidateInit(JsonObject message)
    {
        var names = (message["tools"] as JsonArray ?? []).Select(SessionWait.Text).ToArray();
        if (
            names.Any(n =>
                n is null
                || n != "EndConversation"
                    && !n.StartsWith("mcp__foxwarm__", StringComparison.Ordinal)
            ) || !names.Contains("mcp__foxwarm__ctl")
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
            || SessionWait.Text(message["permissionMode"]) is { } mode && mode != "dontAsk"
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

    internal static ProcessStartInfo Command(
        string executable,
        string cwd,
        string mcp,
        string settings,
        string prompt,
        string? resume,
        string id
    ) =>
        // Deliberately inherit normal account authentication/model configuration, with no LLM overrides.
        ExternalProcess.StartInfo(
            executable,
            cwd,
            [
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--tools",
                "",
                "--strict-mcp-config",
                "--mcp-config",
                mcp,
                "--allowedTools",
                "mcp__foxwarm__*",
                "--permission-prompts",
                "none",
                "--permission-mode",
                "dontAsk",
                "--disable-slash-commands",
                "--setting-sources",
                "user",
                "--settings",
                settings,
                // Render the instructions on every request. By default the CLI records the first
                // request's system prompt and replays it on resume, ignoring a refreshed file.
                "--system-prompt-snapshot",
                "off",
                "--append-system-prompt-file",
                prompt,
                resume is null ? "--session-id" : "--resume",
                resume ?? id,
            ]
        );

    internal static string ContextDirectory(string dataRoot, string externalSessionId) =>
        Path.Combine(dataRoot, "state", "claude-runtime", externalSessionId);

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
