using System.Text.Json.Nodes;

namespace Foxwarm.CliNode;

// Tools a host executable adds to this Node, such as the desktop app's desktop_* tools. The
// client advertises Definitions() in every registration, routes Session calls of the names
// Handles() accepts to Execute, and cancels them through Main's tool_call_cancel, Pause and
// the connection's close. External owners keep their own allowlist and never reach them.
internal interface INodeHostTools
{
    // Tool definitions ({name, description, parameters}) for registration. They stay the same
    // for the client's lifetime, so availability is reported by each call, not by the schema.
    JsonArray Definitions();

    bool Handles(string tool);

    // The tool result. A failure throws; NodeFileException carries an error code.
    Task<JsonNode> Execute(string tool, JsonObject? args, CancellationToken token);
}
