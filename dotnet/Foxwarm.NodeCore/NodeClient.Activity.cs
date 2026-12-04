using System.Collections.Concurrent;
using System.Text.Json.Nodes;

namespace Foxwarm.CliNode;

// Read-only activity for a host's status display, and the host's local Stop.
internal sealed partial class NodeClient
{
    private readonly ConcurrentDictionary<long, NodeCallActivity> calls = new();
    private long activitySequence;
    private int transferCount;

    private void ActivityChanged()
    {
        if (options.OnActivityChanged is not { } changed)
            return;
        try
        {
            changed();
        }
        catch (Exception error)
        {
            Log("activity_observer", error.GetType().Name);
        }
    }

    private NodeExecManager[] AllManagers()
    {
        var managers = execManagers.Values.ToList();
        lock (externalGate)
            managers.AddRange(externalExecRuntimes.Values.Select(runtime => runtime.Manager));
        return managers.ToArray();
    }

    // Tracked execs of Sessions and external owners, ordinary tool calls in flight, the
    // number of terminals and of file transfers in flight.
    internal NodeActivity Activity() =>
        new(
            AllManagers()
                .SelectMany(manager => manager.Tracked)
                // A command whose status file exists has finished; it stays tracked only until
                // its completion is delivered (for example after Pause), and isn't running.
                .Where(entry => !Finished(entry))
                .Select(ExecActivity)
                .OrderBy(exec => exec.StartedAt)
                .ToArray(),
            calls.Values.OrderBy(call => call.StartedAt).ToArray(),
            pty?.TerminalCount ?? 0,
            Math.Max(0, Volatile.Read(ref transferCount))
        );

    internal static bool Finished(JsonObject entry) =>
        NodeExecManager.Text(entry, "statusPath") is { Length: > 0 } status && File.Exists(status);

    internal static NodeExecActivity ExecActivity(JsonObject entry)
    {
        var command = NodeExecManager.Text(entry, "command") ?? "";
        var firstLine =
            command
                .Split('\n')
                .Select(line => line.Trim())
                .FirstOrDefault(line => line.Length > 0) ?? "";
        var started = NodeExecManager.Number(entry["startedAt"]);
        var pid = NodeExecManager.Number(entry["pid"]);
        return new NodeExecActivity(
            NodeExecManager.Text(entry, "id") ?? "",
            NodeExecManager.Text(entry, "agentName"),
            NodeExecManager.Text(entry, "sessionId"),
            entry["externalOwner"] is JsonObject owner
                ? NodeExecManager.Text(owner, "externalId")
                : null,
            firstLine,
            double.IsFinite(started)
                ? DateTimeOffset.FromUnixTimeMilliseconds((long)started)
                : DateTimeOffset.UnixEpoch,
            NodeFileTools.Flag(entry, "notifyOnCompletion"),
            double.IsFinite(pid) ? (int)pid : 0,
            entry["stopRequestedAt"] is not null
        );
    }

    // Stops a tracked command from this computer: foreground or background, Session or
    // external owner. Its result or completion says "Stopped on this computer". Outcomes are
    // those of Main's stop: stopped, killed, ended, finished, already-requested, not-found.
    internal async Task<string> StopLocally(NodeExecActivity exec)
    {
        foreach (var manager in AllManagers())
            if (
                manager.Tracked.Any(entry =>
                    NodeExecManager.Text(entry, "id") == exec.ExecId
                    && NodeExecManager.Number(entry["pid"]) == exec.Pid
                )
            )
                return await manager.StopLocally(exec.ExecId);
        return "not-found";
    }
}
