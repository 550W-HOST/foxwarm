using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace Foxwarm.Sessions;

internal sealed class ExternalRuntimeException(string message) : IOException(message);

// One CLI process group under `setsid --wait`, with bounded UTF-8 NDJSON output. Root exit is
// observed independently of pipe EOF, and stopping interrupts and then kills the whole group,
// including descendants that outlive the root.
internal sealed class ExternalProcess : IAsyncDisposable
{
    private readonly Process process;
    private readonly Task rootExit;
    private readonly Task stderr;

    private ExternalProcess(Process process, string displayName)
    {
        this.process = process;
        // Drain without logging user/account data. Errors are reported by protocol records or exit status.
        rootExit = DrainExitedProcessAsync(process);
        stderr = DrainAsync(process.StandardError);
        Output = new NdjsonReader(process.StandardOutput.BaseStream, displayName);
    }

    internal NdjsonReader Output { get; }

    internal StreamWriter Input => process.StandardInput;

    internal bool HasExited => process.HasExited;

    internal static ProcessStartInfo StartInfo(
        string executable,
        string cwd,
        IEnumerable<string> arguments
    )
    {
        var start = new ProcessStartInfo("setsid")
        {
            WorkingDirectory = cwd,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false),
        };
        start.ArgumentList.Add("--wait");
        start.ArgumentList.Add("--");
        start.ArgumentList.Add(executable);
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);
        return start;
    }

    internal static ExternalProcess Start(ProcessStartInfo start, string displayName)
    {
        var process = new Process { StartInfo = start };
        if (!process.Start())
            throw new ExternalRuntimeException(displayName + " process could not be started.");
        return new ExternalProcess(process, displayName);
    }

    [DllImport("libc", SetLastError = true)]
    private static extern int kill(int pid, int signal);

    internal void Interrupt() => Interrupt(process);

    private static void Interrupt(Process process)
    {
        try
        {
            if (kill(-process.Id, 2) < 0 && !process.HasExited)
                _ = kill(process.Id, 2);
        }
        catch (InvalidOperationException) { }
    }

    internal Task StopAsync() => StopAsync(process);

    // Waits for the root to exit on its own, for example after its input is closed.
    internal async Task<bool> ExitedWithinAsync(TimeSpan timeout)
    {
        try
        {
            await rootExit.WaitAsync(timeout);
            return true;
        }
        catch (TimeoutException)
        {
            return false;
        }
    }

    private static async Task DrainExitedProcessAsync(Process process)
    {
        // Root lifetime is independent of EOF: an owned descendant may retain both pipes.
        // Closing that group leaves buffered final records available to the normal reader.
        await process.WaitForExitAsync();
        await StopAsync(process);
    }

    private static async Task StopAsync(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                Interrupt(process);
                try
                {
                    await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2));
                }
                catch (TimeoutException)
                {
                    process.Kill(entireProcessTree: true);
                    await process.WaitForExitAsync();
                }
            }
        }
        catch (InvalidOperationException) { }
        finally
        {
            try
            {
                _ = kill(-process.Id, 9);
            }
            catch (InvalidOperationException) { }
        }
    }

    private static async Task DrainAsync(StreamReader reader)
    {
        var buffer = new char[4096];
        while (await reader.ReadAsync(buffer) > 0) { }
    }

    public async ValueTask DisposeAsync()
    {
        await StopAsync();
        await stderr;
        await rootExit;
        process.Dispose();
    }

    // StreamReader.ReadAsync can read ahead after a full byte buffer, even if that buffer
    // ended in LF. An agent waiting for our reply may never write the next byte. Scan each
    // pipe read before asking for more, keeping UTF-8 decoder state across reads.
    internal sealed class NdjsonReader(Stream stream, string displayName)
    {
        internal const int MaxRecordChars = 8 * 1024 * 1024;
        private const int BufferSize = 8192;
        private static readonly UTF8Encoding Utf8 = new(false, true);
        private readonly Decoder decoder = Utf8.GetDecoder();
        private readonly byte[] bytes = new byte[BufferSize];
        private readonly char[] buffer = new char[Utf8.GetMaxCharCount(BufferSize)];
        private bool first = true;
        private int offset;
        private int length;

        internal async Task<string?> ReadAsync(CancellationToken token)
        {
            var line = new StringBuilder();
            while (true)
            {
                if (offset == length)
                {
                    var read = await stream.ReadAsync(bytes.AsMemory(), token);
                    length = decoder.GetChars(bytes, 0, read, buffer, 0, flush: read == 0);
                    offset = 0;
                    if (read == 0)
                    {
                        if (line.Length > 0)
                            throw new ExternalRuntimeException(
                                displayName + " ended with an incomplete NDJSON record."
                            );
                        return null;
                    }
                    if (length == 0)
                        continue; // Only the start of a multibyte character.
                    if (first && buffer[0] == '\uFEFF')
                        offset++;
                    first = false;
                }
                var end = Array.IndexOf(buffer, '\n', offset, length - offset);
                var count = (end < 0 ? length : end) - offset;
                if (line.Length + count > MaxRecordChars)
                    throw new ExternalRuntimeException(
                        displayName + " NDJSON record exceeded the input limit."
                    );
                line.Append(buffer, offset, count);
                offset += count;
                if (end >= 0)
                {
                    offset++;
                    return line.ToString().TrimEnd('\r');
                }
            }
        }
    }
}
