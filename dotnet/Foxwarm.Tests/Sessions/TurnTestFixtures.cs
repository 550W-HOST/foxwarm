using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

internal sealed class ControlledChat : IChatService
{
    private readonly ConcurrentQueue<Func<string, CancellationToken, Task<ChatResult>>> plans =
        new();
    private readonly ConcurrentQueue<Call> calls = new();
    private readonly ConcurrentDictionary<string, TaskCompletionSource<bool>> startedById = new();
    private TaskCompletionSource<ChatResult>? pendingResult;

    public IReadOnlyList<Call> Calls => calls.ToArray();

    public void QueueResult(string result) =>
        plans.Enqueue((_, _) => Task.FromResult(ChatResult.Text(result)));

    public void QueueChatResult(ChatResult result) =>
        plans.Enqueue((_, _) => Task.FromResult(result));

    public void QueueFailure(Exception error) =>
        plans.Enqueue((_, _) => Task.FromException<ChatResult>(error));

    public void QueueAwaitingResult() =>
        plans.Enqueue(
            async (_, token) =>
            {
                pendingResult = new TaskCompletionSource<ChatResult>(
                    TaskCreationOptions.RunContinuationsAsynchronously
                );
                using var registration = token.Register(() => pendingResult.TrySetCanceled(token));
                return await pendingResult.Task;
            }
        );

    public void Complete(string result) => Complete(ChatResult.Text(result));

    public void Complete(ChatResult result) => pendingResult?.TrySetResult(result);

    public async Task WaitForStarted(string sessionId) =>
        await startedById.GetOrAdd(sessionId, _ => NewSignal()).Task;

    public async Task<ChatResult> ChatAsync(
        string sessionId,
        IReadOnlyList<JsonObject> history,
        CancellationToken cancellationToken
    )
    {
        calls.Enqueue(new Call(sessionId, history));
        var plan = plans.TryDequeue(out var queued)
            ? queued
            : ((_, _) => Task.FromResult(ChatResult.Text("ok")));
        var result = plan(sessionId, cancellationToken);
        startedById.GetOrAdd(sessionId, _ => NewSignal()).TrySetResult(true);
        return await result;
    }

    public sealed record Call(string SessionId, IReadOnlyList<JsonObject> History);

    private static TaskCompletionSource<bool> NewSignal() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);
}

internal sealed class BarrierToolExecutor : ITurnToolExecutor
{
    private readonly TaskCompletionSource<bool> started = new(
        TaskCreationOptions.RunContinuationsAsynchronously
    );
    private readonly TaskCompletionSource<bool> release = new(
        TaskCreationOptions.RunContinuationsAsynchronously
    );
    private int invocations;
    public Task Started => started.Task;
    public int Invocations => Volatile.Read(ref invocations);

    public void Release() => release.TrySetResult(true);

    public async Task<JsonNode?> ExecuteAsync(
        JsonObject functionCall,
        CancellationToken cancellationToken
    )
    {
        Interlocked.Increment(ref invocations);
        started.TrySetResult(true);
        await release.Task.WaitAsync(cancellationToken);
        return new JsonObject { ["output"] = "created" };
    }
}

internal sealed class RecordingToolExecutor(JsonObject? response = null) : ITurnToolExecutor
{
    private readonly JsonObject response =
        response ?? ToolFailure.Result("Unknown tool: other_tool");
    private int invocations;
    public int Invocations => Volatile.Read(ref invocations);

    public Task<JsonNode?> ExecuteAsync(
        JsonObject functionCall,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        Interlocked.Increment(ref invocations);
        return Task.FromResult<JsonNode?>((JsonObject)response.DeepClone());
    }
}
