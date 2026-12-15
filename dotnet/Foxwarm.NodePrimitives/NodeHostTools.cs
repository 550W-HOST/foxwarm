using System.Text.Json.Nodes;

namespace Foxwarm.Nodes;

// Tools a host executable adds to a Node, such as the desktop_* tools of the Node app and of the
// Desktop app's local Main. The Node core advertises Definitions() in every registration, routes
// Session calls of the names Handles() accepts to Execute, and cancels them through Main's
// tool_call_cancel, Pause and the connection's close; external owners keep their own allowlist
// and never reach them. Main registers them as master's Node tools and cancels them with the
// call's Stop.
internal interface INodeHostTools
{
    // Tool definitions ({name, description, parameters}) for registration. They stay the same
    // for the host's lifetime, so availability is reported by each call, not by the schema.
    JsonArray Definitions();

    bool Handles(string tool);

    // The tool result. A failure throws; HostToolException carries an error code.
    Task<JsonNode> Execute(string tool, JsonObject? args, CancellationToken token);
}

// A host tool's failure with its error code, delivered as `code: message`.
internal sealed class HostToolException(string code, string message) : IOException(message)
{
    internal string Code { get; } = code;

    // The delivered text: the code first, unless the message already starts with it.
    internal static string Text(string code, string message) =>
        message.StartsWith(code + ":", StringComparison.Ordinal) ? message : code + ": " + message;
}
