using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// One `acpRuntimes.<name>` entry. Profiles are compiled into Foxwarm; configuration only selects
// one and names the launcher. The startup configuration is a snapshot, like `claudeCode`.
internal sealed record AcpRuntimeConfiguration(
    string Name,
    AcpProfile Profile,
    string Label,
    string Executable,
    TimeSpan CredentialLifetime
)
{
    private static readonly string[] Keys =
    [
        "profile",
        "label",
        "executable",
        "credentialLifetimeSeconds",
    ];

    internal static IReadOnlyDictionary<string, AcpRuntimeConfiguration> Capture(JsonObject? app)
    {
        var raw = app?["acpRuntimes"];
        if (raw is null)
            return new Dictionary<string, AcpRuntimeConfiguration>(StringComparer.Ordinal);
        if (raw is not JsonObject entries)
            throw new InvalidDataException("acpRuntimes must be an object.");
        var result = new SortedDictionary<string, AcpRuntimeConfiguration>(StringComparer.Ordinal);
        foreach (var (name, value) in entries)
        {
            if (!ExternalRuntimeState.IsAcpName(name))
                throw new InvalidDataException(
                    "acpRuntimes names must match ^[a-z][a-z0-9-]{0,31}$ and must not be foxwarm, claude-code or acp."
                );
            if (value is not JsonObject config)
                throw new InvalidDataException("acpRuntimes." + name + " must be an object.");
            if (config.Any(p => !Keys.Contains(p.Key)))
                throw new InvalidDataException("Unsupported acpRuntimes." + name + " setting.");
            string? Text(string key)
            {
                if (!config.ContainsKey(key))
                    return null;
                return
                    SessionWait.Text(config[key]) is { Length: > 0 } text
                    && !text.Contains('\0')
                    && text.Trim() == text
                    ? text
                    : throw new InvalidDataException(
                        "Invalid acpRuntimes." + name + "." + key + "."
                    );
            }
            var profile =
                AcpProfiles.Find(Text("profile"))
                ?? throw new InvalidDataException(
                    "acpRuntimes."
                        + name
                        + ".profile must be one of: "
                        + string.Join(", ", AcpProfiles.Ids)
                        + "."
                );
            var seconds = config["credentialLifetimeSeconds"] is null
                ? 3600
                : SessionWait.Number(config["credentialLifetimeSeconds"]);
            if (
                seconds is null
                || !double.IsFinite(seconds.Value)
                || seconds < 1
                || seconds > 86400
                || seconds != Math.Truncate(seconds.Value)
            )
                throw new InvalidDataException(
                    "acpRuntimes."
                        + name
                        + ".credentialLifetimeSeconds must be an integer from 1 to 86400."
                );
            result[name] = new(
                name,
                profile,
                Text("label") ?? profile.DisplayName,
                Text("executable") ?? profile.DefaultExecutable,
                TimeSpan.FromSeconds(seconds.Value)
            );
        }
        return result;
    }

    // Margin between an expired approval and the agent's own tool-call timeout.
    private static readonly TimeSpan ApprovalMargin = TimeSpan.FromSeconds(15);

    // Longest approval wait an ACP Session's agent can sit through, or null without a limit.
    internal static long? ApprovalLimitSeconds(SessionManager manager, JsonObject envelope) =>
        ExternalRuntimeState.RuntimeName(envelope) is { } name
        && manager.AcpRuntimes.TryGetValue(name, out var runtime)
        && runtime.Profile.ToolCallTimeout is { } timeout
            ? Math.Max(
                Foxwarm.Tools.ToolAuthorizationPolicy.MinApprovalTimeoutSeconds,
                (long)(timeout - ApprovalMargin).TotalSeconds
            )
            : null;

    internal static string UnknownSelection(
        IReadOnlyDictionary<string, AcpRuntimeConfiguration> configured
    ) =>
        "runtime must be foxwarm, claude-code or a configured ACP runtime (configured: "
        + (configured.Count == 0 ? "none" : string.Join(", ", configured.Keys))
        + ").";

    // One home per configured runtime, logged in once by the operator and shared by its Sessions.
    internal static string RootDirectory(string dataRoot, string name) =>
        Path.Combine(dataRoot, "state", "acp-runtime", name);

    internal string HomeDirectory(string dataRoot) =>
        Path.Combine(RootDirectory(dataRoot, Name), "home");

    internal string ContextDirectory(string dataRoot, string contextId) =>
        Path.Combine(RootDirectory(dataRoot, Name), "sessions", contextId);

    // Check only local launch prerequisites. Never run the agent or inspect its account.
    internal string? UnavailableReason(SessionManager manager, string? cwd = null)
    {
        if (!OperatingSystem.IsLinux())
            return Label + " requires a Main server running on Linux.";
        if (manager.RuntimeMcpEndpoint is null)
            return Label + " requires the Main server's HTTP listener.";
        if (!ClaudeRuntimeConfiguration.CanExecute("setsid", Environment.CurrentDirectory))
            return "Install setsid on the Main server's PATH to use " + Label + ".";
        cwd ??= ContextDirectory(manager.DataRoot, Guid.NewGuid().ToString());
        if (!ClaudeRuntimeConfiguration.CanExecute(Executable, cwd))
            return Label
                + " launcher was not found or is not executable. Install "
                + Profile.DefaultExecutable
                + " on the Main server's PATH or configure acpRuntimes."
                + Name
                + ".executable.";
        return null;
    }
}
