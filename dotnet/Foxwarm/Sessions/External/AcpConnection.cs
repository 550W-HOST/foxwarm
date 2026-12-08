using System.Text.Json.Nodes;
using System.Threading.Channels;

namespace Foxwarm.Sessions;

internal sealed class AcpRequestException(long code, string message) : Exception(message)
{
    internal long Code { get; } = code;
}

// JSON-RPC 2.0 over the agent's stdio, one JSON object per line. One reader parses stdout into an
// ordered inbox; replies are matched by ID in any order. The client implements no fs/* or
// terminal/* methods and advertises neither.
internal sealed class AcpConnection
{
    private readonly ExternalProcess process;
    private readonly string displayName;
    private readonly SemaphoreSlim writer = new(1, 1);
    private readonly Channel<JsonObject> inbox = Channel.CreateUnbounded<JsonObject>(
        new UnboundedChannelOptions { SingleReader = true, SingleWriter = true }
    );
    private long nextId;

    internal AcpConnection(ExternalProcess process, string displayName, CancellationToken token)
    {
        this.process = process;
        this.displayName = displayName;
        Reading = ReadAsync(token);
    }

    // Completes when stdout ends; faults on a protocol violation.
    internal Task Reading { get; }

    private async Task ReadAsync(CancellationToken token)
    {
        try
        {
            while (await process.Output.ReadAsync(token) is { } line)
            {
                if (string.IsNullOrWhiteSpace(line))
                    continue;
                JsonNode? node;
                try
                {
                    node = JsonNode.Parse(line);
                }
                catch (System.Text.Json.JsonException)
                {
                    node = null;
                }
                if (node is not JsonObject message || SessionWait.Text(message["jsonrpc"]) != "2.0")
                    throw new ExternalRuntimeException(
                        displayName + " emitted output that is not an ACP message."
                    );
                await inbox.Writer.WriteAsync(message, token);
            }
            inbox.Writer.TryComplete();
        }
        catch (Exception error)
        {
            inbox.Writer.TryComplete(error);
        }
    }

    // The next message in arrival order, or null when the agent closed its output.
    internal async Task<JsonObject?> ReceiveAsync(CancellationToken token)
    {
        if (!await inbox.Reader.WaitToReadAsync(token))
            return null;
        return inbox.Reader.TryRead(out var message) ? message : null;
    }

    // Waits until a message is available or the agent closed its output.
    internal Task<bool> AvailableAsync(CancellationToken token) =>
        inbox.Reader.WaitToReadAsync(token).AsTask();

    internal async Task<long> RequestAsync(string method, JsonNode parameters)
    {
        var id = Interlocked.Increment(ref nextId);
        await WriteAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = id,
                ["method"] = method,
                ["params"] = parameters,
            }
        );
        return id;
    }

    internal Task NotifyAsync(string method, JsonNode parameters) =>
        WriteAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["method"] = method,
                ["params"] = parameters,
            }
        );

    internal Task RespondAsync(JsonNode? id, JsonNode result) =>
        WriteAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = id?.DeepClone(),
                ["result"] = result,
            }
        );

    internal Task RespondErrorAsync(JsonNode? id, long code, string message) =>
        WriteAsync(
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = id?.DeepClone(),
                ["error"] = new JsonObject { ["code"] = code, ["message"] = message },
            }
        );

    internal async Task WriteAsync(JsonObject message)
    {
        await writer.WaitAsync();
        try
        {
            await process.Input.WriteLineAsync(message.ToJsonText());
            await process.Input.FlushAsync();
        }
        finally
        {
            writer.Release();
        }
    }

    internal async Task CloseInputAsync()
    {
        await writer.WaitAsync();
        try
        {
            process.Input.Close();
        }
        finally
        {
            writer.Release();
        }
    }

    internal static bool IsResponse(JsonObject message, long id) =>
        message["method"] is null
        && message["id"] is JsonValue value
        && value.TryGetValue<long>(out var received)
        && received == id;

    // The result of a reply, or the agent's JSON-RPC error.
    internal static JsonObject Result(JsonObject reply)
    {
        if (reply["error"] is JsonObject error)
            throw new AcpRequestException(
                (long)(SessionWait.Number(error["code"]) ?? 0),
                SessionWait.Text(error["message"]) ?? "Unknown error"
            );
        return reply["result"] as JsonObject ?? new JsonObject();
    }
}
