using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using static Foxwarm.AcpWire;

namespace Foxwarm.CliNode;

internal sealed class AcpProject(string cwd, JsonArray servers, string temp, CancellationToken lifetime)
{
    private readonly NodePaths paths = new(cwd);
    private readonly Dictionary<string, AcpMcp> clients = [];
    private readonly ConcurrentDictionary<string, byte> active = new();
    private readonly SemaphoreSlim output = new(1);
    private readonly StreamWriter writer = new(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    private readonly NodeExecManager exec = new(new NodePaths(cwd), Path.Combine(temp, "processes.json"),
        (_, _, _) => Task.CompletedTask) { ExternalNamespace = true };
    private bool ready;

    internal static JsonArray Validate(JsonNode? input)
    {
        if (input is null)
            return [];
        if (input is not JsonArray servers || servers.Count > 32)
            throw new InvalidDataException();
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in servers)
        {
            if (item is not JsonObject config || config["type"] is not null && Text(config["type"]) != "stdio"
                || Required(config, "command").Contains('\0') || !names.Add(Required(config, "name"))
                || Text(config["name"]) is not { Length: <= 96 } name
                || name.Any(char.IsControl) || string.IsNullOrWhiteSpace(name)
                || config["args"] is not JsonArray args || args.Any(arg => Text(arg) is not { } text || text.Contains('\0'))
                || config["env"] is not JsonArray env)
                throw new InvalidDataException();
            var keys = new HashSet<string>(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
            foreach (var pair in env)
                if (pair is not JsonObject field || !keys.Add(Required(field, "name"))
                    || Text(field["name"])!.IndexOfAny(['=', '\0']) >= 0
                    || Text(field["value"]) is not { } value || value.Contains('\0'))
                    throw new InvalidDataException();
        }
        return servers.DeepClone().AsArray();
    }

    internal static async Task<int> RunAsync(CancellationToken token)
    {
        using var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true));
        if (await reader.ReadLineAsync(token) is not { } line)
            return 1;
        var config = JsonNode.Parse(line)!.AsObject();
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
        var temp = Directory.CreateTempSubdirectory("foxwarm-acp-");
        var project = new AcpProject(Required(config, "cwd"), Validate(config["mcpServers"]), temp.FullName, stop.Token);
        var running = new List<Task>();
        try
        {
            while (await reader.ReadLineAsync(stop.Token) is { } message)
            {
                var call = JsonNode.Parse(message)!.AsObject();
                var id = Required(call, "callId");
                running.RemoveAll(t => t.IsCompleted);
                if (running.Count >= 64 || !project.active.TryAdd(id, 0))
                    throw new InvalidDataException();
                running.Add(Task.Run(() => project.HandleAsync(call, id, stop)));
            }
        }
        finally
        {
            await stop.CancelAsync();
            // Start observes cancellation before launch. If launch won the race, it registers
            // the process before its waiter returns; shutdown then stops the exact registry.
            try { await Task.WhenAll(running).WaitAsync(TimeSpan.FromSeconds(3)); }
            catch (Exception) { }
            await Task.WhenAll(project.exec.Tracked.Select(async entry =>
            {
                try { await project.exec.StopLocally(Required(entry, "id")); }
                catch (Exception) { }
            }));
            await project.exec.DisposeAsync();
            foreach (var client in project.clients.Values)
                client.Dispose();
            try { temp.Delete(true); } catch (IOException) { }
        }
        return 0;
    }

    private async Task SendAsync(JsonObject receipt)
    {
        await output.WaitAsync(lifetime);
        try { await writer.WriteLineAsync(receipt.ToJsonText().AsMemory(), lifetime); }
        finally { output.Release(); }
    }

    private async Task HandleAsync(JsonObject call, string id, CancellationTokenSource stop)
    {
        var receipt = new JsonObject { ["kind"] = "receipt", ["callId"] = id };
        try
        {
            if (Text(call["kind"]) == "prepare" && !ready)
            {
                var tools = new JsonObject();
                var failed = new JsonArray();
                foreach (var config in servers.OfType<JsonObject>())
                {
                    lifetime.ThrowIfCancellationRequested();
                    var server = Required(config, "name");
                    AcpMcp? client = null;
                    try
                    {
                        client = new AcpMcp(config, cwd, lifetime);
                        tools[server] = await client.InitializeAsync();
                        clients.Add(server, client);
                    }
                    catch (Exception)
                    {
                        client?.Dispose();
                        failed.Add((JsonNode?)server);
                    }
                }
                ready = true;
                receipt["result"] = new JsonObject { ["tools"] = tools, ["failed"] = failed };
            }
            else if (ready && Text(call["kind"]) == "call")
            {
                var args = call["args"]!.AsObject();
                var name = Required(call, "name");
                var programmatic = call["programmatic"]?.GetValue<bool>() == true;
                lifetime.ThrowIfCancellationRequested();
                if (Text(call["server"]) is { } server)
                    receipt["result"] = await clients[server].CallAsync(name, args);
                else if (name == "exec" && !args.ContainsKey("secretEnv"))
                    receipt["result"] = await ExecuteAsync(id, Required(call, "execId"), args, programmatic);
                else if (name is "read" or "write" or "edit" or "get_default_cwd")
                    receipt["result"] = await new NodeFileTools(paths, project: true).Execute(name, args, null, cwd, programmatic);
                else
                    throw new InvalidDataException();
            }
            else
                throw new InvalidDataException();
        }
        catch (Exception error)
        {
            receipt["error"] = error is NodeFileException file ? file.Message : "Editor workspace operation failed.";
        }
        finally
        {
            active.TryRemove(id, out _);
        }
        try { await SendAsync(receipt); }
        catch (Exception) { await stop.CancelAsync(); }
    }

    private async Task<JsonObject> ExecuteAsync(string id, string execId, JsonObject args, bool programmatic)
    {
        // No server-provided launch environment, wrapper path or owner namespace.
        var request = new JsonObject
        {
            ["args"] = args.DeepClone(), ["sessionCwd"] = cwd, ["backgroundExecId"] = execId,
            ["owner"] = new JsonObject { ["kind"] = "acp" },
        };
        var entry = await exec.Start(request, null, "editor", lifetime, () => { });
        await SendAsync(new JsonObject { ["kind"] = "started", ["callId"] = id });
        while (!lifetime.IsCancellationRequested)
        {
            if (await exec.Wait(entry, 60, lifetime) is not { } status)
                continue;
            var text = await NodeExecManager.Foreground(entry, status, null);
            var result = await NodeExecManager.Result(entry, status, text, programmatic);
            await exec.Remove(entry);
            return result;
        }
        throw new OperationCanceledException();
    }
}
