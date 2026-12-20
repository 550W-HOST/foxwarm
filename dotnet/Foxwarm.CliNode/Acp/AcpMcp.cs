using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using static Foxwarm.AcpWire;

namespace Foxwarm.CliNode;

// A local, project-owned stdio MCP peer. Only list and call are exposed to Main.
internal sealed class AcpMcp : IDisposable
{
    private readonly Process process;
    private readonly CancellationToken lifetime;
    private readonly CancellationTokenRegistration shutdown;
    private readonly SemaphoreSlim lane = new(1);
    private readonly HashSet<string> names = new(StringComparer.Ordinal);
    private int sequence;

    internal AcpMcp(JsonObject config, string cwd, CancellationToken token)
    {
        lifetime = token;
        var info = new ProcessStartInfo(Required(config, "command"))
        {
            WorkingDirectory = cwd, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
        };
        foreach (var arg in config["args"]!.AsArray())
            info.ArgumentList.Add(Text(arg)!);
        info.Environment.Clear();
        foreach (var key in new[] { "PATH", "HOME", "USER", "LANG", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "SystemRoot", "ComSpec", "PATHEXT", "LOCALAPPDATA", "APPDATA" })
            if (Environment.GetEnvironmentVariable(key) is { } value)
                info.Environment[key] = value;
        foreach (var field in config["env"]!.AsArray().OfType<JsonObject>())
            info.Environment[Required(field, "name")] = Text(field["value"]);
        token.ThrowIfCancellationRequested();
        process = Process.Start(info) ?? throw new IOException();
        _ = process.StandardError.BaseStream.CopyToAsync(Stream.Null, token);
        shutdown = token.Register(Kill);
    }

    internal async Task<JsonArray> InitializeAsync()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        var remote = await RequestAsync("initialize", new JsonObject
        {
            ["protocolVersion"] = "2025-06-18", ["capabilities"] = new JsonObject(),
            ["clientInfo"] = new JsonObject { ["name"] = "foxwarm", ["version"] = "1" },
        }, timeout.Token);
        if (Text(remote["protocolVersion"]) is not ("2025-06-18" or "2025-03-26" or "2024-11-05")
            || remote["capabilities"]?["tools"] is not JsonObject)
            throw new InvalidDataException();
        await process.StandardInput.WriteLineAsync("{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}");
        var result = new JsonArray();
        var page = new JsonObject();
        do
        {
            var listed = await RequestAsync("tools/list", page, timeout.Token);
            foreach (var item in listed["tools"]!.AsArray())
            {
                var tool = item!.AsObject();
                var name = Required(tool, "name");
                if (name.Length > 128 || name.Contains('/') || !names.Add(name) || names.Count > 256)
                    throw new InvalidDataException();
                result.Add((JsonNode)new JsonObject
                {
                    ["name"] = name, ["description"] = Text(tool["description"]) ?? "",
                    ["inputSchema"] = tool["inputSchema"]!.AsObject().DeepClone(),
                });
            }
            page = new JsonObject { ["cursor"] = Text(listed["nextCursor"]) };
        } while (page["cursor"] is not null);
        return result;
    }

    internal async Task<JsonObject> CallAsync(string name, JsonObject args)
    {
        if (!names.Contains(name))
            throw new InvalidDataException();
        await lane.WaitAsync(lifetime);
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime);
            timeout.CancelAfter(TimeSpan.FromMinutes(5));
            var response = await RequestAsync("tools/call", new JsonObject
            {
                ["name"] = name, ["arguments"] = args.DeepClone(),
            }, timeout.Token);
            var data = new JsonObject();
            foreach (var key in new[] { "content", "structuredContent", "isError" })
                if (response[key] is { } value)
                    data[key] = value.DeepClone();
            return data;
        }
        finally { lane.Release(); }
    }

    private async Task<JsonObject> RequestAsync(string method, JsonObject args, CancellationToken token)
    {
        var id = ++sequence;
        var request = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id, ["method"] = method, ["params"] = args };
        await process.StandardInput.WriteLineAsync(request.ToJsonText().AsMemory(), token);
        while (await process.StandardOutput.ReadLineAsync(token) is { } line)
        {
            if (line.Length > Limit)
                throw new InvalidDataException();
            var response = JsonNode.Parse(line)!.AsObject();
            if (response["method"] is not null)
            {
                if (response["id"] is { } requestId)
                    await process.StandardInput.WriteLineAsync(Error(requestId, -32601, "Unsupported method.").ToJsonText().AsMemory(), token);
                continue;
            }
            if (response["id"]?.GetValue<int>() == id)
                return response["result"]!.AsObject();
        }
        throw new EndOfStreamException();
    }

    private void Kill()
    {
        try { if (!process.HasExited) process.Kill(true); }
        catch (Exception) { }
    }

    public void Dispose()
    {
        shutdown.Dispose();
        Kill();
        process.Dispose();
    }
}
