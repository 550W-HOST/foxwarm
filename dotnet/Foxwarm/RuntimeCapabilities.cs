namespace Foxwarm;

/// <summary>
/// The features a runtime has, fixed when it is built. File mode has all of them. A hosted
/// replica runs in a container with no local execution environment for Agents, so it has no
/// <c>master</c> Node, no Main-local terminals or Code, no stdio MCP servers and no Claude
/// runtime; its executable Providers are the deployment configuration's <c>nodeProviders</c>.
/// It keeps the Code workbench and terminals for its Nodes.
/// A hosted runtime's set comes from its tenant's stored profile (<see cref="For"/>).
/// Model-facing tool declarations never depend on this profile (request-prefix stability).
/// </summary>
/// <param name="MasterNode">
/// The Main server is a Node: <c>master</c> is listed, selectable and the target of Main-local
/// file, exec and browser tools.
/// </param>
/// <param name="CodeWorkbench">
/// The Code workbench routes and Node terminals (<see cref="Terminal.TerminalRouter"/>).
/// </param>
/// <param name="MainTerminals">
/// Main-local terminals: a <see cref="Terminal.TerminalRegistry"/> of master PTYs.
/// </param>
/// <param name="StdioMcp">Outbound MCP servers launched as local commands.</param>
/// <param name="ClaudeRuntime">The external Claude Code runtime for Sessions.</param>
/// <param name="ExecutableProviders">Executable Node Providers from configuration.</param>
/// <param name="LogsView">
/// The WebUI Logs view (its history route and realtime topic) over this runtime's own history.
/// </param>
internal sealed record RuntimeCapabilities(
    bool MasterNode,
    bool CodeWorkbench,
    bool MainTerminals,
    bool StdioMcp,
    bool ClaudeRuntime,
    bool ExecutableProviders,
    bool LogsView
)
{
    /// <summary>The tenant profile from the grant; null for a standalone installation.</summary>
    internal TenantProfile? Profile { get; private init; }
    internal TimeZoneInfo InitialTimeZone { get; init; } = TimeZoneInfo.Utc;

    // A master Node on an operator's replica does not make that tenant a file installation.
    internal bool FileAgentTools => Profile is null;
    internal bool FailFastOnDrainTimeout => Profile is null;
    internal bool PublicOriginOnly => Profile is not null;

    /// <summary>
    /// Outbound connections of the runtime (<see cref="Net.EgressHttp"/>): unguarded in file mode,
    /// internal destinations denied for hosted tenants. The hosted entry adds the deployment's
    /// <c>egress</c> rules.
    /// </summary>
    internal Net.EgressPolicy Egress { get; init; } = Net.EgressPolicy.Unguarded;

    /// <summary>
    /// The tenant's limits (<see cref="Foxwarm.Limits.TenantLimits"/>), enforced at the runtime's
    /// admission points; none in file mode. The hosted entry reads the tenant's own.
    /// </summary>
    internal Foxwarm.Limits.TenantLimits? Limits { get; init; }

    /// <summary>Hosted deployments can pause new Agent transfers and retries.</summary>
    internal bool AgentTransferAdmissions { get; init; } = true;

    /// <summary>Deployment-wide framework addition for both hosted profiles.</summary>
    internal string? OperatorPrompt { get; init; }

    internal Nodes.TenantProviders? Providers { get; init; }
    internal Tools.ICommandConnections? Connections { get; init; }

    internal static RuntimeCapabilities File { get; } =
        new(true, true, true, true, true, true, true);

    /// <summary>
    /// Hosted: deployment Providers, the Code workbench and terminals of the tenant's Nodes, and
    /// the tenant's own Logs view.
    /// </summary>
    internal static RuntimeCapabilities Hosted { get; } =
        new(false, true, false, false, false, true, true)
        {
            Profile = TenantProfile.Hosted,
            Egress = Net.EgressPolicy.Hosted(),
            Limits = Foxwarm.Limits.TenantLimits.Defaults,
        };

    /// <summary>
    /// The operator's own tenant: file mode's full set over hosted stores, on a master-host
    /// replica (master, terminals and Code, stdio MCP, the Claude runtime, every deployment
    /// Provider and the Logs view of its own runtime). Its limits are a hosted tenant's (plan P2
    /// §7.2), from its tenant row.
    /// </summary>
    internal static RuntimeCapabilities Operator { get; } =
        new(true, true, true, true, true, true, true)
        {
            Profile = TenantProfile.Operator,
            Egress = Net.EgressPolicy.Operator(),
            Limits = Foxwarm.Limits.TenantLimits.Defaults,
        };

    /// <summary>
    /// The capabilities of a hosted tenant's stored profile, with the deployment's
    /// <c>egress</c> rules in the profile's egress policy.
    /// </summary>
    internal static RuntimeCapabilities For(TenantProfile profile, Net.EgressRules? egress = null) =>
        profile switch
        {
            TenantProfile.Hosted => Hosted with { Egress = Net.EgressPolicy.Hosted(egress) },
            TenantProfile.Operator => Operator with { Egress = Net.EgressPolicy.Operator(egress) },
            _ => throw new ArgumentOutOfRangeException(nameof(profile)),
        };

    /// <summary>
    /// The error a call targeting the absent <c>master</c> Node fails with. A tool call whose Node
    /// argument is <c>master</c> also learns the name of its Agent's folder.
    /// </summary>
    internal static InvalidDataException MasterUnavailable(bool agentFolder = false) =>
        new("Node is not available: master" + (agentFolder ? ". This Agent's folder is `@agent`." : ""));

    /// <summary>
    /// The same error for a command that would write a new Node's token to a file on the server.
    /// </summary>
    internal static InvalidDataException NodeTokenFileUnavailable() =>
        new(
            "Node is not available: master. To add a Node, write its token to a connected Node with `ctl node token <new-node-id> --destination-node <node-id> --file-path <absolute-path>`, or ask the user to add it in the WebUI under System > Nodes > New nodes."
        );

    /// <summary>
    /// Added to a missing-file error of a <c>read</c> of <c>$fw_agentdir/...</c> on a Node, where
    /// the variable names that Node's own directory.
    /// </summary>
    internal static string AgentFolderReadHint(string node) =>
        $"This looked on Node {node}. For this Agent's folder on the server, use call_tool(\"node:@agent/read\", ...) in run_script.";

    /// <summary>
    /// The error a call fails with when it would run on the current Node of a Session that has
    /// none. Without a master Node, an unset current Node still reads as <c>master</c>.
    /// </summary>
    internal static InvalidDataException NoCurrentNode() =>
        new(
            "This Session has no Node. Select one with `ctl node select <node-id>`; `ctl node list` shows the available Nodes."
        );
}
