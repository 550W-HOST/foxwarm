using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// Google Antigravity CLI (`agy acp`). Native tools are turned off in four layers: a fixed custom
// agent that excludes the default components and declares no tools, a PreToolUse hook that denies
// every tool other than Foxwarm's, the permission policy (only Foxwarm tools are allowed), and
// the driver's observation of native tool calls. The home holds the agent, the hook and an empty
// MCP configuration; the operator signs in to it once.
internal sealed class AntigravityProfile : AcpProfile
{
    internal const string AgentName = "foxwarm";
    internal const string AppDataDirectory = "agy";
    internal const string ToolPrefix = "mcp_foxwarm_";

    // The agent body is part of the agent's system prompt and is frozen when a context is
    // created. Session instructions use the replaceable systemPrompt append instead.
    internal const string AgentFile = """
        ---
        name: foxwarm
        description: Foxwarm Session
        mainAgent: true
        subagent: false
        excludeDefaultComponents: true
        tools: []
        inheritMcp: true
        ---
        You are the model of a Foxwarm Session. Use only the tools of the foxwarm MCP server. The instructions for this Session follow.

        """;

    // Hook output is parsed strictly and a failing user hook fails open, so this always prints a
    // decision and denies anything it cannot positively identify. It reads the tool name from the
    // top-level `toolCall` object with a small JSON scanner, so names inside arguments don't count.
    internal const string GuardScript = """
        #!/bin/sh
        # Foxwarm guard: allow only Foxwarm MCP tools. Any doubt denies.
        name=$(awk '
        BEGIN { RS = "\001" }
        {
          s = $0; n = length(s); depth = 0; key = ""; inTool = 0; out = ""
          i = 1
          while (i <= n) {
            c = substr(s, i, 1)
            if (c == "\"") {
              j = i + 1; v = ""
              while (j <= n) {
                d = substr(s, j, 1)
                if (d == "\\") { v = v d substr(s, j + 1, 1); j += 2; continue }
                if (d == "\"") break
                v = v d; j++
              }
              k = j + 1
              while (k <= n && substr(s, k, 1) ~ /[ \t\r\n]/) k++
              if (substr(s, k, 1) == ":") { key = v; i = k + 1; continue }
              if (inTool && depth == 2 && key == "name") out = v
              key = ""; i = j + 1; continue
            }
            if (c == "{" || c == "[") {
              depth++
              if (c == "{" && depth == 2 && key == "toolCall") inTool = 1
              key = ""
            } else if (c == "}" || c == "]") {
              if (inTool && depth == 2) inTool = 0
              depth--
            }
            i++
          }
          print out
        }')
        case "$name" in
          mcp_foxwarm_*)
            case "$name" in
              mcp_foxwarm_ | *[!A-Za-z0-9_-]*) ;;
              *) printf '{"decision":"allow"}\n'; exit 0 ;;
            esac
            ;;
        esac
        printf '{"decision":"deny","reason":"Only Foxwarm tools are available in this Session."}\n'

        """;

    internal const string HooksFile = """
        {"foxwarm-guard":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"sh ./foxwarm-guard.sh","timeout":10}]}]}}

        """;

    internal const string McpConfigFile = """
        {"mcpServers":{}}

        """;

    internal override string Id => "antigravity";

    internal override string DisplayName => "Antigravity";

    internal override string DefaultExecutable => "agy";

    // Measured cutoff is about 60 KB of tool source JSON; the margin absorbs version drift.
    internal override int? ToolBudgetBytes => 48_000;

    // agy abandons an MCP tools/call after three minutes and closes its connection.
    internal override TimeSpan? ToolCallTimeout => TimeSpan.FromMinutes(3);

    internal override IReadOnlyList<string> Arguments(string home) =>
        [
            "acp",
            "--gemini-dir",
            home,
            // Relative to the gemini directory; agy rejects an absolute value.
            "--app-data-dir",
            AppDataDirectory,
            "--disable-telemetry",
            "--agent",
            AgentName,
        ];

    internal override void PrepareHome(string home)
    {
        var config = Path.Combine(home, "config");
        WriteIfChanged(Path.Combine(config, "agents", AgentName + ".md"), AgentFile);
        WriteIfChanged(Path.Combine(config, "foxwarm-guard.sh"), GuardScript);
        WriteIfChanged(Path.Combine(config, "hooks.json"), HooksFile);
        WriteIfChanged(Path.Combine(config, "mcp_config.json"), McpConfigFile);
    }

    internal override JsonObject SessionMeta(string instructions) =>
        new()
        {
            ["antigravity"] = new JsonObject
            {
                ["systemPrompt"] = new JsonObject { ["append"] = instructions },
                // ACP MCP servers are otherwise lazy: the model would see only call_mcp_tool.
                ["eagerMcpServers"] = new JsonArray("foxwarm"),
            },
        };

    // agy adds the tool name to tool calls as a non-standard `name` field.
    internal override bool IsFoxwarmTool(JsonObject toolCall) =>
        SessionWait.Text(toolCall["name"]) is { } name
        && name.StartsWith(ToolPrefix, StringComparison.Ordinal)
        && name.Length > ToolPrefix.Length;

    // A leading slash would expand a built-in command; a zero-width space prevents that.
    internal override string EscapePrompt(string text) =>
        text.StartsWith('/') ? "\u200B" + text : text;

    // A model or executor failure arrives as text starting with a warning sign and ends the turn
    // normally, but without usage. Successful turns always report usage.
    internal override string? FailedTurn(string stopReason, JsonObject? usage, string text)
    {
        if (stopReason != "end_turn" || usage is not null)
            return null;
        var index = FailureIndex(text);
        if (index < 0)
            return null;
        var message = text[(index + 1)..].Trim().Split('\n')[0].Trim();
        return message.Length == 0 ? "unknown error" : message;
    }

    internal override string WithoutFailure(string text)
    {
        var index = FailureIndex(text);
        return index < 0 ? text : text[..index].TrimEnd();
    }

    // The warning sign that starts the final line of the text, or -1.
    private static int FailureIndex(string text)
    {
        var trimmed = text.TrimEnd();
        var index = trimmed.LastIndexOf('⚠');
        if (index < 0)
            return -1;
        var lineStart = trimmed.LastIndexOf('\n', index) + 1;
        return
            string.IsNullOrWhiteSpace(trimmed[lineStart..index]) && !trimmed[index..].Contains('\n')
            ? index
            : -1;
    }

    // `--login` prints a Google link, waits for the pasted code, then exits.
    internal override IReadOnlyList<string> LoginArguments(string home) =>
        [.. Arguments(home), "--login"];

    private static void WriteIfChanged(string path, string content)
    {
        if (!OperatingSystem.IsLinux())
            throw new PlatformNotSupportedException();
        var bytes = Encoding.UTF8.GetBytes(content);
        if (File.Exists(path) && File.ReadAllBytes(path).AsSpan().SequenceEqual(bytes))
            return;
        var directory = Path.GetDirectoryName(path)!;
        var mode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
        Directory.CreateDirectory(directory, mode);
        var temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        using (
            var file = new FileStream(
                temporary,
                new FileStreamOptions
                {
                    Mode = FileMode.CreateNew,
                    Access = FileAccess.Write,
                    UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
                }
            )
        )
            file.Write(bytes);
        File.Move(temporary, path, overwrite: true);
    }
}
