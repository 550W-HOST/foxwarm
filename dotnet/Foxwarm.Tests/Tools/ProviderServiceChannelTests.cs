using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Nodes;

namespace Foxwarm.Tests;

public sealed class ProviderServiceChannelTests
{
    internal static string Script =>
        Path.Combine(AppContext.BaseDirectory, "Tools", "Fixtures", "node-provider-services.py");

    internal static JsonObject Configuration(
        string root,
        string mode = "normal",
        int timeout = 5,
        string? cli = null
    )
    {
        var arguments = new JsonArray(Script, root, mode);
        if (cli is not null)
        {
            arguments.Add(cli);
            arguments.Add(
                Path.GetFullPath(
                    Path.Combine(
                        System.Runtime.InteropServices.RuntimeEnvironment.GetRuntimeDirectory(),
                        "..",
                        "..",
                        ".."
                    )
                )
            );
        }
        return new()
        {
            ["type"] = "executable",
            ["command"] = "python3",
            ["args"] = arguments,
            ["timeoutSeconds"] = (double)timeout,
        };
    }

    internal sealed class Rig : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal readonly NodeConnectionHub Native;
        internal readonly NodeProviderRegistry Registry;
        internal readonly ConcurrentQueue<(Guid Generation, string Reason)> Disconnects = new();

        internal Rig(string mode = "normal", int timeout = 5)
        {
            Native = new NodeConnectionHub(Path.Combine(Temp.Path, "main"));
            Registry = new NodeProviderRegistry(
                Native,
                new JsonObject { ["fixture"] = Configuration(Root, mode, timeout) }
            );
            Registry.ServicesDisconnected += (generation, reason) =>
                Disconnects.Enqueue((generation, reason));
        }

        internal string Root => Path.Combine(Temp.Path, "target");
        internal string Work => Path.Combine(Root, "work");

        internal JsonObject[] Log() =>
            File.Exists(Path.Combine(Root, "channel.jsonl"))
                ? File.ReadAllLines(Path.Combine(Root, "channel.jsonl"))
                    .Select(line => JsonNode.Parse(line)!.AsObject())
                    .ToArray()
                : [];

        internal int Count(string key, string? value = null) =>
            Log()
                .Count(entry =>
                    entry.ContainsKey(key) && (value is null || entry[key]!.ToString() == value)
                );

        internal async Task<Guid> FirstDisconnectAsync()
        {
            for (var attempt = 0; attempt < 100; attempt++)
            {
                if (Disconnects.TryPeek(out var item))
                    return item.Generation;
                await Task.Delay(50);
            }
            throw new TimeoutException("No service disconnect was published.");
        }

        internal Task<JsonObject> Fs(string node, string operation, JsonObject args) =>
            Registry.RequestServiceAsync(
                "fixture/" + node,
                "vscode-fs",
                operation,
                args,
                CancellationToken.None
            );

        public async ValueTask DisposeAsync()
        {
            await Registry.DisposeAsync();
            Native.Dispose();
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Concurrent_lists_never_hide_a_Node_with_a_live_channel()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var rig = new Rig();
        const string node = "fixture/svc";
        var target = await rig.Registry.ServiceAsync(node, "vscode-fs", 1, default);
        await rig.Registry.ListAsync(default);
        var shown = rig.Registry.Projection;
        using var done = new CancellationTokenSource();
        var watching = Task.Run(() =>
        {
            while (!done.IsCancellationRequested)
                Assert.True(rig.Registry.Online(node));
        });
        for (var round = 0; round < 3; round++)
        {
            rig.Registry.ForgetInventories();
            var lists = Enumerable
                .Range(0, 100)
                .Select(_ => Task.Run(() => rig.Registry.ListAsync(default)));
            await Task.WhenAll(lists);
        }
        done.Cancel();
        await watching;
        // Nothing changed, so nothing was published again and the channel stayed.
        Assert.Same(shown, rig.Registry.Projection);
        Assert.Empty(rig.Disconnects);
        await rig.Registry.RequestServiceAsync(
            target,
            "stat",
            new() { ["path"] = rig.Work },
            default
        );
        Assert.Equal(1, rig.Count("connect"));
    }

    [Fact]
    public async Task Filesystem_operations_round_trip_with_service_error_codes_and_statuses()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var rig = new Rig();
        var file = Path.Combine(rig.Work, "notes.txt");
        var missing = await Assert.ThrowsAsync<CodeServiceException>(() =>
            rig.Fs("svc", "read-file", new() { ["path"] = file })
        );
        Assert.Equal(("FileNotFound", 404), (missing.Code, missing.Status));
        await rig.Fs(
            "svc",
            "write-file",
            new()
            {
                ["path"] = file,
                ["contentBase64"] = Convert.ToBase64String("hello 雪"u8),
                ["create"] = true,
                ["overwrite"] = false,
            }
        );
        var exists = await Assert.ThrowsAsync<CodeServiceException>(() =>
            rig.Fs(
                "svc",
                "write-file",
                new()
                {
                    ["path"] = file,
                    ["contentBase64"] = "",
                    ["create"] = true,
                    ["overwrite"] = false,
                }
            )
        );
        Assert.Equal(409, exists.Status);
        Assert.Equal("hello 雪", File.ReadAllText(file));
        var read = await rig.Fs("svc", "read-file", new() { ["path"] = file });
        Assert.Equal(
            "hello 雪",
            System.Text.Encoding.UTF8.GetString(
                Convert.FromBase64String(read["contentBase64"]!.ToString())
            )
        );
        await rig.Fs(
            "svc",
            "rename",
            new()
            {
                ["path"] = file,
                ["newPath"] = file + ".moved",
                ["overwrite"] = false,
            }
        );
        var listing = await rig.Fs("svc", "read-directory", new() { ["path"] = rig.Work });
        Assert.Equal("notes.txt.moved", listing["entries"]![0]!["name"]!.ToString());
        await rig.Fs("svc", "delete", new() { ["path"] = file + ".moved", ["recursive"] = false });
        Assert.False(File.Exists(file + ".moved"));
        var relative = await Assert.ThrowsAsync<CodeServiceException>(() =>
            rig.Fs("svc", "stat", new() { ["path"] = "relative" })
        );
        Assert.Equal("InvalidPath", relative.Code);
        Assert.Equal(1, rig.Count("connect"));
    }

    [Fact]
    public async Task Provider_exit_ends_the_generation_fails_pending_calls_and_next_use_starts_a_new_one()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var rig = new Rig();
        var first = await rig.Registry.ServiceAsync("fixture/svc", "vscode-fs", 1, default);
        var started = rig.Registry.RequestServiceAsync(
            first,
            "stat",
            new() { ["path"] = rig.Work },
            default
        );
        await started;
        var crash = await Assert.ThrowsAsync<CodeServiceException>(() =>
            rig.Registry.RequestServiceAsync(first, "crash", new(), default)
        );
        Assert.Equal(("NodeUnavailable", 503), (crash.Code, crash.Status));
        Assert.Contains("not retried", crash.Message);
        Assert.Equal(first.ConnectionId, await rig.FirstDisconnectAsync());
        // The old target is never silently moved to a replacement generation.
        var stale = await Assert.ThrowsAsync<CodeServiceException>(() =>
            rig.Registry.RequestServiceAsync(first, "stat", new() { ["path"] = rig.Work }, default)
        );
        Assert.Equal("NodeUnavailable", stale.Code);
        Assert.Equal(1, rig.Count("frame", "node_service_request") - 1); // stat before the crash only.
        var second = await rig.Registry.ServiceAsync("fixture/svc", "vscode-fs", 1, default);
        Assert.NotEqual(first.ConnectionId, second.ConnectionId);
        await rig.Registry.RequestServiceAsync(
            second,
            "stat",
            new() { ["path"] = rig.Work },
            default
        );
        Assert.Equal(2, rig.Count("connect"));
        // The crashed request was not replayed on the new generation.
        Assert.Equal(1, rig.Log().Count(e => e["operation"]?.ToString() == "crash"));
    }
}
