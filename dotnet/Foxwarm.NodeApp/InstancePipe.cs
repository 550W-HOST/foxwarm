using System.IO.Pipes;
using System.Text;

namespace Foxwarm.NodeApp;

// The per-user pipe `Foxwarm.Node.<SID>` through which a further start hands its request to
// the running copy: one bounded line, `open-url <url>` or `show`. Both ends are current-user
// only (the pipe's ACL and the server owner check). The URL handler's process lives only
// long enough to forward the link.
internal static class InstancePipe
{
    internal const int MaxMessage = 16 * 1024;

    // Forwards a request to the running copy, which may still be starting. False when no
    // copy answered within the wait.
    internal static bool Send(string name, string message, TimeSpan? wait = null)
    {
        var deadline = DateTime.UtcNow + (wait ?? TimeSpan.FromSeconds(15));
        // Let the running copy bring its confirmation to the front.
        Foxwarm.WindowsShell.WindowsInstance.AllowSetForegroundWindow(-1);
        while (DateTime.UtcNow < deadline)
        {
            try
            {
                using var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.CurrentUserOnly);
                client.Connect(500);
                var bytes = Encoding.UTF8.GetBytes(message + "\n");
                client.Write(bytes);
                client.Flush();
                var reply = new byte[8];
                return client.Read(reply) > 0;
            }
            catch (Exception error) when (error is TimeoutException or IOException or UnauthorizedAccessException)
            {
                Thread.Sleep(200);
            }
        }
        return false;
    }

    // Serves requests until cancelled; `received` runs on the pipe thread.
    internal static async Task Serve(string name, Action<string> received, NodeAppLog log, CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                await using var server = new NamedPipeServerStream(
                    name,
                    PipeDirection.InOut,
                    1,
                    PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly
                );
                await server.WaitForConnectionAsync(stop);
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop);
                timeout.CancelAfter(TimeSpan.FromSeconds(5));
                var buffer = new byte[MaxMessage + 1];
                var length = 0;
                while (length < buffer.Length)
                {
                    var read = await server.ReadAsync(buffer.AsMemory(length), timeout.Token);
                    if (read == 0)
                        break;
                    length += read;
                    if (Array.IndexOf(buffer, (byte)'\n', length - read, read) >= 0)
                        break;
                }
                var end = Array.IndexOf(buffer, (byte)'\n', 0, length);
                if (end >= 0 && end <= MaxMessage)
                {
                    received(Encoding.UTF8.GetString(buffer, 0, end));
                    await server.WriteAsync("ok\n"u8.ToArray(), timeout.Token);
                }
                else
                    log.Write("pipe_message_rejected");
            }
            catch (OperationCanceledException) when (stop.IsCancellationRequested)
            {
                return;
            }
            catch (Exception error) when (error is IOException or OperationCanceledException or UnauthorizedAccessException)
            {
                log.Write("pipe_error", error.GetType().Name);
                await Task.Delay(200, stop).ContinueWith(_ => { }, TaskScheduler.Default);
            }
        }
    }
}
