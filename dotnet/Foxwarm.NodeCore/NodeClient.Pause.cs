using System.Net.WebSockets;
using System.Text.Json.Nodes;

namespace Foxwarm.CliNode;

// Host controls: Pause/Resume with the admission gate, Kick for the reconnect wait.
// The CLI never calls these.
internal sealed partial class NodeClient
{
    internal const string PausedMessage = "Paused on this computer";
    internal const string PausedCode = "node_paused";

    private readonly object pauseGate = new();
    private bool paused;
    // Cancelled by Pause: admitted foreground exec waits end into the background and browser
    // calls are cancelled. Replaced on Resume.
    private CancellationTokenSource pauseWaits = new();
    private TaskCompletionSource resumed = Completed();
    private TaskCompletionSource? kick;
    private Connection? attemptConnection;
    private CancellationTokenSource? attemptStop;

    // How long Pause waits for admitted calls to finish before it closes the connection.
    internal TimeSpan PauseDrainTimeout { get; init; } = TimeSpan.FromSeconds(10);

    // How long Pause waits for the server to answer its close before aborting the socket.
    internal TimeSpan PauseCloseTimeout { get; init; } = TimeSpan.FromSeconds(5);

    // Test hook: runs after the drain and before the connection closes.
    internal Func<Task>? PauseClosing { get; set; }

    internal bool IsPaused
    {
        get
        {
            lock (pauseGate)
                return paused;
        }
    }

    private static TaskCompletionSource Completed()
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        done.SetResult();
        return done;
    }

    // Pause: refuse new work before any effect, move admitted foreground execs to the
    // background, give other admitted calls up to PauseDrainTimeout, then close the connection
    // with 1000 "Paused on this computer" and stay disconnected until Resume. Background
    // commands keep running; their completions wait in the retry queue. Stopping stays
    // allowed. Returns once the connection is closed.
    internal async Task Pause()
    {
        CancellationTokenSource waits;
        lock (pauseGate)
        {
            if (paused)
                return;
            paused = true;
            resumed = new(TaskCreationOptions.RunContinuationsAsynchronously);
            waits = pauseWaits;
            kick?.TrySetResult();
        }
        Report(new(NodeConnectionState.Paused), "paused", PausedMessage);
        waits.Cancel();
        var admitted = dispatches.Values.Select(dispatch => dispatch.Task).ToArray();
        await Task.WhenAny(Task.WhenAll(admitted), Task.Delay(PauseDrainTimeout));
        if (PauseClosing is { } closing)
            await closing();
        Connection? connection;
        CancellationTokenSource? attempt;
        lock (pauseGate)
        {
            if (!paused)
                return;
            connection = attemptConnection;
            attempt = attemptStop;
            if (connection is not null)
                connection.LocalClose = true;
        }
        if (connection is null)
            return;
        if (connection.Socket.State == WebSocketState.Open)
            await connection.CloseNormally(PausedMessage);
        else if (attempt is not null)
            CancelWait(attempt);
        if (
            await Task.WhenAny(connection.Ended.Task, Task.Delay(PauseCloseTimeout))
            != connection.Ended.Task
        )
        {
            connection.Socket.Abort();
            await connection.Ended.Task;
        }
    }

    // Resume: reopen the gate and connect at once.
    internal void Resume()
    {
        lock (pauseGate)
        {
            if (!paused)
                return;
            paused = false;
            pauseWaits = new();
            resumed.TrySetResult();
        }
        Report(new(NodeConnectionState.Resumed), "resumed", "");
    }

    // Ends the current reconnect wait so the next attempt starts now. No effect while
    // connecting, connected or paused.
    internal void Kick()
    {
        lock (pauseGate)
            kick?.TrySetResult();
    }

    private bool Admit(out CancellationToken pause)
    {
        lock (pauseGate)
        {
            pause = pauseWaits.Token;
            return !paused;
        }
    }

    private bool BeginAttempt(Connection connection, CancellationTokenSource attempt)
    {
        lock (pauseGate)
        {
            if (paused)
                return false;
            attemptConnection = connection;
            attemptStop = attempt;
            return true;
        }
    }

    // A Pause that arrived while the socket was opening closes it as soon as it is open.
    private bool PauseRequested(Connection connection)
    {
        lock (pauseGate)
            return connection.LocalClose;
    }

    private void EndAttempt(Connection? connection)
    {
        if (connection is null)
            return;
        lock (pauseGate)
        {
            if (ReferenceEquals(attemptConnection, connection))
            {
                attemptConnection = null;
                attemptStop = null;
            }
        }
        connection.Ended.TrySetResult();
    }

    private async Task<bool> WaitWhilePaused(CancellationToken stop)
    {
        while (true)
        {
            Task resume;
            lock (pauseGate)
            {
                if (!paused)
                    return !stop.IsCancellationRequested;
                resume = resumed.Task;
            }
            await Task.WhenAny(resume, Task.Delay(Timeout.InfiniteTimeSpan, stop));
            if (stop.IsCancellationRequested)
                return false;
        }
    }

    private async Task<bool> WaitToReconnect(TimeSpan delay, CancellationToken stop)
    {
        TaskCompletionSource wake = new(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (pauseGate)
        {
            if (paused)
                return true;
            kick = wake;
        }
        try
        {
            await Task.WhenAny(Task.Delay(delay, stop), wake.Task);
        }
        finally
        {
            lock (pauseGate)
                if (ReferenceEquals(kick, wake))
                    kick = null;
        }
        return !stop.IsCancellationRequested;
    }

    // The definite refusal for work that arrives while paused, before any effect.
    private static NodeFileException PausedError() => new(PausedCode, PausedMessage);

    private static JsonObject PausedReply(JsonObject frame) =>
        Text(frame, "type") == "tool_call"
            ? ToolCallFailure(frame, PausedError(), execStarted: false)
            : new JsonObject
            {
                ["type"] = "file_transfer_error",
                ["transferId"] = frame["transferId"]?.DeepClone(),
                ["error"] = FileError(PausedError())["message"]?.DeepClone(),
            };
}
