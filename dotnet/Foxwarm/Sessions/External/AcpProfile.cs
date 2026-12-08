using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// What one ACP agent needs beyond the protocol: how to launch it in a Foxwarm-owned home with its
// native tools turned off, how instructions reach it, how it names Foxwarm tools and reports a
// failed turn, and how its operator signs in. The driver never names an agent; adding an agent
// means adding a profile here.
internal abstract class AcpProfile
{
    // Configuration value of `acpRuntimes.<name>.profile`.
    internal abstract string Id { get; }

    // Default label for Sessions of this profile.
    internal abstract string DisplayName { get; }

    // Launcher looked up on the Main server's PATH when the configuration names none.
    internal abstract string DefaultExecutable { get; }

    // Arguments after the executable. `home` is the runtime's private agent home.
    internal abstract IReadOnlyList<string> Arguments(string home);

    // Writes the profile's fixed agent configuration into the home before each run. Idempotent.
    internal virtual void PrepareHome(string home) { }

    // `_meta` for session/new and session/resume. It carries the committed instruction snapshot
    // and the settings that keep the Foxwarm MCP tools declared to the model.
    internal abstract JsonObject SessionMeta(string instructions);

    // Whether a tool call (a `tool_call` update or the `toolCall` of a permission request) is a
    // Foxwarm MCP tool. Every other tool is native to the agent.
    internal abstract bool IsFoxwarmTool(JsonObject toolCall);

    // Text of each prompt text block, for example to keep a leading command from expanding.
    internal virtual string EscapePrompt(string text) => text;

    // Error text when an ordinary-looking result is a failed turn, otherwise null. `text` is
    // the assistant text received since the last committed row.
    internal virtual string? FailedTurn(string stopReason, JsonObject? usage, string text) => null;

    // Removes the failure report from the assistant text of a failed turn.
    internal virtual string WithoutFailure(string text) => text;

    // Arguments that sign the operator in to the home, or null when the agent has no terminal
    // login. Derived from the launch arguments so the two cannot drift.
    internal virtual IReadOnlyList<string>? LoginArguments(string home) => null;

    // Largest Foxwarm tool list, in UTF-8 bytes of the tools/list result, that the agent declares
    // in full. A run whose list is larger fails before its input is submitted, because the agent
    // would silently drop tools. Null when the agent has no known limit.
    internal virtual int? ToolBudgetBytes => null;

    // How long the agent waits for one Foxwarm tool call before abandoning it, or null when it
    // waits indefinitely. A pending approval of an ACP Session expires before this.
    internal virtual TimeSpan? ToolCallTimeout => null;
}

internal static class AcpProfiles
{
    private static readonly AcpProfile[] all = [new AntigravityProfile()];

    internal static IEnumerable<string> Ids => all.Select(profile => profile.Id);

    internal static AcpProfile? Find(string? id) => all.FirstOrDefault(profile => profile.Id == id);
}
