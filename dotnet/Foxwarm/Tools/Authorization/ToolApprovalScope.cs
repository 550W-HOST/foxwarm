using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

// An approver's decision for one approval request. Fingerprints are the exact requests it
// covers: the call and every other check of the call that asked when it was requested.
internal sealed record ToolApprovalGrant(
    string ApprovalId,
    IReadOnlySet<string> Fingerprints,
    string? Note,
    ToolApprovalStage Stage = ToolApprovalStage.Call
);

// Stage A approves reading inputs whose content decides the facts of the call; stage B
// approves the call's complete plan.
internal enum ToolApprovalStage
{
    Input,
    Call,
}

// One scope per tool invocation. The approval gate records its grants here before dispatch. A
// check inside the invocation passes an ask outcome only when a grant covers that exact request
// (identity, raw arguments and facts); every check still evaluates the current policy first.
// Every nested invocation (ToolScript calls, later turns) installs its own scope without a grant.
internal sealed class ToolApprovalScope(SessionOwner owner)
{
    private static readonly AsyncLocal<ToolApprovalScope?> current = new();
    private readonly List<ToolApprovalGrant> grants = [];

    internal static ToolApprovalScope? Current => current.Value;

    internal SessionOwner Owner => owner;
    internal ParallelScriptPlacement? ScriptPlacement { get; init; }

    // The grants of this invocation, in the order they were given.
    internal IReadOnlyList<ToolApprovalGrant> Grants
    {
        get
        {
            lock (grants)
                return grants.ToArray();
        }
    }

    // The latest grant: the call approval when there is one.
    internal ToolApprovalGrant? Grant => Grants.LastOrDefault();

    internal void Add(ToolApprovalGrant grant)
    {
        lock (grants)
            grants.Add(grant);
    }

    // Set when the invocation dispatches its call. An approved call that never dispatched is
    // recorded as not started.
    internal bool Dispatched { get; set; }

    // The call the gate authorizes, for attribution of the checks made on its behalf.
    internal ResolvedTool? Primary { get; set; }
    // Bound only after the nested create_agent succeeds. Keep the caller's actual arguments
    // on every child check, including the check immediately before the effect.
    internal string? CreatedChildAgent { get; set; }
    internal JsonObject? Connection { get; set; }

    // Input bytes admitted before the plan was derived, which the effect consumes instead of
    // reading again. Keyed by input kind and path.
    internal Dictionary<string, byte[]> Inputs { get; } = new(StringComparer.Ordinal);

    // The Node and working directory the invocation captured, which its relative remote paths use.
    internal (string Node, string? Cwd)? Placement { get; init; }

    // Remote paths a check of this invocation resolved on their Node, by Node, effect and path
    // text. The effect sends the location along, so the Node refuses if it has changed.
    private readonly Dictionary<(string Node, string Effect, string Raw), string?> admitted = [];

    internal void Admit(ToolAuthorizationRequest request, AuthorizationPath? defaultCwd)
    {
        if (request.NodePaths is null)
            return;
        lock (grants)
            foreach (var path in request.Paths.Concat(defaultCwd is null ? [] : [defaultCwd]))
                if (RemotePaths.IsRemote(path.Node))
                    admitted[(path.Node, Effect(request.Name, path.Arg), path.Raw)] = path.Resolved;
    }

    // The same file under the name its Node gave it.
    internal void AdmitAlias(string node, string effect, string raw, string alias)
    {
        lock (grants)
            if (admitted.TryGetValue((node, effect, raw), out var resolved))
                admitted[(node, effect, alias)] = resolved;
    }

    // Null when no directory rule needed the path. An effect of a kind this invocation resolved
    // paths for must name one of them.
    internal string? AdmittedPath(string node, string effect, string raw)
    {
        lock (grants)
            return admitted.TryGetValue((node, effect, raw), out var resolved) ? resolved
                : admitted.Keys.Any(key => key.Node == node && key.Effect == effect)
                    ? throw new InvalidOperationException("The path of this Node effect was not the one authorized: " + raw)
                : null;
    }

    private static string Effect(string name, string arg) =>
        name switch
        {
            "copy_between_nodes" => arg == "sourcePath" ? "read" : "write",
            "write" or "image_write_to_file" => "write",
            "edit" => "edit",
            "exec" => "exec",
            _ => "read",
        };

    // For Main work outside a tool call, or with another working directory than the call's: its
    // checks and effects share one scope. Grants of the current invocation still apply.
    internal static IDisposable EnterFiles(SessionOwner owner, string node, string? cwd)
    {
        var outer = current.Value is { } scope && ReferenceEquals(scope.Owner, owner) ? scope : null;
        var files = new ToolApprovalScope(owner) { Primary = outer?.Primary, Placement = (node, cwd) };
        foreach (var grant in outer?.Grants ?? [])
            files.Add(grant);
        return Enter(files);
    }

    internal bool Covers(SessionOwner caller, string fingerprint) =>
        ReferenceEquals(owner, caller)
        && Grants.Any(grant => grant.Fingerprints.Contains(fingerprint));

    // The admitted plan of the current invocation for effect work that continues outside its
    // flow, such as a detached transfer task or a later reception callback: its grants and the
    // call they belong to. That work must enter the returned scope explicitly: the ambient value
    // does not reach it. A check inside it passes an ask only for a request the grants cover.
    internal static ToolApprovalScope? Detach(SessionOwner owner)
    {
        if (current.Value is not { } scope || !ReferenceEquals(scope.Owner, owner))
            return null;
        var detached = new ToolApprovalScope(owner) { Primary = scope.Primary, Placement = scope.Placement };
        foreach (var grant in scope.Grants)
            detached.Add(grant);
        return detached;
    }

    // Synchronous so the value stays visible to the calling async method and its callees.
    internal static IDisposable Enter(ToolApprovalScope? scope)
    {
        var previous = current.Value;
        current.Value = scope;
        return new Restore(() => current.Value = previous);
    }

    // The approved identity of a call: what it is, where it runs, and every fact of the request
    // the evaluator receives. The projection names each fact explicitly (it must hold in a
    // trimmed native build, where reflection could lose members);
    // Approval_fingerprint_binds_every_fact_of_the_request enumerates the request and its nested
    // fact types and fails when a property is not bound here.
    internal static string Fingerprint(ResolvedTool resolved, ToolAuthorizationRequest request)
    {
        var value = new JsonObject
        {
            ["call"] = new JsonObject
            {
                ["source"] = resolved.Source,
                ["name"] = resolved.Name,
                ["server"] = resolved.Server,
                ["executionNode"] = resolved.ExecutionNode,
                ["args"] = resolved.Args.DeepClone(),
            },
            ["request"] = FingerprintFacts(request),
        };
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value.ToJsonText())));
    }

    // Every property of the request; an empty collection is an absent fact to the evaluator.
    internal static JsonObject FingerprintFacts(ToolAuthorizationRequest request) =>
        new()
        {
            ["source"] = request.Source,
            ["name"] = request.Name,
            ["server"] = request.Server,
            ["args"] = request.Args.DeepClone(),
            ["paths"] = Facts(request.Paths, PathFact),
            ["agent"] = request.Agent,
            ["session"] = request.Session,
            ["targetNode"] = request.TargetNode,
            ["workspace"] = request.Workspace,
            ["agentDirectory"] = request.AgentDirectory,
            ["memoryDirectory"] = request.MemoryDirectory,
            ["stateDirectory"] = request.StateDirectory,
            ["sourceParent"] = request.SourceParent,
            ["sessionTarget"] = request.SessionTarget is { } target ? TargetFact(target) : null,
            ["principal"] = request.Principal,
            ["externalId"] = request.ExternalId,
            ["taskOwnerSession"] = request.TaskOwnerSession,
            ["nodeTargets"] = Facts(request.NodeTargets, node => JsonValue.Create(node)),
            ["currentNode"] = request.CurrentNode,
            ["nodeForest"] = request.NodeForest is { } forest ? NodeAncestry(forest, request) : null,
            ["secrets"] = Facts(request.Secrets, name => JsonValue.Create(name)),
            ["ownedSecrets"] = Facts(request.OwnedSecrets, name => JsonValue.Create(name)),
            ["operations"] = Facts(request.Operations, OperationFact),
            ["connection"] = request.Connection?.DeepClone(),
            ["replacedRules"] = request.ReplacedRules?.DeepClone(),
            ["copiedRules"] = request.CopiedRules?.DeepClone(),
        };

    // An operation with every fact operation rules read: its resources and attributes (the
    // normalized arguments they come from), path, resolved Sessions, Agent ancestry, Task
    // authority, secret ownership and the model's aliases.
    private static JsonObject OperationFact(AuthorizationOperation operation)
    {
        var result = operation.ToJson();
        result["path"] = operation.Path is { } path ? PathFact(path) : null;
        result["target"] = operation.Target is { } target ? TargetFact(target) : null;
        result["parentTarget"] = operation.ParentTarget is { } parent ? TargetFact(parent) : null;
        result["agentDescendant"] = operation.AgentDescendant;
        result["taskOwned"] = operation.TaskOwned;
        result["taskCreated"] = operation.TaskCreated;
        result["secretOwned"] = operation.SecretOwned;
        result["modelAliases"] = Facts(operation.ModelAliases, name => JsonValue.Create(name));
        return result;
    }

    private static JsonArray? Facts<T>(IEnumerable<T>? items, Func<T, JsonNode?> project) =>
        items?.ToArray() is { Length: > 0 } list ? new(list.Select(project).ToArray()) : null;

    private static JsonObject PathFact(AuthorizationPath path)
    {
        var fact = new JsonObject
        {
            ["arg"] = path.Arg,
            ["raw"] = path.Raw,
            ["resolved"] = path.Resolved,
            ["node"] = path.Node,
        };
        // Only copy legs carry it, so other fingerprints are unchanged.
        if (path.Tree)
            fact["tree"] = true;
        return fact;
    }

    private static JsonObject TargetFact(AuthorizationTarget target) =>
        new()
        {
            ["id"] = target.Id,
            ["agent"] = target.Agent,
            ["parent"] = target.Parent,
        };

    // The ancestry chain of each Node target, as the evaluator matches it. An ancestry the
    // evaluator rejects (a cycle or a missing ancestor) is bound as invalid.
    private static JsonObject NodeAncestry(
        Foxwarm.Nodes.NodeAuthorizationForest forest,
        ToolAuthorizationRequest request
    )
    {
        var chains = new JsonObject();
        var targets = (request.NodeTargets ?? []).Distinct(StringComparer.Ordinal);
        foreach (var node in targets.Order(StringComparer.Ordinal))
        {
            if (!forest.Contains(node))
            {
                chains[node] = null;
                continue;
            }
            try
            {
                chains[node] = new JsonArray(
                    forest.Chain(node).Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                );
            }
            catch (InvalidDataException)
            {
                chains[node] = "invalid";
            }
        }
        return chains;
    }

    private sealed class Restore(Action restore) : IDisposable
    {
        public void Dispose() => restore();
    }
}

// Time spent waiting for approval decisions. It does not count toward a ToolScript slice's
// wall-clock limit or a tool call's recorded duration. Meters nest: a wait counts for every
// meter entered around it (a nested call, its host call, its run, the enclosing call).
internal sealed class ToolApprovalWaitMeter
{
    private sealed record Frame(ToolApprovalWaitMeter Meter, Frame? Outer);

    private static readonly AsyncLocal<Frame?> current = new();
    private long ticks;

    internal TimeSpan Total => TimeSpan.FromTicks(Interlocked.Read(ref ticks));

    internal void Add(TimeSpan elapsed) => Interlocked.Add(ref ticks, elapsed.Ticks);

    internal static IDisposable Enter(ToolApprovalWaitMeter meter)
    {
        var previous = current.Value;
        current.Value = new Frame(meter, previous);
        return new Restore(() => current.Value = previous);
    }

    internal static long Start() => Stopwatch.GetTimestamp();

    internal static void Stop(long started)
    {
        var elapsed = Stopwatch.GetElapsedTime(started);
        for (var frame = current.Value; frame is not null; frame = frame.Outer)
            frame.Meter.Add(elapsed);
    }

    private sealed class Restore(Action restore) : IDisposable
    {
        public void Dispose() => restore();
    }
}

// Live waiters of pending approval records, owned by the Session owner in this process.
internal sealed class ToolApprovalWaiters
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, Waiter> waiters =
        new(StringComparer.Ordinal);

    // Approvers: the identities the current policy admits to decide this approval, evaluated
    // when a decision arrives rather than when the question was asked.
    internal sealed record Waiter(
        TaskCompletionSource<JsonObject> Decision,
        JsonObject Args,
        Func<CancellationToken, Task<IReadOnlyList<string>>>? Approvers = null,
        ApprovalRuleOffer? Offer = null
    );

    internal Waiter Register(
        string id,
        JsonObject args,
        Func<CancellationToken, Task<IReadOnlyList<string>>>? approvers = null,
        ApprovalRuleOffer? offer = null
    )
    {
        var waiter = new Waiter(
            new TaskCompletionSource<JsonObject>(
                TaskCreationOptions.RunContinuationsAsynchronously
            ),
            args,
            approvers,
            offer
        );
        if (!waiters.TryAdd(id, waiter))
            throw new InvalidOperationException("Duplicate approval waiter.");
        return waiter;
    }

    internal ApprovalRuleOffer? Offer(string id) =>
        waiters.TryGetValue(id, out var waiter) ? waiter.Offer : null;

    internal JsonObject? Args(string id) =>
        waiters.TryGetValue(id, out var waiter) ? waiter.Args : null;

    internal Func<CancellationToken, Task<IReadOnlyList<string>>>? Approvers(string id) =>
        waiters.TryGetValue(id, out var waiter) ? waiter.Approvers : null;

    internal void Complete(string id, JsonObject record)
    {
        if (waiters.TryGetValue(id, out var waiter))
            waiter.Decision.TrySetResult(record);
    }

    internal void Remove(string id) => waiters.TryRemove(id, out _);

    internal bool IsEmpty => waiters.IsEmpty;
}
