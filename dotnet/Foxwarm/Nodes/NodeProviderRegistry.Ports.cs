using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using static Foxwarm.Nodes.ExecutableNodeProvider;

namespace Foxwarm.Nodes;

internal static class PublishedPortTools
{
    internal const string List = "port_list_published";
    internal const string Publish = "port_publish";
    internal const string Unpublish = "port_unpublish";
    internal const string Unsupported = "This Node doesn't support publishing ports. Choose a Node whose Provider does.";

    internal static bool Owns(string name) => name is List or Publish or Unpublish;

    internal static IEnumerable<JsonObject> Definitions()
    {
        foreach (var name in new[] { List, Publish, Unpublish })
        {
            var command = CtlRegistry.ForTarget("node", name).Single();
            var properties = new JsonObject();
            var schema = new JsonObject
            {
                ["type"] = "object",
                ["properties"] = properties,
                ["additionalProperties"] = false,
            };
            foreach (var parameter in command.Parameters.Where(p => p.Arg != "nodeId"))
                properties[parameter.Arg] = new JsonObject
                {
                    ["type"] = parameter.Type,
                    ["description"] = parameter.Help,
                };
            if (name != List)
                schema["required"] = new JsonArray("port");
            yield return new JsonObject
            {
                ["type"] = "function",
                ["name"] = name,
                ["description"] = command.Summary,
                ["parameters"] = schema,
            };
        }
    }

    internal static Task<JsonObject> ExecuteAsync(
        NodeProviderRegistry registry, string node, string name, JsonObject args, CancellationToken token
    )
    {
        if (name == List)
        {
            ToolRegistry.Keys(args, []);
            return registry.PortsAsync(node, name, null, null, token);
        }
        ToolRegistry.Keys(args, ["port", "udp"]);
        var protocol = args["udp"] switch
        {
            null when !args.ContainsKey("udp") => "tcp",
            JsonValue flag when flag.TryGetValue<bool>(out var udp) => udp ? "udp" : "tcp",
            _ => throw new InvalidDataException("udp must be a boolean."),
        };
        if (SessionWait.Number(args["port"]) is not double port || port != (int)port)
            throw new InvalidDataException("Choose a port from 1 to 65535.");
        return registry.PortsAsync(node, name, (int)port, protocol, token);
    }
}

internal sealed partial class NodeProviderRegistry
{
    // Hosted qualification has already validated describe for this generation.
    internal bool SupportsPortPublishing(string node)
    {
        var slash = node.IndexOf('/');
        return grantFiltered && slash > 0 && providers.TryGetValue(node[..slash], out var provider)
            && provider.PortPublishing;
    }

    internal async Task<JsonObject> PortsAsync(
        string node, string tool, int? port, string? protocol, CancellationToken token
    )
    {
        if (tool != PublishedPortTools.List && (port is not (>= 1 and <= 65535) || protocol is not ("tcp" or "udp")))
            throw new InvalidDataException("Choose TCP or UDP and a port from 1 to 65535.");
        if (!SupportsPortPublishing(node))
            throw new InvalidDataException(PublishedPortTools.Unsupported);
        var descriptor = await ResolveForToolCallAsync(node, token)
            ?? throw new InvalidDataException("Node not found. Check the Node ID.");
        RequireAuthorizationAncestry(node);
        var slash = node.IndexOf('/');
        var provider = providers[node[..slash]];
        var local = node[(slash + 1)..];
        var request = new JsonObject { ["nodeId"] = local };
        JsonObject result;
        if (tool == PublishedPortTools.List)
        {
            var (ports, _) = await provider.ListPortsAsync(request, token);
            return new JsonObject { ["nodeId"] = node, ["ports"] = ports };
        }
        if (tool == PublishedPortTools.Publish)
        {
            if (provider.Quotas is { Ports: var limit })
            {
                if (limit == 0)
                    throw new NodeProviderException("NODE_PROVIDER_PORT_LIMIT", "Publishing ports isn't enabled for this space; ask its operator.");
                var (ports, total) = await provider.ListPortsAsync(request, token);
                if (total >= limit && !ports.Any(p => (int?)p!["port"] == port && (string?)p["protocol"] == protocol))
                    throw new NodeProviderException("NODE_PROVIDER_PORT_LIMIT", "Published port limit reached. Unpublish a port or ask the operator to raise the limit.");
                // The Provider also checks this ceiling atomically, including concurrent calls
                // from a replacement runtime and calls whose replies never reached Core.
                request["limit"] = limit;
            }
            if (SessionWait.Text(descriptor["availability"]) != "ready")
                throw new InvalidDataException("Start the Node before publishing a port.");
            request["port"] = port;
            request["protocol"] = protocol;
            result = Object(await provider.RunAsync("port-publish", request, token));
            ValidatePublishedPort(result, publishing: true);
            if ((int?)result["port"] != port || (string?)result["protocol"] != protocol)
                throw Invalid("Provider returned a different port or protocol.");
        }
        else if (tool == PublishedPortTools.Unpublish)
        {
            request["port"] = port;
            request["protocol"] = protocol;
            result = Object(await provider.RunAsync("port-unpublish", request, token));
            Keys(result, ["removed"]);
            if (result["removed"] is not JsonValue removed || !removed.TryGetValue<bool>(out _))
                throw Invalid("Provider must report whether it removed the published port.");
            result["port"] = port;
            result["protocol"] = protocol;
        }
        else
            throw new InvalidDataException("Unknown port operation.");
        result["nodeId"] = node;
        return result;
    }
}

internal sealed partial class ExecutableNodeProvider
{
    internal async Task<(JsonArray Ports, int Total)> ListPortsAsync(JsonObject request, CancellationToken token)
    {
        var result = Object(await RunAsync("port-list", request, token));
        Keys(result, ["ports", "total"]);
        if (result["ports"] is not JsonArray ports || result["total"] is not JsonValue count
            || !count.TryGetValue<int>(out var total) || total < ports.Count)
            throw Invalid("Provider returned an invalid published port list.");
        var seen = new HashSet<(string, int)>();
        foreach (var entry in ports)
        {
            var item = Object(entry);
            ValidatePublishedPort(item, publishing: false);
            if (!seen.Add(((string)item["protocol"]!, (int)item["port"]!)))
                throw Invalid("Provider returned duplicate published ports.");
        }
        result.Remove("ports");
        return (ports, total);
    }

    internal static void ValidatePublishedPort(JsonObject item, bool publishing)
    {
        Keys(item, publishing
            ? ["port", "protocol", "publicHost", "publicPort", "warning"]
            : ["port", "protocol", "publicHost", "publicPort"]);
        if (SessionWait.Text(item["protocol"]) is not ("tcp" or "udp")
            || Uri.CheckHostName(Bounded(item["publicHost"], 253)) != UriHostNameType.Dns)
            throw Invalid("Provider returned an invalid protocol or public hostname.");
        foreach (var key in new[] { "port", "publicPort" })
            if (item[key] is not JsonValue value || !value.TryGetValue<int>(out var number) || number is < 1 or > 65535)
                throw Invalid("Provider port must be an integer from 1 to 65535.");
        if (item.ContainsKey("warning"))
            Bounded(item["warning"], 1024);
    }
}
