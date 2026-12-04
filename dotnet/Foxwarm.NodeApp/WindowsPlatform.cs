using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace Foxwarm.NodeApp;

// Start at login: the Run value `FoxwarmNode` = `"<exe>" --background`, which the installer's
// task writes as well. The installer applied the user's choice, so the first pairing changes
// nothing (ApplyDefault).
internal sealed class WindowsLoginStart : INodeAppLoginStart
{
    internal const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    internal const string ValueName = "FoxwarmNode";

    public bool IsEnabled
    {
        get
        {
            using var key = Registry.CurrentUser.OpenSubKey(RunKey);
            return key?.GetValue(ValueName) is string { Length: > 0 };
        }
    }

    public void SetEnabled(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey, writable: true);
        if (enabled)
            key.SetValue(ValueName, Command(), RegistryValueKind.String);
        else
            key.DeleteValue(ValueName, throwOnMissingValue: false);
    }

    public void ApplyDefault() { }

    internal static string Command() =>
        "\"" + (Environment.ProcessPath ?? throw new IOException("Cannot locate the executable.")) + "\" --background";
}

// Windows Error Reporting restarts the app with `--background` after a crash once it has run
// for 60 seconds. Normal exits (Quit, the installer's --exit) don't restart.
internal sealed class WindowsCrashRestart(NodeAppLog log) : INodeAppCrashRestart
{
    private const uint NoRestartOnReboot = 0x8;
    private const uint NoRestartOnPatch = 0x4;

    public void Register()
    {
        var result = Native.RegisterApplicationRestart("--background", NoRestartOnReboot | NoRestartOnPatch);
        if (result != 0)
            log.Write("restart_registration_failed", "hresult=0x" + result.ToString("x8"));
    }
}

// The environment that commands and terminals start from (design 2.6). Explorer and the
// installer started this process with the environment of that moment; WM_SETTINGCHANGE
// "Environment" announces changes to the user's or the machine's variables. Refresh rebuilds
// the base from the registry as Explorer does (CreateEnvironmentBlock, without inheritance),
// keeping the variables this process received that the registry doesn't define (such as
// overrides from whoever started it). A variable removed from the registry disappears.
internal sealed unsafe class WindowsEnvironment
{
    private readonly HashSet<string> registryAtStart;
    private readonly Dictionary<string, string> processOnly;
    private volatile IReadOnlyDictionary<string, string> current;

    internal WindowsEnvironment()
    {
        var process = ProcessEnvironment();
        var registry = RegistryEnvironment() ?? new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        registryAtStart = new HashSet<string>(registry.Keys, StringComparer.OrdinalIgnoreCase);
        processOnly = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (key, value) in process)
            if (!registryAtStart.Contains(key))
                processOnly[key] = value;
        current = process;
    }

    internal IReadOnlyDictionary<string, string> Current => current;

    internal void Refresh()
    {
        if (RegistryEnvironment() is not { } registry)
            return;
        var next = new Dictionary<string, string>(registry, StringComparer.OrdinalIgnoreCase);
        foreach (var (key, value) in processOnly)
            if (!next.ContainsKey(key))
                next[key] = value;
        current = next;
    }

    private static Dictionary<string, string> ProcessEnvironment()
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
            if (entry.Key is string key && entry.Value is string value)
                result[key] = value;
        return result;
    }

    // The user's environment as a new logon would get it, from the registry.
    private static Dictionary<string, string>? RegistryEnvironment()
    {
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 | 0x0002, out var token)) // TOKEN_QUERY | TOKEN_DUPLICATE
            return null;
        try
        {
            if (!CreateEnvironmentBlock(out var block, token, false))
                return null;
            try
            {
                var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                var cursor = (char*)block;
                while (*cursor != '\0')
                {
                    var entry = new string(cursor);
                    cursor += entry.Length + 1;
                    // Entries such as "=C:=C:\" name per-drive directories, not variables.
                    var separator = entry.IndexOf('=', 1);
                    if (separator > 0)
                        result[entry[..separator]] = entry[(separator + 1)..];
                }
                return result;
            }
            finally
            {
                DestroyEnvironmentBlock(block);
            }
        }
        finally
        {
            CloseHandle(token);
        }
    }

    [DllImport("userenv.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateEnvironmentBlock(out nint environment, nint token, [MarshalAs(UnmanagedType.Bool)] bool inherit);

    [DllImport("userenv.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyEnvironmentBlock(nint environment);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(nint process, uint access, out nint token);

    [DllImport("kernel32.dll")]
    private static extern nint GetCurrentProcess();

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(nint handle);
}
