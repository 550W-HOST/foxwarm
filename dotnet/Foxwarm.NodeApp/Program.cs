using Foxwarm.CliNode;
using Foxwarm.Tools;
using Foxwarm.WindowsShell;

namespace Foxwarm.NodeApp;

internal static class Program
{
    // Names the per-user lock `Foxwarm.Node.<SID>`, the installer's exit event
    // `Foxwarm.Node.Exit.<SID>` and the forwarding pipe `Foxwarm.Node.<SID>`.
    internal static readonly WindowsInstance Instance = new("Foxwarm.Node");

    [STAThread]
    private static int Main(string[] args)
    {
        // Same-executable helpers first, before the instance lock, any UI or logging.
        if (Foxwarm.Terminal.NativeHelperEntry.TryRunAsync(args).GetAwaiter().GetResult())
            return Environment.ExitCode;
        if (LocalTriggerHelper.TryRun(args).GetAwaiter().GetResult() is int triggerExit)
            return triggerExit;
        if (ExecNative.Helper(args) is int helperExit)
            return helperExit;
        // The installer stops this executable's running copy before changing its files.
        if (args is ["--exit"])
            return Instance.RequestExit();
        var start = StartRequest.Parse(args);
        using var instance = Instance.Lock();
        if (!WindowsInstance.TryAcquire(instance))
        {
            // A further start hands its link to the running copy, or asks it to show itself;
            // a further sign-in start changes nothing.
            if (start.Url is { } url)
                return InstancePipe.Send(Instance.Name(), "open-url " + url) ? 0 : 1;
            if (!start.Background)
                InstancePipe.Send(Instance.Name(), "show", TimeSpan.FromSeconds(5));
            return 0;
        }
        try
        {
            using var exitRequests = Instance.Requests("Exit");
            return new NodeAppHost(start, exitRequests).Run();
        }
        finally
        {
            instance.ReleaseMutex();
        }
    }
}

// `--background` (sign-in start, crash restart) starts quietly; `--open-url <url>` comes from
// the foxwarm-node scheme handler. Other arguments are ignored.
internal sealed record StartRequest(bool Background, string? Url)
{
    internal static StartRequest Parse(string[] args)
    {
        var background = false;
        string? url = null;
        for (var index = 0; index < args.Length; index++)
        {
            if (args[index] == "--background")
                background = true;
            else if (args[index] == "--open-url" && index + 1 < args.Length)
                url = args[++index];
        }
        return new(background, url is { Length: > 0 and <= NodePairingLink.MaxLinkLength } ? url : null);
    }
}
