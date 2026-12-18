using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// Google Antigravity CLI (`agy acp`). Native tools are turned off in four layers: a fixed custom
// agent that excludes the default components and declares only `read_file`, a PreToolUse hook
// that denies every tool other than Foxwarm's, the permission policy (only Foxwarm tools are
// allowed), and the driver's observation of native tool calls. The one exception in every layer
// is `read_file` on a file that agy offloaded from a tool result of the same context: agy shows
// the model only images of at most 10 KiB and text of at most 10,240 bytes in a tool result, and
// replaces a larger image with a file reference and a larger text with a preview and the file
// that holds it. The home holds the agent, the hook and an empty MCP configuration; the operator
// signs in to it once.
internal sealed class AntigravityProfile : AcpProfile
{
    internal const string AgentName = "foxwarm";
    internal const string AppDataDirectory = "agy";
    internal const string ToolPrefix = "mcp_foxwarm_";
    internal const string OffloadReader = "read_file";

    // The agent body is part of the agent's system prompt and is frozen, together with its tool
    // list, when a context is created. Session instructions use the replaceable systemPrompt
    // append instead.
    internal const string AgentFile = """
        ---
        name: foxwarm
        description: Foxwarm Session
        mainAgent: true
        subagent: false
        excludeDefaultComponents: true
        tools: [read_file]
        inheritMcp: true
        ---
        You are the model of a Foxwarm Session. Use only the tools of the foxwarm MCP server, with one exception: a tool result offloaded to a `file:///…` path, either an image shown as `[Resource offloaded to file:///…]` or a truncated output whose full text is in a file, can be opened with `read_file` on that path, without `file://`, when you need it. `read_file` opens nothing else. The instructions for this Session follow.

        """;

    // Hook output is parsed strictly and a failing or timed-out user hook fails open, so this
    // always prints a decision, in linear time, and denies anything it cannot positively
    // identify. A small JSON scanner reads the tool name from the top-level `toolCall` object,
    // `read_file`'s `Path` from its `args` and the top-level `conversationId`, each required
    // exactly once, so names inside arguments don't count. Values are cut by index, never built
    // up character by character; an input over 16 MiB (agy sends at most the 8 MiB MCP body
    // limit plus context) or a `Path` over 4096 bytes is not identified, and an escape in the path
    // or the context is refused.
    internal static string GuardScript(string home) =>
        "#!/bin/sh\n"
        + "# Foxwarm guard: allow only Foxwarm MCP tools, and read_file on this context's\n"
        + "# offloaded tool results. Any doubt denies.\n"
        + "home='"
        + home.Replace("'", "'\\''", StringComparison.Ordinal)
        + "'\n"
        + GuardBody;

    private const string GuardBody = """
        fields=$(LC_ALL=C awk '
        BEGIN { RS = "\001" }
        {
          s = $0; n = length(s)
          # Larger than any input agy sends for a Foxwarm call: identify nothing.
          if (n > 16777216) { print ""; print ""; print ""; exit }
          depth = 0; key = ""; inTool = 0; inArgs = 0
          name = ""; conv = ""; path = ""; nn = 0; nc = 0; np = 0
          i = 1
          while (i <= n) {
            c = substr(s, i, 1)
            if (c == "\"") {
              # Find the closing quote by index; values are cut once, never built up.
              j = i + 1
              while (j <= n) {
                d = substr(s, j, 1)
                if (d == "\\") { j += 2; continue }
                if (d == "\"") break
                j++
              }
              k = j + 1
              while (k <= n && substr(s, k, 1) ~ /[ \t\r\n]/) k++
              if (substr(s, k, 1) == ":") {
                key = j - i - 1 <= 32 ? substr(s, i + 1, j - i - 1) : ""
                i = k + 1
                continue
              }
              if (inTool && depth == 2 && key == "name") { name = substr(s, i + 1, j - i - 1); nn++ }
              if (depth == 1 && key == "conversationId") { conv = substr(s, i + 1, j - i - 1); nc++ }
              if (inArgs && depth == 3 && key == "Path") {
                np++
                path = j - i - 1 <= 4096 ? substr(s, i + 1, j - i - 1) : ""
              }
              key = ""; i = j + 1; continue
            }
            if (c == "{" || c == "[") {
              depth++
              if (c == "{" && depth == 2 && key == "toolCall") inTool = 1
              if (c == "{" && depth == 3 && inTool && key == "args") inArgs = 1
              key = ""
            } else if (c == "}" || c == "]") {
              if (inArgs && depth == 3) inArgs = 0
              if (inTool && depth == 2) inTool = 0
              depth--
            }
            i++
          }
          if (nn != 1) name = ""
          if (nc != 1) conv = ""
          if (np != 1) path = ""
          print name; print conv; print path
        }')
        name=$(printf '%s\n' "$fields" | sed -n 1p)
        conv=$(printf '%s\n' "$fields" | sed -n 2p)
        path=$(printf '%s\n' "$fields" | sed -n 3p)
        # <home>/agy/brain/<conversation>/.system_generated/steps/<n>/media_<name> or output.txt,
        # a regular file reached without symbolic links or dot segments.
        media() {
          case "$1$2" in *\\*) return 1 ;; esac
          case "$2" in '' | . | .. | */*) return 1 ;; esac
          brain="$home/agy/brain"
          case "$1" in "$brain/$2/.system_generated/steps/"*) ;; *) return 1 ;; esac
          rest=${1#"$brain/$2/.system_generated/steps/"}
          step=${rest%%/*}
          file=${rest#*/}
          case "$step" in '' | *[!0-9]*) return 1 ;; esac
          case "$file" in media_* | output.txt) ;; *) return 1 ;; esac
          case "$file" in */*) return 1 ;; esac
          for dir in "$home/agy" "$brain" "$brain/$2" "$brain/$2/.system_generated" \
            "$brain/$2/.system_generated/steps" "$brain/$2/.system_generated/steps/$step"; do
            [ -d "$dir" ] && [ ! -L "$dir" ] || return 1
          done
          [ -f "$1" ] && [ ! -L "$1" ]
        }
        case "$name" in
          mcp_foxwarm_*)
            case "$name" in
              mcp_foxwarm_ | *[!A-Za-z0-9_-]*) ;;
              *) printf '{"decision":"allow"}\n'; exit 0 ;;
            esac
            ;;
          read_file)
            if media "$path" "$conv"; then
              printf '{"decision":"allow"}\n'
              exit 0
            fi
            ;;
        esac
        printf '{"decision":"deny","reason":"Only Foxwarm tools, and read_file on an offloaded tool result, are available in this Session."}\n'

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

    // agy writes a tool result whose text exceeds 10,240 bytes to a file and gives the model a
    // head and tail preview (measured with 1.5.30); the margin absorbs redaction and drift.
    internal override int? ToolResultTextBytes => 10_240 - 512;

    internal override IReadOnlyList<string> Arguments(string? home) =>
        [
            "acp",
            "--gemini-dir",
            home!,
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
        WriteIfChanged(Path.Combine(config, "foxwarm-guard.sh"), GuardScript(home));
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

    // `read_file` on a file that agy offloaded from a tool result of this context, at the path
    // agy reports: the same rule as the guard hook.
    internal override bool PermitsNativeTool(JsonObject toolCall, string? home, string? context)
    {
        if (home is null || ToolName(toolCall) != OffloadReader)
            return false;
        var path = SessionWait.Text(toolCall["args"]?["Path"]);
        if (toolCall["rawInput"]?["Path"] is { } raw && SessionWait.Text(raw) != path)
            return false;
        return OffloadedFile(home, context, path);
    }

    // <home>/agy/brain/<context>/.system_generated/steps/<n>/media_<name> (an offloaded image) or
    // output.txt (offloaded text), a regular file reached without symbolic links or dot segments.
    internal static bool OffloadedFile(string home, string? context, string? path)
    {
        if (
            path is null
            || context is null or "" or "." or ".."
            || context.Contains('/')
            || (path + context).Contains('\\')
        )
            return false;
        var brain = home + "/agy/brain";
        var steps = brain + "/" + context + "/.system_generated/steps/";
        if (!path.StartsWith(steps, StringComparison.Ordinal))
            return false;
        var rest = path[steps.Length..].Split('/');
        if (
            rest.Length != 2
            || rest[0].Length == 0
            || !rest[0].All(char.IsAsciiDigit)
            || (!rest[1].StartsWith("media_", StringComparison.Ordinal) && rest[1] != "output.txt")
        )
            return false;
        string[] directories =
        [
            home + "/agy",
            brain,
            brain + "/" + context,
            brain + "/" + context + "/.system_generated",
            steps[..^1],
            steps + rest[0],
        ];
        return directories.All(directory =>
                Directory.Exists(directory) && new DirectoryInfo(directory).LinkTarget is null
            )
            && File.Exists(path)
            && new FileInfo(path).LinkTarget is null;
    }

    // agy adds the tool name to tool calls as a non-standard `name` field.
    internal override bool IsFoxwarmTool(string? name) =>
        name is not null
        && name.StartsWith(ToolPrefix, StringComparison.Ordinal)
        && name.Length > ToolPrefix.Length;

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
    internal override IReadOnlyList<string> LoginArguments(string? home) =>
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
