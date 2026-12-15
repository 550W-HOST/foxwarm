using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// What one ACP agent needs beyond the protocol: how to launch it with its native tools turned off,
// how instructions reach it, how it names Foxwarm tools and reports a failed turn, which agent
// releases are accepted, and how its operator signs in. The driver never names an agent; adding
// an agent means adding a profile here.
internal abstract class AcpProfile
{
    // Profile identifier, the value of `acpRuntimes.<name>.profile` for configurable profiles.
    internal abstract string Id { get; }

    // Default label for Sessions of this profile.
    internal abstract string DisplayName { get; }

    // Launcher looked up on the Main server's PATH when the configuration names none.
    internal abstract string DefaultExecutable { get; }

    // Whether the runtime keeps a Foxwarm-owned agent home. Without one the agent uses the
    // account's own configuration and login.
    internal virtual bool OwnsHome => true;

    // Arguments after the executable. `home` is the runtime's private agent home, or null when
    // the profile owns none.
    internal abstract IReadOnlyList<string> Arguments(string? home);

    // Writes the profile's fixed agent configuration into the home before each run. Idempotent.
    internal virtual void PrepareHome(string home) { }

    // The private working directory of one context.
    internal virtual string ContextDirectory(
        string dataRoot,
        string runtimeName,
        string contextId
    ) =>
        Path.Combine(
            AcpRuntimeConfiguration.RootDirectory(dataRoot, runtimeName),
            "sessions",
            contextId
        );

    // `_meta` for session/new and session/resume. It carries the committed instruction snapshot
    // and the settings that keep the Foxwarm MCP tools declared to the model.
    internal abstract JsonObject SessionMeta(string instructions);

    // Session configuration sent with every session/new and session/resume, or null.
    internal virtual JsonArray? SessionConfigOptions => null;

    // The tool name of a `tool_call` update or of a permission request's `toolCall`.
    internal virtual string? ToolName(JsonObject toolCall) => SessionWait.Text(toolCall["name"]);

    // Whether a tool name belongs to the Foxwarm MCP server. Every other tool is native.
    internal abstract bool IsFoxwarmTool(string? name);

    // A native tool call the profile admits in every layer, judged from its name and input.
    // `context` is the agent's session ID.
    internal virtual bool PermitsNativeTool(JsonObject toolCall, string? home, string? context) =>
        false;

    // Text of each prompt text block. A leading slash would run an agent command; a zero-width
    // space prevents that. Commands later in a message are not escaped.
    internal virtual string EscapePrompt(string text) =>
        text.StartsWith('/') ? "\u200B" + text : text;

    // Whether a message chunk is the agent's own notice rather than model output. Notices are
    // kept out of the assistant text.
    internal virtual bool IsAgentNotice(JsonObject update) => false;

    // Whether a message chunk may be the agent's copy of a request error that follows it. Such a
    // message is removed from the partial text of a failed request.
    internal virtual bool MayEchoError(JsonObject update) => false;

    // Whether session configuration values name the concrete model.
    internal virtual bool ConfigurationNamesModel => true;

    // Observes an agent extension notification. Returns true when it is the agent's own report of
    // the loaded tool surface and that report was accepted; throws when the report is refused.
    internal virtual bool ObserveNotification(
        string method,
        JsonObject parameters,
        JsonObject checkpoint
    ) => false;

    // Whether the run requires an accepted tool-surface report before model output.
    internal virtual bool RequiresToolSurfaceReport => false;

    // Observes a `session/update` for checkpoint metadata such as the model.
    internal virtual void ObserveUpdate(JsonObject update, JsonObject checkpoint) { }

    // Error text when an ordinary-looking result is a failed turn, otherwise null. `text` is
    // the assistant text received since the last committed row.
    internal virtual string? FailedTurn(string stopReason, JsonObject? usage, string text) => null;

    // Removes the failure report from the assistant text of a failed turn.
    internal virtual string WithoutFailure(string text) => text;

    // Arguments that sign the operator in, or null when the agent has no terminal login.
    // Derived from the launch arguments where possible so the two cannot drift.
    internal virtual IReadOnlyList<string>? LoginArguments(string? home) => null;

    // The only agent release this Foxwarm version accepts, or null when any release runs.
    internal virtual string? QualifiedVersion => null;

    // How the operator installs the qualified release.
    internal virtual string? InstallCommand => null;

    // Environment variables removed from the agent's environment, for example ones that would
    // replace the qualified release's components.
    internal virtual IReadOnlyList<string> ClearedEnvironment => [];

    // A reason to refuse resuming a recorded context before the agent starts, or null.
    internal virtual string? ResumeUnavailable(string cwd, string sessionId) => null;

    // Largest Foxwarm tool list, in UTF-8 bytes of the tools/list result, that the agent declares
    // in full. A run whose list is larger fails before its input is submitted, because the agent
    // would silently drop tools. Null when the agent has no known limit.
    internal virtual int? ToolBudgetBytes => null;

    // How long the agent waits for one Foxwarm tool call before abandoning it, or null when it
    // waits indefinitely. A pending approval of an ACP Session expires before this.
    internal virtual TimeSpan? ToolCallTimeout => null;

    // Largest tool-result text, in UTF-8 bytes of its text blocks joined by newlines, that the
    // agent hands its model in full, or null when it has no known limit. Input that arrives
    // during a turn joins a tool result only while the whole text stays within it.
    internal virtual int? ToolResultTextBytes => null;

    // Whether the agent hands its model a tool result's structuredContent in place of its text
    // blocks. The bridge then omits structuredContent, so the model reads the shared tool-result
    // text that native Sessions read.
    internal virtual bool PrefersStructuredContent => false;
}

internal static class AcpProfiles
{
    // Profiles that `acpRuntimes` may select. The Claude Code profile is built in.
    private static readonly AcpProfile[] configurable = [new AntigravityProfile()];

    internal static readonly ClaudeProfile Claude = new();

    internal static IEnumerable<string> Ids => configurable.Select(profile => profile.Id);

    internal static AcpProfile? Find(string? id) =>
        configurable.FirstOrDefault(profile => profile.Id == id);
}
