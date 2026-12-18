using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Previews;

/// <summary>
/// <c>port_list</c> and <c>port_preview</c>: Node tools that Main runs for the target Node.
/// They are offered on master and on each Node advertising <c>port-tunnel</c>, and they are
/// authorized as Node tools of that Node (`node:&lt;id&gt;/port_list`), so a grant of Node tools
/// there covers them while a grant naming other Node tools, or the <c>node</c> builtin, does
/// not. `ctl node ports` and `ctl node preview` are their commands.
/// </summary>
internal static class PreviewTools
{
    internal const string List = "port_list";
    internal const string Preview = "port_preview";

    internal static bool Owns(string name) => name is List or Preview;

    internal static JsonArray Definitions() =>
        new(
            new JsonObject
            {
                ["type"] = "function",
                ["name"] = List,
                ["description"] = "List the TCP ports listening on a Node's loopback.",
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["additionalProperties"] = false,
                    ["properties"] = new JsonObject(),
                },
            },
            new JsonObject
            {
                ["type"] = "function",
                ["name"] = Preview,
                ["description"] = "Get a browser URL for an HTTP service on a Node.",
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["additionalProperties"] = false,
                    ["properties"] = new JsonObject
                    {
                        ["port"] = new JsonObject
                        {
                            ["type"] = "integer",
                            ["description"] = "TCP port of the HTTP service inside the Node.",
                        },
                        ["remove"] = new JsonObject
                        {
                            ["type"] = "boolean",
                            ["description"] = "Delete the preview instead of returning it.",
                        },
                    },
                    ["required"] = new JsonArray("port"),
                },
            }
        );

    /// <summary>A TCP port number from 1 to 65535, as a JSON integer.</summary>
    internal static int Port(JsonNode? value) =>
        SessionWait.Number(value) is double number && number is >= 1 and <= 65535 && number == Math.Truncate(number)
            ? (int)number
            : throw new Foxwarm.Code.CodeServiceException("InvalidArgument", "port must be a TCP port number from 1 to 65535.", 400);

    internal static async Task<JsonObject> ExecuteAsync(
        SessionManager sessions,
        string name,
        string node,
        JsonObject args,
        CancellationToken token
    )
    {
        try
        {
            return await RunAsync(sessions, name, node, args, token);
        }
        catch (Exception error) when (error is Foxwarm.Code.CodeServiceException or Foxwarm.Limits.TenantLimitException)
        {
            return ToolFailure.Result(error.Message);
        }
    }

    private static async Task<JsonObject> RunAsync(
        SessionManager sessions,
        string name,
        string node,
        JsonObject args,
        CancellationToken token
    )
    {
        var previews = sessions.Previews;
        if (name == List)
        {
            ToolRegistry.Keys(args, []);
            var ports = await (previews is not null
                ? previews.ListeningAsync(node, token)
                : PreviewService.ListeningAsync(sessions, port => LoopbackListeners.OwnPorts().Contains(port), node, token))
                ?? throw new InvalidOperationException("This Node's platform can't list its listening ports.");
            var existing = previews?.List(node).ToDictionary(preview => preview.Port) ?? [];
            foreach (var entry in ports.OfType<JsonObject>())
                if (existing.TryGetValue((int)entry["port"]!, out var preview))
                    entry["previewUrl"] = previews!.Url(preview);
            return new JsonObject { ["nodeId"] = node, ["ports"] = ports };
        }
        ToolRegistry.Keys(args, ["port", "remove"]);
        var port = Port(args["port"]);
        var remove = args["remove"] switch
        {
            null => false,
            JsonValue flag when flag.TryGetValue<bool>(out var parsed) => parsed,
            _ => throw new InvalidDataException("remove must be a boolean."),
        };
        if (previews is null)
            throw new InvalidOperationException("Previews aren't enabled on this server: no preview domain is configured.");
        if (remove)
        {
            var found = previews.List(node).FirstOrDefault(preview => preview.Port == port);
            return new JsonObject
            {
                ["nodeId"] = node,
                ["port"] = port,
                ["removed"] = found is not null && previews.Delete(found.Id),
            };
        }
        var created = await previews.CreateAsync(node, port, token);
        return new JsonObject { ["nodeId"] = node, ["port"] = port, ["url"] = previews.Url(created) };
    }
}
