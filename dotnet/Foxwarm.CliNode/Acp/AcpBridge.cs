using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Tools;
using static Foxwarm.AcpWire;

namespace Foxwarm.CliNode;

internal sealed class AcpBridge(AcpProfile profile, string agent, bool live)
{
    private readonly ConcurrentDictionary<string, Project> projects = new();
    private readonly Channel<JsonObject> outbound = Channel.CreateBounded<JsonObject>(128);
    private readonly Channel<JsonObject> replies = Channel.CreateBounded<JsonObject>(256);
    private readonly CancellationTokenSource stopped = new();
    private bool initialized;
    private bool started;
    private bool notices;
    private bool compaction;
    private bool form;
    private ClientWebSocket? socket;

    internal static async Task<int> RunAsync(string[] args, CancellationToken token)
    {
        if (args is ["--workspace"])
            return await AcpProject.RunAsync(token);
        if (args is ["--help"] or ["-h"])
        {
            Console.Error.WriteLine("acp pair --profile NAME --url BASE_URL\nacp rotate --profile NAME\nacp login --profile NAME --url BASE_URL\nacp --profile NAME --agent ID [--live-updates]\nacp disconnect --profile NAME");
            return 0;
        }
        var action = args.FirstOrDefault();
        var login = action is "login" or "pair";
        var rotate = action == "rotate";
        var disconnect = args.FirstOrDefault() == "disconnect";
        var options = new Dictionary<string, string>();
        var live = false;
        for (var i = login || rotate || disconnect ? 1 : 0; i < args.Length; i++)
        {
            var option = args[i];
            if (option == "--live-updates")
            {
                live = true;
                continue;
            }
            if (option != "--profile" && option != (login ? "--url" : "--agent")
                || ++i >= args.Length || !options.TryAdd(option, args[i]))
                throw new InvalidDataException("Invalid ACP options. See acp --help.");
        }
        var profile = new AcpProfile(options.GetValueOrDefault("--profile") ?? "default");
        if (disconnect)
            profile.Disconnect();
        else if (rotate || action == "pair")
            await profile.PairAsync(rotate ? null : options.GetValueOrDefault("--url") ?? "", token);
        else if (login)
            await profile.LoginAsync(options.GetValueOrDefault("--url") ?? "", token);
        else
        {
            var bridge = new AcpBridge(profile, options.GetValueOrDefault("--agent") ?? "main", live);
            await bridge.RunAsync(token);
        }
        return 0;
    }

    private async Task RunAsync(CancellationToken token)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(token, stopped.Token);
        try
        {
            var input = Task.Run(() => ReadEditorAsync(stop.Token));
            var output = WriteEditorAsync(stop.Token);
            var done = await Task.WhenAny(
                input,
                output,
                profile.WatchAsync(stop.Token),
                Task.Delay(Timeout.Infinite, stop.Token));
            await done;
            if (done == input)
            {
                replies.Writer.TryComplete();
                await output;
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        finally
        {
            await stop.CancelAsync();
            socket?.Dispose();
            await Task.WhenAll(projects.Values.Select(project => project.CloseAsync()));
        }
    }

    private async Task WriteEditorAsync(CancellationToken token)
    {
        using var writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        await foreach (var frame in replies.Reader.ReadAllAsync(token))
            await writer.WriteLineAsync(frame.ToJsonText().AsMemory(), token);
    }

    private async Task ReadEditorAsync(CancellationToken token)
    {
        using var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true));
        while (await reader.ReadLineAsync(token) is { } line)
        {
            JsonObject? rpc = null;
            try
            {
                rpc = JsonNode.Parse(line) as JsonObject;
                if (rpc is null || Text(rpc["jsonrpc"]) != "2.0" || rpc["id"] is JsonArray or JsonObject)
                {
                    await replies.Writer.WriteAsync(Error(null, -32600, "Invalid request."), token);
                    continue;
                }
                await DispatchAsync(rpc, token);
            }
            catch (JsonException)
            {
                await replies.Writer.WriteAsync(Error(null, -32700, "Parse error."), token);
            }
            catch (Exception error) when (error is InvalidDataException or InvalidOperationException or ArgumentException)
            {
                if (rpc?["id"] is { } id)
                    await replies.Writer.WriteAsync(Error(id, -32602, "Invalid request or project configuration."), token);
            }
        }
    }

    private async Task DispatchAsync(JsonObject rpc, CancellationToken token)
    {
        var method = Text(rpc["method"]);
        var id = rpc["id"];
        var args = rpc["params"] as JsonObject ?? new JsonObject();
        if (method == "initialize" && !started)
        {
            if (args["protocolVersion"] is not JsonValue version || !version.TryGetValue<int>(out var v) || v < 1)
                throw new InvalidDataException();
            initialized = true;
            notices = args["clientCapabilities"]?["session"]?["notices"] is JsonObject;
            form = args["clientCapabilities"]?["elicitation"]?["form"] is JsonObject;
            compaction = args["clientCapabilities"]?["session"]?["compaction"] is JsonObject;
            await replies.Writer.WriteAsync(Reply(id, new JsonObject
            {
                ["protocolVersion"] = 1,
                ["agentInfo"] = new JsonObject { ["name"] = "foxwarm", ["version"] = "1" },
                ["agentCapabilities"] = new JsonObject
                {
                    ["loadSession"] = true,
                    ["sessionCapabilities"] = new JsonObject { ["list"] = new JsonObject(), ["additionalDirectories"] = new JsonObject() },
                },
            }), token);
            return;
        }
        if (!initialized || method is not ("session/list" or "session/load" or "session/new" or "session/prompt" or "session/set_config_option" or "session/cancel" or null))
        {
            if (id is not null)
                await replies.Writer.WriteAsync(Error(id, initialized ? -32601 : -32600, initialized ? "Method not found." : "Initialize first."), token);
            return;
        }
        if (method is null && (socket is null || id is null) || id is null && method != "session/cancel")
            return;
        started = true;
        if (socket is null)
        {
            try
            {
                socket = await profile.ConnectAsync(token);
            }
            catch (Exception) when (!token.IsCancellationRequested)
            {
                if (id is not null)
                    await replies.Writer.WriteAsync(Error(id, -32000, "Cannot connect. Check the instance and run acp login for this profile."), token);
                return;
            }
            _ = PumpAsync(socket, token);
        }
        var frame = new JsonObject { ["kind"] = "editor", ["agent"] = agent, ["rpc"] = rpc, ["live"] = live, ["notices"] = notices };
        if (method is "session/new" or "session/load")
        {
            var root = Required(args, "cwd");
            if (!Path.IsPathFullyQualified(root) || !Directory.Exists(root))
                throw new InvalidDataException();
            var servers = AcpProject.Validate(args["mcpServers"]);
            var directories = new JsonArray();
            if (args.ContainsKey("additionalDirectories"))
            {
                if (args["additionalDirectories"] is not JsonArray { Count: <= 128 } roots)
                {
                    await replies.Writer.WriteAsync(Error(id, -32602, "Provide a list of up to 128 additional directories."), token);
                    return;
                }
                var seen = new HashSet<string>(StringComparer.Ordinal) { root };
                for (var i = 0; i < roots.Count; i++)
                {
                    var path = Text(roots[i]);
                    var problem = path switch
                    {
                        null or "" => "expected a non-empty path",
                        { Length: > 4096 } => "path exceeds 4096 characters",
                        _ when !Path.IsPathFullyQualified(path) => "use an absolute path",
                        _ when File.Exists(path) => "this is a file",
                        _ when !Directory.Exists(path) => "directory does not exist or is inaccessible",
                        _ => null,
                    };
                    if (problem is not null)
                    {
                        var label = path is { Length: > 4096 } ? path[..128] + "…" : path;
                        await replies.Writer.WriteAsync(Error(id, -32602, $"Additional directory {i + 1} ({label}): {problem}."), token);
                        return;
                    }
                    if (seen.Add(path!))
                        directories.Add((JsonNode)path!);
                }
            }
            // Only the editor may name local commands or supply their arguments/environment.
            // Rebuild the setup frame from an allowlist, including no opaque client metadata.
            frame["rpc"] = new JsonObject
            {
                ["jsonrpc"] = "2.0", ["id"] = id!.DeepClone(), ["method"] = method,
                ["params"] = new JsonObject { ["cwd"] = root, ["sessionId"] = Text(args["sessionId"]), ["additionalDirectories"] = directories },
            };
            var key = Guid.NewGuid().ToString("N");
            frame["project"] = key;
            frame["compaction"] = compaction;
            frame["form"] = form;
            projects[key] = new Project(this, key, root, servers);
        }
        else if (method == "session/list" && Text(args["cwd"]) is { } cwd && !Path.IsPathFullyQualified(cwd))
            throw new InvalidDataException();
        await outbound.Writer.WriteAsync(frame, token);
    }

    private async Task PumpAsync(ClientWebSocket connection, CancellationToken token)
    {
        async Task SendAsync()
        {
            await foreach (var frame in outbound.Reader.ReadAllAsync(token))
                await WriteAsync(connection, frame, token);
        }
        async Task ReceiveAsync()
        {
            while (await ReadAsync(connection, token) is { } frame)
            {
                if (Text(frame["kind"]) == "rpc")
                {
                    await replies.Writer.WriteAsync(frame["rpc"]!.AsObject(), token);
                    continue;
                }
                var key = Required(frame, "project");
                if (Text(frame["kind"]) == "detach")
                {
                    if (projects.TryRemove(key, out var old))
                        _ = old.CloseAsync();
                }
                else if (projects.TryGetValue(key, out var project))
                    project.Post(frame, token);
            }
        }
        try
        {
            await await Task.WhenAny(SendAsync(), ReceiveAsync());
        }
        catch (Exception) when (!token.IsCancellationRequested)
        {
            Console.Error.WriteLine("ACP connection lost. Reload the Agent to reconnect.");
        }
        finally
        {
            await stopped.CancelAsync();
        }
    }

    // Each project has a dedicated pipe. A killed editor bridge closes it even on SIGKILL;
    // the project process then owns cleanup of commands and MCP descendants.
    private sealed class Project(AcpBridge bridge, string key, string cwd, JsonArray servers)
    {
        private readonly Channel<JsonObject> calls = Channel.CreateBounded<JsonObject>(64);
        private Task? running;
        private CancellationTokenSource? lifetime;

        internal void Post(JsonObject frame, CancellationToken token)
        {
            if (running is null)
            {
                if (Text(frame["kind"]) != "prepare")
                    throw new InvalidDataException();
                lifetime = CancellationTokenSource.CreateLinkedTokenSource(token);
                running = Task.Run(() => ServeAsync(lifetime.Token));
            }
            if (!calls.Writer.TryWrite(frame))
                throw new IOException();
        }

        private async Task ServeAsync(CancellationToken token)
        {
            try
            {
                var start = ExecNative.SelfStart();
                start.ArgumentList.Add("acp");
                start.ArgumentList.Add("--workspace");
                start.WorkingDirectory = cwd;
                start.UseShellExecute = false;
                start.RedirectStandardInput = start.RedirectStandardOutput = true;
                start.StandardInputEncoding = start.StandardOutputEncoding = new UTF8Encoding(false);
                using var process = Process.Start(start)!;
                var setup = new JsonObject { ["cwd"] = cwd, ["mcpServers"] = servers };
                await process.StandardInput.WriteLineAsync(setup.ToJsonText());
                async Task WriteCallsAsync()
                {
                    await foreach (var call in calls.Reader.ReadAllAsync(token))
                    {
                        token.ThrowIfCancellationRequested();
                        await process.StandardInput.WriteLineAsync(call.ToJsonText().AsMemory(), token);
                    }
                }
                async Task ReadReceiptsAsync()
                {
                    while (await process.StandardOutput.ReadLineAsync(token) is { } line)
                    {
                        var receipt = JsonNode.Parse(line)!.AsObject();
                        receipt["project"] = key;
                        await bridge.outbound.Writer.WriteAsync(receipt, token);
                    }
                }
                try
                {
                    await await Task.WhenAny(ReadReceiptsAsync(), WriteCallsAsync());
                }
                finally
                {
                    process.StandardInput.Close();
                    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                    try { await process.WaitForExitAsync(timeout.Token); }
                    catch (OperationCanceledException) { process.Kill(true); }
                }
            }
            catch (Exception) { }
            finally
            {
                if (calls.Writer.TryComplete() && !token.IsCancellationRequested)
                    await bridge.stopped.CancelAsync();
            }
        }

        internal async Task CloseAsync()
        {
            if (lifetime is not null)
                await lifetime.CancelAsync();
            calls.Writer.TryComplete();
            if (running is not null)
                await running;
            lifetime?.Dispose();
        }
    }
}
