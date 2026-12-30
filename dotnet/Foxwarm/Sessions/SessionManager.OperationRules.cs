using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// Facts operation rules read beyond the request (phase 3 of operation authorization): the
// operations of a call with their resolved Sessions, Agent ancestry, Task authority and secret
// ownership, from catalog and store lookups. Nothing here hydrates a Session or reads a
// protected file.
internal sealed partial class SessionManager
{
    internal async Task<IReadOnlyList<AuthorizationOperation>> AuthorizationOperationsAsync(
        SessionOwner owner,
        ResolvedTool resolved,
        ToolAuthorizationRequest request,
        WorkspaceTools? files = null,
        ToolAuthorizationPolicy? policy = null,
        AuthorizationPath? remoteCwd = null
    )
    {
        var operations = OperationPlan.AuthorizationOperations(
            resolved,
            request,
            OperationContext(owner, files, policy: policy, remoteCwd: remoteCwd)
        );
        // Agents this call creates: every operation on them targets a new descendant.
        var created = operations
            .Where(operation => operation.Op == "agent.create")
            .Select(operation => SessionWait.Text(operation.Resources["targetAgent"]))
            .OfType<string>()
            .ToHashSet(StringComparer.Ordinal);
        if (resolved is { Source: "builtin", Name: "create_child_session" } && resolved.Args.ContainsKey("newAgent")
            && ToolApprovalScope.Current?.CreatedChildAgent is null)
            foreach (var operation in operations)
                if (SessionWait.Text(operation.Resources["targetAgent"]) is { } childAgent)
                    created.Add(childAgent);
        var result = new List<AuthorizationOperation>(operations.Count);
        foreach (var operation in operations)
            result.Add(await WithFactsAsync(owner, operation, created));
        return result;
    }

    // The facts the plan reads beyond the request, from their owners: catalog lookups, Agent
    // defaults, the Node forest and the caller's working directory. Enforcement, explain and
    // staging use the same context.
    internal PlanContext OperationContext(
        SessionOwner owner,
        WorkspaceTools? files,
        AuthorizationAssessment? assessment = null,
        ToolAuthorizationPolicy? policy = null,
        AuthorizationPath? remoteCwd = null
    ) =>
        new(CurrentNode(owner))
        {
            // The active policy as its read is authorized: by its locator.
            PolicyPath = authorization.PolicyLocator,
            SkillGrantAgent = id =>
                GrantAgent(policy ?? assessment?.Layers.FirstOrDefault(layer => layer.Layer is null)?.Policy, id),
            Subtree = id =>
            {
                try
                {
                    return Nodes.Registry.Forest().Subtree(id);
                }
                catch (InvalidDataException)
                {
                    return null;
                }
            },
            SessionExists = id => AuthorizationTarget(id) is not null,
            SessionAgent = id => AuthorizationTarget(id)?.Agent,
            RuntimeTarget = id => AuthorizationTarget(id) is { } target && Catalog.Get(target.Id) is { } row
                ? (target, SessionCatalog.Text(row["currentNode"]) ?? "master")
                : null,
            DefaultCwdProbe = DefaultCwdProbe,
            SecretsUnknown = assessment?.SecretsUnknown == true,
            MemoryNode = agents.MemoryCopyNode,
            // Where an Agent memory copy reads or writes, also for an Agent the call creates.
            MemoryDirectory = agent =>
            {
                try
                {
                    return agents.MemoryCopyRoot(agent);
                }
                catch (Exception error) when (error is InvalidDataException or ArgumentException)
                {
                    return null;
                }
            },
            NewChildAgentName = args => ToolApprovalScope.Current?.CreatedChildAgent ?? agents.NewChildAgentName(args),
            AgentDefaultNode = agent =>
            {
                try
                {
                    AgentCatalog.ValidateName(agent);
                    return agents.Exists(agent)
                        ? SessionCreationDefaults.PlacedNode(null, agents.EffectiveDefaultNode(agent))
                        : null;
                }
                catch (Exception error) when (error is InvalidDataException or ArgumentException)
                {
                    return null;
                }
            },
            InstallDefaultNode = agents.InstallDefaultNode,
            ChannelTarget = ChannelRegistry.CanonicalTarget,
            CanonicalSession = id =>
            {
                try
                {
                    return AuthorizationTarget(id)?.Id;
                }
                catch (Exception error) when (error is InvalidDataException or InvalidOperationException)
                {
                    return null;
                }
            },
            PairingNodeId = (pendingId, nodeId) => Nodes.Registry.PreviewApprovalId(pendingId, nodeId),
            DefaultExecCwd =
                remoteCwd is not null ? () => remoteCwd
                : files is null ? null
                : () =>
                {
                    try
                    {
                        return files.AuthorizationFacts("exec", new JsonObject { ["cwd"] = files.Paths.ExecCwd(null) }).FirstOrDefault();
                    }
                    catch (Exception error) when (error is InvalidDataException or ArgumentException or IOException)
                    {
                        return null;
                    }
                },
        };

    private async Task<AuthorizationOperation> WithFactsAsync(
        SessionOwner owner,
        AuthorizationOperation operation,
        IReadOnlySet<string>? created = null
    )
    {
        if (operation.Underivable is not null)
            return operation;
        AuthorizationTarget? Resolve(string? reference)
        {
            if (string.IsNullOrWhiteSpace(reference))
                return null;
            try
            {
                return AuthorizationTarget(SessionGoal.Trim(reference));
            }
            catch (Exception error) when (error is InvalidDataException or InvalidOperationException)
            {
                return null;
            }
        }
        if (operation.Target is null && SessionWait.Text(operation.Resources["targetSession"]) is { } target)
            operation = operation with { Target = Resolve(target) };
        if (SessionWait.Text(operation.Resources["parent"]) is { } parent)
            operation = operation with { ParentTarget = Resolve(parent) };
        if (SessionWait.Text(operation.Resources["targetAgent"]) is { } agent)
            operation = operation with
            {
                AgentDescendant = created?.Contains(agent) == true ? true : Descendant(owner.Agent, agent, operation.Op),
            };
        if (SessionWait.Text(operation.Resources["task"]) is { } task && task.Length <= 128)
        {
            var id = task.Trim();
            try
            {
                var (taskOwner, creator) = await Tasks.ReferencesAsync(id);
                var exists = taskOwner is not null || creator is not null;
                operation = operation with
                {
                    TaskOwned = exists ? taskOwner == owner.Id : null,
                    TaskCreated = exists ? creator == owner.Id : null,
                };
            }
            catch (Exception error) when (error is InvalidDataException or InvalidOperationException)
            {
                // The Task facts stay unknown.
            }
        }
        if (SessionWait.Text(operation.Resources["secret"]) is { } secret)
            operation = operation with
            {
                SecretOwned = OwnedSecrets(owner.Agent, [secret]).Count > 0,
            };
        return operation;
    }

    // Whether an Agent is a strict creator descendant of the caller's Agent; a new Agent is
    // created as one. Unknown when the target's creator chain is invalid.
    private bool? Descendant(string caller, string agent, string op)
    {
        if (op == "agent.create")
            return true;
        if (agent == caller)
            return false;
        try
        {
            return agents.Exists(agent)
                && agents.CreatorChainOf(agent).Contains(caller, StringComparer.Ordinal);
        }
        catch (InvalidDataException)
        {
            return null;
        }
    }
}
