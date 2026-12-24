using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class LiveCall
{
    private sealed class FrameRequest
    {
        internal readonly string Id = Guid.NewGuid().ToString("N");
        internal readonly TaskCompletionSource<string> Result = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private readonly Dictionary<string, FrameRequest> frames = [];
    private string? source;
    private int generation;

    internal async Task<JsonObject> FrameAsync(CancellationToken token)
    {
        if (owner.ToolModel?.Model.ImageInput == false)
            throw new InvalidDataException("The selected model cannot receive images.");
        var frame = new FrameRequest();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token, Token);
        deadline.CancelAfter(TimeSpan.FromSeconds(5));
        try
        {
            RequireCurrent();
            await inbox.Writer.WriteAsync(frame, deadline.Token);
            var jpeg = await frame.Result.Task.WaitAsync(deadline.Token);
            RequireCurrent();
            // Tool result admission decodes the image and stores it as an ordinary history blob.
            return new JsonObject
            {
                ["inlineData"] = new JsonObject { ["mimeType"] = "image/jpeg", ["data"] = jpeg },
            };
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            throw new InvalidDataException(Token.IsCancellationRequested
                ? "The live call ended." : "Timed out capturing the current live frame.");
        }
        finally { frame.Result.TrySetCanceled(); }
    }

    private async Task RequestFrameAsync(FrameRequest frame)
    {
        if (source is null)
        {
            frame.Result.TrySetException(new InvalidDataException("The caller is not sharing a camera or screen."));
            return;
        }
        foreach (var old in frames.Values.Where(old => old.Result.Task.IsCompleted).ToArray())
            frames.Remove(old.Id);
        frames.Add(frame.Id, frame);
        await LiveWire.SendAsync(browser, new JsonObject
        {
            ["type"] = "frame", ["id"] = frame.Id, ["generation"] = generation,
        }, attached.Token);
    }

    private void AcceptFrame(JsonObject message)
    {
        if (source is null || SessionWait.Number(message["generation"]) != generation
            || SessionWait.Text(message["id"]) is not { } id || !frames.Remove(id, out var request))
            return;
        if (SessionWait.Text(message["data"]) is { Length: > 0 } jpeg)
            request.Result.TrySetResult(jpeg);
        else
            request.Result.TrySetException(new InvalidDataException("The current live frame was unavailable."));
    }

    private async Task VideoAsync(JsonObject message, long now)
    {
        if (SessionWait.Number(message["generation"]) is not double next || next <= generation)
            return;
        generation = (int)next;
        source = SessionWait.Text(message["source"]) switch
        {
            "camera" => "camera",
            "screen" => "screen",
            _ => null,
        };
        usage.Video(source is not null, now);
        foreach (var frame in frames.Values)
            frame.Result.TrySetException(new InvalidDataException("The caller changed or stopped sharing video."));
        frames.Clear();
        await AppendAsync(null, source switch
        {
            "camera" => "The user is sharing their camera.",
            "screen" => "The user is sharing their screen.",
            _ => "The user stopped sharing video.",
        }, false);
    }
}
