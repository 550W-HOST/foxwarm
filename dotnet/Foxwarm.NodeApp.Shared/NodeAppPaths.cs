namespace Foxwarm.NodeApp;

// Where the app keeps its state, the Agents' files and its logs, and the external-owner
// working directory. FOXWARM_NODE_APP_DIR relocates all four together (state, agents, logs
// and home below it); tests and qualification use it.
internal sealed record NodeAppPaths(string State, string Agents, string Logs, string Startup)
{
    internal const string DirectoryOverride = "FOXWARM_NODE_APP_DIR";

    internal string Settings => Path.Combine(State, "settings.json");

    // A connection's state directory (credential, trigger, PTY and external-owner exec state):
    // the state directory itself for the root connection, connections/<id> below it otherwise.
    internal string ConnectionState(NodeAppConnectionSettings connection) =>
        connection.Root ? State : Path.Combine(State, "connections", connection.Id);

    // A connection's Agent folder: Agents for the root connection, <folder>/agents beside it
    // otherwise (~/Foxwarm/agents and ~/Foxwarm/<host>/agents).
    internal string ConnectionAgents(NodeAppConnectionSettings connection) =>
        connection.Folder is { } folder ? Path.Combine(Path.GetDirectoryName(Agents)!, folder, "agents") : Agents;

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
