using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Vector;

internal static class VectorChild
{
    internal static bool IsRequested(string[] args) =>
        args.Length > 0 && args[0] == "--foxwarm-vector-child";

    internal static async Task<bool> TryRunAsync(string[] args)
    {
        if (!IsRequested(args))
            return false;
        if (args.Length != 2)
            throw new InvalidDataException("Vector child requires its local pipe name.");
        using var pipe = new NamedPipeClientStream(
            ".",
            args[1],
            PipeDirection.InOut,
            PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly
        );
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await pipe.ConnectAsync(timeout.Token);
        using var sending = new SemaphoreSlim(1, 1);
        var first =
            await VectorWire.ReadAsync(pipe, timeout.Token) ?? throw new EndOfStreamException();
        if (
            VectorRuntime.Integer(first["version"]) != 1
            || VectorText.Text(first["method"]) != "init"
            || first["input"] is not JsonObject init
        )
            throw new InvalidDataException("Invalid Vector owner initialization.");
        var root = VectorText.Text(init["root"]);
        var config = init["configuration"]!.Deserialize<VectorConfiguration>(VectorWire.Json)!;
        if (!Path.IsPathFullyQualified(root) || !config.Enabled)
            throw new InvalidDataException("Invalid enabled Vector owner configuration.");
        var runtime = new VectorRuntime(root, config);
        runtime.Diagnostic = (code, session) =>
            Console.Error.WriteLine(
                "Vector " + code + (session.Length == 0 ? "" : " session=" + session)
            );
        var active = new ConcurrentDictionary<long, Task>();
        // A request the parent stopped waiting for: its `cancel` message cancels the work.
        var cancellations = new ConcurrentDictionary<long, CancellationTokenSource>();
        var drained = false;
        using var initialization = new CancellationTokenSource();
        Task initializing = Task.CompletedTask;
        Task<JsonObject?>? nextRequest = null;
        try
        {
            // Keep the sole reader active during required initialization so parent loss
            // cancels it. Carry the same pending read into dispatch; never drop a frame.
            nextRequest = VectorWire.ReadAsync(pipe);
            initializing = runtime.StartAsync(initialization.Token);
            if (
                await Task.WhenAny(initializing, nextRequest) == nextRequest
                && await nextRequest is null
            )
                throw new EndOfStreamException("Vector parent disconnected during initialization.");
            await initializing;
            await ReplyAsync(
                pipe,
                sending,
                VectorRuntime.Integer(first["id"]),
                JsonValue.Create(true),
                null
            );
            while (await nextRequest is { } request)
            {
                if (VectorRuntime.Integer(request["version"]) != 1)
                    throw new InvalidDataException("Unsupported Vector owner protocol.");
                var id = VectorRuntime.Integer(request["id"]);
                var method = VectorText.Text(request["method"]);
                if (method == "drain")
                {
                    await Task.WhenAll(active.Values);
                    await runtime.DisposeAsync();
                    drained = true;
                    await ReplyAsync(pipe, sending, id, null, null);
                    return true;
                }
                nextRequest = VectorWire.ReadAsync(pipe);
                if (method == "cancel")
                {
                    if (
                        cancellations.TryGetValue(
                            VectorRuntime.Integer(request["input"]?["requestId"]),
                            out var cancelled
                        )
                    )
                        try
                        {
                            cancelled.Cancel();
                        }
                        catch (ObjectDisposedException) { }
                    continue;
                }
                if (active.Count >= 256)
                {
                    await ReplyAsync(
                        pipe,
                        sending,
                        id,
                        null,
                        new VectorUnavailableException(
                            "VECTOR_UNAVAILABLE",
                            "Vector owner request capacity is full."
                        )
                    );
                    continue;
                }
                var cancellation = new CancellationTokenSource();
                cancellations[id] = cancellation;
                var call = ExecuteAsync(
                    pipe,
                    sending,
                    runtime,
                    id,
                    method,
                    request["input"]?.AsObject() ?? new(),
                    cancellation.Token
                );
                active[id] = call;
                _ = RemoveAsync(active, cancellations, id, call);
            }
        }
        finally
        {
            initialization.Cancel();
            if (!drained)
            {
                pipe.Dispose();
                // Like Source parent-disconnect cleanup, this is bounded derived work, not durable fencing.
                var cleanup = Task.Run(async () =>
                {
                    if (nextRequest is not null)
                        try
                        {
                            await nextRequest;
                        }
                        catch { }
                    try
                    {
                        await initializing;
                    }
                    catch { }
                    await Task.WhenAll(active.Values);
                    await runtime.DisposeAsync();
                });
                try
                {
                    await cleanup.WaitAsync(TimeSpan.FromSeconds(2));
                }
                catch
                {
                    Environment.Exit(0);
                }
            }
        }
        return true;
    }

    private static async Task ExecuteAsync(
        Stream pipe,
        SemaphoreSlim sending,
        VectorRuntime runtime,
        long id,
        string method,
        JsonObject input,
        CancellationToken cancellationToken
    )
    {
        JsonNode? value = null;
        Exception? failure = null;
        try
        {
            value = await VectorWire.DispatchAsync(runtime, method, input, cancellationToken);
        }
        catch (Exception error)
        {
            failure = error;
        }
        try
        {
            await ReplyAsync(pipe, sending, id, value, failure);
        }
        catch { }
    }

    private static async Task RemoveAsync(
        ConcurrentDictionary<long, Task> active,
        ConcurrentDictionary<long, CancellationTokenSource> cancellations,
        long id,
        Task task
    )
    {
        try
        {
            await task;
        }
        finally
        {
            active.TryRemove(id, out _);
            if (cancellations.TryRemove(id, out var cancellation))
                cancellation.Dispose();
        }
    }

    private static Task ReplyAsync(
        Stream pipe,
        SemaphoreSlim sending,
        long id,
        JsonNode? value,
        Exception? error
    ) =>
        VectorWire.WriteAsync(
            pipe,
            sending,
            new()
            {
                ["version"] = 1,
                ["id"] = id,
                ["value"] = value,
                ["error"] = error is null
                    ? null
                    : new JsonObject
                    {
                        ["code"] = error is VectorUnavailableException unavailable
                            ? unavailable.Code
                            : "VECTOR_OPERATION_FAILED",
                        ["message"] = error.Message,
                    },
            }
        );
}
