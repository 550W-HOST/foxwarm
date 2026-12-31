using System.Net.WebSockets;
using System.Text.Json.Nodes;

namespace Foxwarm;

// Private transport between the editor bridge and Main. Only the embedded RPC frames
// cross the editor's stdio boundary. Each socket has one reader and one ordered writer.
internal static class AcpWire
{
    internal const string Protocol = "foxwarm-acp-v1";
    internal const int Limit = 16 * 1024 * 1024;
    internal const string Route = "/acp_ws";
    internal const string PairRoute = "/acp_pair";

    internal static string? Text(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    internal static string Required(JsonObject obj, string name) =>
        Text(obj[name]) is { Length: > 0 } text ? text : throw new InvalidDataException("Missing field: " + name);

    internal static JsonObject Reply(JsonNode? id, JsonObject result) =>
        new() { ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(), ["result"] = result };

    internal static JsonObject Error(JsonNode? id, int code, string message) => new()
    {
        ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(),
        ["error"] = new JsonObject { ["code"] = code, ["message"] = message },
    };

    internal static async Task<JsonObject?> ReadAsync(WebSocket socket, CancellationToken token, int limit = Limit)
    {
        var data = new System.Buffers.ArrayBufferWriter<byte>();
        while (true)
        {
            var result = await socket.ReceiveAsync(data.GetMemory(8192), token);
            if (result.MessageType == WebSocketMessageType.Close)
                return null;
            if (result.MessageType != WebSocketMessageType.Text || result.Count + data.WrittenCount > limit)
                throw new InvalidDataException("Invalid ACP bridge message.");
            data.Advance(result.Count);
            if (result.EndOfMessage)
                return JsonNode.Parse(data.WrittenSpan) as JsonObject ?? throw new InvalidDataException();
        }
    }

    internal static ValueTask WriteAsync(WebSocket socket, JsonObject frame, CancellationToken token)
    {
        var data = System.Text.Encoding.UTF8.GetBytes(frame.ToJsonText());
        if (data.Length > Limit)
            throw new InvalidDataException("ACP bridge message exceeds the size limit.");
        return socket.SendAsync(data.AsMemory(), WebSocketMessageType.Text, true, token);
    }
}
