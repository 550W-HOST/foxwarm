namespace Foxwarm.NodeApp;

// Where the app keeps its state, the Agents' files and its logs, and the external-owner
// working directory. FOXWARM_NODE_APP_DIR relocates all four together (state, agents, logs
// and home below it); tests and qualification use it.
internal sealed record NodeAppPaths(string State, string Agents, string Logs, string Startup)
{
    internal const string DirectoryOverride = "FOXWARM_NODE_APP_DIR";

    internal string Settings => Path.Combine(State, "settings.json");

    internal static NodeAppPaths ForCurrentUser()
    {
        var root = Environment.GetEnvironmentVariable(DirectoryOverride);
        if (!string.IsNullOrWhiteSpace(root))
            return Under(Path.GetFullPath(root));
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var agents = Path.Combine(home, "Foxwarm", "agents");
        if (OperatingSystem.IsWindows())
        {
            var state = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Foxwarm",
                "Node"
            );
            return new(state, agents, Path.Combine(state, "logs"), home);
        }
        if (OperatingSystem.IsMacOS())
            return new(
                Path.Combine(home, "Library", "Application Support", "Foxwarm", "Node"),
                agents,
                Path.Combine(home, "Library", "Logs", "Foxwarm Node"),
                home
            );
        var stateHome = Environment.GetEnvironmentVariable("XDG_STATE_HOME");
        var linuxState = Path.Combine(
            string.IsNullOrEmpty(stateHome) ? Path.Combine(home, ".local", "state") : stateHome,
            "foxwarm-node"
        );
        return new(linuxState, agents, Path.Combine(linuxState, "logs"), home);
    }

    internal static NodeAppPaths Under(string root) =>
        new(
            Path.Combine(root, "state"),
            Path.Combine(root, "agents"),
            Path.Combine(root, "logs"),
            Path.Combine(root, "home")
        );

    internal void Create()
    {
        Directory.CreateDirectory(State);
        Directory.CreateDirectory(Logs);
        Directory.CreateDirectory(Startup);
    }
}
