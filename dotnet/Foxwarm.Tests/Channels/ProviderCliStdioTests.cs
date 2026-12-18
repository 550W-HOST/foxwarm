using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Tests;

// The official CLI Node binary in `--stdio` mode: directly over a pipe, and behind a Provider
// whose connect only hands the pipe to it, driven by Main's real Code and Terminal routes.
public sealed class ProviderCliStdioTests
{
    private static string Cli => Path.Combine(AppContext.BaseDirectory, "Foxwarm.CliNode");

    private sealed class Pipe : IAsyncDisposable
    {
        internal readonly Process Process;
        private readonly Task<string?> firstLine;
        private readonly StreamReader lines;

        internal Pipe(params string[] arguments)
        {
            var info = new ProcessStartInfo(Cli)
            {
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            foreach (var argument in arguments)
                info.ArgumentList.Add(argument);
            Process = Process.Start(info)!;
            _ = Process.StandardError.ReadToEndAsync();
            lines = Process.StandardOutput;
            firstLine = lines.ReadLineAsync();
        }

        internal async Task<JsonObject> Ready() =>
            JsonNode.Parse((await firstLine.WaitAsync(TimeSpan.FromSeconds(20)))!)!.AsObject();

        internal async Task Send(JsonObject frame)
        {
            await Process.StandardInput.WriteLineAsync(frame.ToJsonString());
            await Process.StandardInput.FlushAsync();
        }

        internal async Task<JsonObject> Next(Func<JsonObject, bool>? match = null)
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            while (true)
            {
                var line = await lines.ReadLineAsync(deadline.Token);
                Assert.NotNull(line);
                var frame = JsonNode.Parse(line!)!.AsObject();
                if (match is null || match(frame))
                    return frame;
            }
        }

        public async ValueTask DisposeAsync()
        {
            if (!Process.HasExited)
                Process.Kill(true);
            await Process.WaitForExitAsync();
            Process.Dispose();
        }
    }

    private static JsonObject Request(
        string service,
        string operation,
        JsonObject args,
        string id
    ) =>
        new()
        {
            ["type"] = "node_service_request",
            ["requestId"] = id,
            ["service"] = service,
            ["operation"] = operation,
            ["args"] = args,
        };

    [Fact]
    public async Task Stdio_mode_announces_services_and_answers_only_service_frames()
    {
        if (!OperatingSystem.IsLinux())
            return;
        using var temp = new TempDirectory();
        await using var pipe = new Pipe("--stdio");
        var ready = await pipe.Ready();
        Assert.Equal("node_stdio_ready", ready["type"]!.ToString());
        Assert.Equal(1, ready["services"]!["vscode-fs"]!.GetValue<int>());
        Assert.Equal(2, ready["services"]!["vscode-git"]!.GetValue<int>());
        Assert.Equal(1, ready["services"]!["vscode-pty"]!.GetValue<int>());
        Assert.Equal(1, ready["services"]!["port-tunnel"]!.GetValue<int>());
        await pipe.Send(Request("vscode-fs", "stat", new() { ["path"] = temp.Path }, "r1"));
        var stat = await pipe.Next();
        Assert.Equal("node_service_response", stat["type"]!.ToString());
        Assert.Equal("r1", stat["requestId"]!.ToString());
        Assert.Equal(2, stat["result"]!["type"]!.GetValue<int>());
        await pipe.Send(Request("vscode-fs", "stat", new() { ["path"] = "relative" }, "r2"));
        var failure = await pipe.Next();
        Assert.Equal("node_service_error", failure["type"]!.ToString());
        Assert.Equal("r2", failure["requestId"]!.ToString());
        Assert.NotEmpty(failure["error"]!["code"]!.ToString());
        // A one-way command to an unknown service operation reports through an event, not a reply.
        await pipe.Send(
            new JsonObject
            {
                ["type"] = "node_service_command",
                ["service"] = "vscode-pty",
                ["operation"] = "input",
                ["args"] = new JsonObject { ["terminalId"] = "missing", ["data"] = "x" },
            }
        );
        var error = await pipe.Next();
        Assert.Equal("node_service_event", error["type"]!.ToString());
        Assert.Equal("missing", error["event"]!["terminalId"]!.ToString());
        pipe.Process.StandardInput.Close();
        await pipe.Process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Equal(0, pipe.Process.ExitCode);
    }
}
