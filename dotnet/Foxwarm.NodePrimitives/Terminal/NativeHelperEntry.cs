using System.Runtime.InteropServices;
using System.Text;

namespace Foxwarm.Terminal;

/// <summary>Private same-executable helper dispatch, before Main or Desktop startup.</summary>
public static class NativeHelperEntry
{
    public static async Task<bool> TryRunAsync(string[] args)
    {
        if (args.Length == 0 || args[0] != "--code-helper")
            return false;
        AttachParentConsole();
        try
        {
            return await CodeHelperClient.TryRunAsync(args);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            Environment.ExitCode = 1;
            return true;
        }
    }

    // A GUI-subsystem host (Desktop, a Node app) has no console of its own. A helper started
    // from a shell attaches the parent's console so its output and errors reach that shell.
    // A console executable already has one, so this does nothing there.
    internal static void AttachParentConsole()
    {
        if (OperatingSystem.IsWindows() && AttachConsole(uint.MaxValue))
        {
            Console.SetOut(
                new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))
                {
                    AutoFlush = true,
                }
            );
            Console.SetError(
                new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false))
                {
                    AutoFlush = true,
                }
            );
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AttachConsole(uint processId);
}
