using System.Diagnostics;

namespace Foxwarm.Tests;

// Test-owned environment for the real browser host: the installed Chromium, and
// (only when this environment cannot give Chromium its own sandbox) a launcher wrapper selected
// through the standard executable variable. Foxwarm itself never disables the sandbox.
internal static class HostedBrowserLauncher
{
    private static readonly Lazy<string?> chromium = new(PrepareChromium);

    internal static string? Chromium => chromium.Value;

    private static string? PrepareChromium()
    {
        var found = new[]
        {
            Environment.GetEnvironmentVariable("FOXWARM_CHROMIUM"),
            Environment.GetEnvironmentVariable("PUPPETEER_EXECUTABLE_PATH"),
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
        }.FirstOrDefault(path => !string.IsNullOrEmpty(path) && File.Exists(path));
        if (found is null || OperatingSystem.IsWindows())
            return null;
        var selected = found;
        if (!StartsWithOwnSandbox(found))
        {
            var directory = Path.Combine(Path.GetTempPath(), "fw-test-chromium-" + Guid.NewGuid());
            Directory.CreateDirectory(directory);
            selected = Path.Combine(directory, "chromium-wrapper.sh");
            File.WriteAllText(selected, $"#!/bin/sh\nexec \"{found}\" --no-sandbox \"$@\"\n");
            File.SetUnixFileMode(selected, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        Environment.SetEnvironmentVariable("PUPPETEER_EXECUTABLE_PATH", selected);
        return selected;
    }

    private static bool StartsWithOwnSandbox(string executable)
    {
        var info = new ProcessStartInfo(executable)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var argument in new[] { "--headless=new", "--disable-gpu", "--dump-dom", "about:blank" })
            info.ArgumentList.Add(argument);
        try
        {
            using var process = Process.Start(info)!;
            process.StandardOutput.ReadToEndAsync();
            process.StandardError.ReadToEndAsync();
            if (process.WaitForExit(20000))
                return process.ExitCode == 0;
            process.Kill(entireProcessTree: true);
            return false;
        }
        catch (System.ComponentModel.Win32Exception)
        {
            return false;
        }
    }

}
