using System.Runtime.InteropServices;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// One ACP runtime: an `acpRuntimes.<name>` entry, or the built-in `claude-code` runtime that the
// `claudeCode` block configures. Profiles are compiled into Foxwarm; configuration only selects
// one and names the launcher. The startup configuration is a snapshot.
internal sealed record AcpRuntimeConfiguration(
    string Name,
    AcpProfile Profile,
    string Label,
    string Executable,
    TimeSpan CredentialLifetime,
    // A configuration problem that keeps this runtime unavailable without failing startup.
    string? ConfigurationProblem = null,
    // False only for the built-in Claude Code runtime without a `claudeCode` block.
    bool Configured = true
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
        var result = new SortedDictionary<string, AcpRuntimeConfiguration>(StringComparer.Ordinal)
        {
            [ExternalRuntimeState.ClaudeCode] = CaptureClaudeCode(app?["claudeCode"]),
        };
        var raw = app?["acpRuntimes"];
        if (raw is null)
            return result;
        if (raw is not JsonObject entries)
            throw new InvalidDataException("acpRuntimes must be an object.");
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
            var profile =
                AcpProfiles.Find(Text(config, "profile", "acpRuntimes." + name))
                ?? throw new InvalidDataException(
                    "acpRuntimes."
                        + name
                        + ".profile must be one of: "
                        + string.Join(", ", AcpProfiles.Ids)
                        + "."
                );
            result[name] = new(
                name,
                profile,
                Text(config, "label", "acpRuntimes." + name) ?? profile.DisplayName,
                Text(config, "executable", "acpRuntimes." + name) ?? profile.DefaultExecutable,
                Lifetime(config, "acpRuntimes." + name)
            );
        }
        return result;
    }

    // `claudeCode: {adapter, credentialLifetimeSeconds}`. An omitted block uses the adapter on
    // PATH. `executable` named a Claude Code CLI or a wrapper of it for the runtime this one
    // replaced. It is read so startup keeps working; `claude` meant the default and is ignored,
    // any other value keeps the runtime unavailable until the wrapper is moved to `adapter`.
    private static AcpRuntimeConfiguration CaptureClaudeCode(JsonNode? raw)
    {
        if (raw is not null && raw is not JsonObject)
            throw new InvalidDataException("claudeCode must be an object.");
        var config = raw as JsonObject;
        if (
            config?.Any(p =>
                p.Key is not ("adapter" or "executable" or "credentialLifetimeSeconds")
            ) == true
        )
            throw new InvalidDataException("Unsupported claudeCode setting.");
        var profile = AcpProfiles.Claude;
        var legacy = config is null ? null : Text(config, "executable", "claudeCode");
        return new(
            ExternalRuntimeState.ClaudeCode,
            profile,
            profile.DisplayName,
            (config is null ? null : Text(config, "adapter", "claudeCode"))
                ?? profile.DefaultExecutable,
            config is null ? TimeSpan.FromHours(1) : Lifetime(config, "claudeCode"),
            legacy is null or "claude"
                ? null
                : "Claude Code now runs through the claude-agent-acp adapter, and claudeCode.executable is no longer used. Make the wrapper start the adapter instead of the Claude Code CLI, set claudeCode.adapter to it, remove claudeCode.executable and restart.",
            config is not null
        );
    }

    private static string? Text(JsonObject config, string key, string prefix)
    {
        if (!config.ContainsKey(key))
            return null;
        return
            SessionWait.Text(config[key]) is { Length: > 0 } text
            && !text.Contains('\0')
            && text.Trim() == text
            ? text
            : throw new InvalidDataException("Invalid " + prefix + "." + key + ".");
    }

    private static TimeSpan Lifetime(JsonObject config, string prefix)
    {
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
                prefix + ".credentialLifetimeSeconds must be an integer from 1 to 86400."
            );
        return TimeSpan.FromSeconds(seconds.Value);
    }

    internal static string UnknownSelection(
        IReadOnlyDictionary<string, AcpRuntimeConfiguration> configured
    ) =>
        "runtime must be foxwarm, claude-code or a configured ACP runtime (configured: "
        + (
            configured.Keys.Where(name => name != ExternalRuntimeState.ClaudeCode).ToArray()
                is { Length: > 0 } names
                ? string.Join(", ", names)
                : "none"
        )
        + ").";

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

    // One home per configured runtime, logged in once by the operator and shared by its Sessions.
    internal static string RootDirectory(string dataRoot, string name) =>
        Path.Combine(dataRoot, "state", "acp-runtime", name);

    // The runtime's private agent home, or null when the profile uses the account's own.
    internal string? HomeDirectory(string dataRoot) =>
        Profile.OwnsHome ? Path.Combine(RootDirectory(dataRoot, Name), "home") : null;

    internal string ContextDirectory(string dataRoot, string contextId) =>
        Profile.ContextDirectory(dataRoot, Name, contextId);

    // Whether to list this runtime as a choice, even an unavailable one. Without configuration,
    // Claude Code is listed only once its adapter is installed; it never runs outside Linux.
    internal bool Listed(SessionManager manager) =>
        Configured
        || OperatingSystem.IsLinux()
            && CanExecute(
                Executable,
                ContextDirectory(manager.DataRoot, Guid.NewGuid().ToString())
            );

    // Check only local launch prerequisites. Never run the agent or inspect its account.
    internal string? UnavailableReason(SessionManager manager, string? cwd = null)
    {
        if (ConfigurationProblem is not null)
            return ConfigurationProblem;
        if (!OperatingSystem.IsLinux())
            return Label + " requires a Main server running on Linux.";
        if (manager.RuntimeMcpEndpoint is null)
            return Label + " requires the Main server's HTTP listener.";
        if (!CanExecute("setsid", Environment.CurrentDirectory))
            return "Install setsid on the Main server's PATH to use " + Label + ".";
        cwd ??= ContextDirectory(manager.DataRoot, Guid.NewGuid().ToString());
        if (!CanExecute(Executable, cwd))
            return Label
                + " launcher was not found or is not executable. "
                + (
                    Profile.InstallCommand is { } install
                        ? "Install it on the Main server's PATH with `" + install + "`"
                        : "Install " + Profile.DefaultExecutable + " on the Main server's PATH"
                )
                + " or configure "
                + ExecutableSetting
                + ".";
        return null;
    }

    // The configuration key that names this runtime's launcher.
    internal string ExecutableSetting =>
        Name == ExternalRuntimeState.ClaudeCode
            ? "claudeCode.adapter"
            : "acpRuntimes." + Name + ".executable";

    // Whether the launcher resolves to a file the effective user may execute. Relative launchers
    // and PATH entries are evaluated against the private context directory the agent starts in.
    internal static bool CanExecute(string executable, string cwd)
    {
        bool Candidate(string path)
        {
            var fullPath = Path.GetFullPath(path, cwd);
            // File.Exists excludes directories and follows symlinks. Check effective-user execute
            // access (including parent directories/ACLs), rather than any single Unix mode bit.
            return File.Exists(fullPath) && faccessat(-100, fullPath, 1, 0x200) == 0;
        }
        if (executable.Contains('/'))
            return Candidate(executable);
        return (Environment.GetEnvironmentVariable("PATH") ?? "")
            .Split(Path.PathSeparator)
            .Any(directory => Candidate(Path.Combine(directory, executable)));
    }

    [DllImport("libc", SetLastError = true)]
    private static extern int faccessat(int dirfd, string pathname, int mode, int flags);
}
