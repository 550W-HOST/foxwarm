using System.IO.Pipes;
using Microsoft.Win32.SafeHandles;

namespace Foxwarm;

internal static class LauncherPipe
{
    internal static async Task<NamedPipeClientStream> ConnectAsync(string name)
    {
        // Node supplies a connected extra stdio pipe on Unix. It has no socket
        // pathname limit and remains separate from the caller's prompt stream.
        if (!OperatingSystem.IsWindows())
            return new NamedPipeClientStream(
                PipeDirection.In,
                isAsync: true,
                isConnected: true,
                new SafePipeHandle((IntPtr)int.Parse(name), ownsHandle: true)
            );
        var pipe = new NamedPipeClientStream(
            ".",
            name,
            PipeDirection.InOut,
            PipeOptions.Asynchronous
        );
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await pipe.ConnectAsync(timeout.Token);
            return pipe;
        }
        catch
        {
            pipe.Dispose();
            throw;
        }
    }
}
