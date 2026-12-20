using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm;

// Installation-relative settings are captured at entry, never inferred by walking
// the shell's current directory or searching for another installation's state.
internal sealed record HostPaths(
    string ApplicationRoot,
    string ResourceRoot,
    string DataRoot,
    string ConfigPath,
    string AgentsRoot,
    string SkillsRoot,
    string McpConfigPath
)
{
    internal string ModelsPath => Path.Combine(DataRoot, "state", "models.yaml");

    // The installers reject this marker, a directory in a checkout or a file in a linked worktree.
    internal static bool IsSourceCheckout(string applicationRoot) =>
        Path.Exists(Path.Combine(applicationRoot, ".git"));

    internal static HostPaths Capture(
        string? applicationRoot = null,
        string? resourceRoot = null,
        Func<string, string?>? environment = null
    )
    {
        var env = environment ?? Environment.GetEnvironmentVariable;
        var resources = NormalizedRoot(resourceRoot ?? AppContext.BaseDirectory);
        var app = NormalizedRoot(applicationRoot ?? resources);
        var selected = Nonblank(env("FOXWARM_DATA_DIR"));
        var pointer = Path.Combine(app, "data_dir");
        selected ??= File.Exists(pointer) ? Nonblank(File.ReadAllText(pointer)) : null;
        var data = selected is null ? app : Resolve(selected, app, (env("HOME") ?? ""));
        return ForDataRoot(data, app, resources, env);
    }

    internal static HostPaths ForDataRoot(
        string dataRoot,
        string? applicationRoot = null,
        string? resourceRoot = null,
        Func<string, string?>? environment = null
    )
    {
        var env = environment ?? Environment.GetEnvironmentVariable;
        var resources = NormalizedRoot(resourceRoot ?? AppContext.BaseDirectory);
        var app = NormalizedRoot(applicationRoot ?? resources);
        var data = Resolve(dataRoot, app, (env("HOME") ?? ""));
        return new(
            app,
            resources,
            data,
            Path.Combine(data, "state", "config.yaml"),
            Path.Combine(data, "agents"),
            // Source edits take effect without a rebuild. Packages use the running release's copy.
            Path.Combine(IsSourceCheckout(app) ? app : resources, "skills"),
            Path.Combine(data, "state", "mcp.json")
        );
    }

    internal HostPaths WithConfiguration(JsonObject app, Func<string, string?>? environment = null)
    {
        var env = environment ?? Environment.GetEnvironmentVariable;
        string Configured(string key, string fallback) =>
            SessionWait.Text(app["paths"]?[key]) is { Length: > 0 } value
                ? Resolve(value, ApplicationRoot, (env("HOME") ?? ""))
                : fallback;
        return this with
        {
            AgentsRoot = Configured("agentsDir", AgentsRoot),
            SkillsRoot = Configured("skillsDir", SkillsRoot),
            McpConfigPath = env("MCP_CONFIG_PATH") is { Length: > 0 } mcp
                ? Resolve(mcp, ApplicationRoot, (env("HOME") ?? ""))
                : Configured("mcpConfigPath", McpConfigPath),
        };
    }

    internal static string Resolve(string value, string applicationRoot, string? home = null)
    {
        value = value.Trim();
        home ??= Environment.GetEnvironmentVariable("HOME");
        if (!string.IsNullOrEmpty(home))
        {
            if (value == "~")
                value = home;
            else if (value.StartsWith("~/", StringComparison.Ordinal))
                value = Path.Combine(home, value[2..]);
        }
        return NormalizedRoot(Path.GetFullPath(value, applicationRoot));
    }

    // Roots are compared and extended as exact paths below, so they carry no trailing separator.
    // AppContext.BaseDirectory and a saved data_dir pointer may end with one.
    private static string NormalizedRoot(string path) =>
        Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));

    private static string? Nonblank(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}
