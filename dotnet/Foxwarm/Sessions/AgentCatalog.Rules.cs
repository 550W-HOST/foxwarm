using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

/// <summary>The stored rules are no longer the ones a replacement was based on.</summary>
internal sealed class AgentRulesChangedException(string name)
    : InvalidOperationException($"The rules of Agent \"{name}\" have changed.");

internal sealed partial class AgentCatalog
{
    private const string IdTakenKey = "Foxwarm.AgentIdTaken";

    /// <summary>A new Agent can't have this ID: an Agent, or what a deleted one left behind, still does.</summary>
    internal static InvalidDataException IdTaken(string message) => new(message) { Data = { [IdTakenKey] = true } };

    internal static bool IsIdTaken(Exception error) => error.Data.Contains(IdTakenKey);

    internal string? CreatedBy(string name) => Creator(MetadataSnapshot(), name);

    internal string? DefaultNode(string name)
    {
        var value = MetadataSnapshot()[name]?["defaultNode"];
        if (value is null)
            return null;
        var node =
            SessionWait.Text(value)
            ?? throw new InvalidDataException("Agent default Node must be a string.");
        ValidateDefaultNode(node);
        return node;
    }

    /// <summary>Installation `agentDefaultNode`, already validated by app configuration.</summary>
    internal string? InstallDefaultNode => installDefaultNode();

    /// <summary>
    /// Placement default for new Sessions: the Agent's own `defaultNode`, else the installation
    /// default. Stored metadata and API views keep only the Agent's own value.
    /// </summary>
    internal string? EffectiveDefaultNode(string name) =>
        SessionCreationDefaults.EffectiveDefaultNode(DefaultNode(name), InstallDefaultNode);

    internal string? DefaultCwd(string name)
    {
        var value = MetadataSnapshot()[name]?["defaultCwd"];
        if (value is null)
            return null;
        var cwd =
            SessionWait.Text(value)
            ?? throw new InvalidDataException("Agent default working directory must be a string.");
        ValidateDefaultCwd(cwd);
        return cwd;
    }

    /// <summary>
    /// Working directory for a new Session of this Agent, applied only when the Session
    /// starts on the Node the directory belongs to: the effective default Node, or master when unset.
    /// </summary>
    internal string? DefaultCwdFor(string name, string? node) =>
        DefaultCwd(name) is { } cwd
        && (node ?? "master") == (EffectiveDefaultNode(name) ?? "master")
            ? cwd
            : null;

    private static string? Creator(JsonObject snapshot, string name)
    {
        var row = snapshot[name];
        if (row is null)
            return null;
        if (row is not JsonObject metadata)
            throw new InvalidDataException($"Agent '{name}' metadata must be an object.");
        if (metadata["createdBy"] is null)
            return null;
        var parent =
            SessionWait.Text(metadata["createdBy"])
            ?? throw new InvalidDataException("Agent creator must be a name or null.");
        ValidateName(parent);
        return parent;
    }

    /// <summary>The Agent's creator ancestors, root first, ending with the Agent itself.</summary>
    internal string[] CreatorChainOf(string name) => CreatorChain(name, MetadataSnapshot());

    internal string[] CreatorChainIn(string name, JsonObject snapshot) =>
        CreatorChain(name, snapshot);

    private string[] CreatorChain(string name, JsonObject snapshot)
    {
        var chain = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        string? current = name;
        while (current is not null)
        {
            if (!seen.Add(current))
                throw new InvalidDataException("Agent creator ancestry contains a cycle.");
            if (!Exists(current))
                throw new InvalidDataException($"Agent creator '{current}' does not exist.");
            chain.Insert(0, current);
            current = Creator(snapshot, current);
        }
        return chain.ToArray();
    }

    private readonly PolicyLoadWarnings loadWarnings = new();
    /// <summary>Agents whose own rule layer is not empty.</summary>
    internal int RuleAgentCount()
    {
        lock (stateGate)
            return metadata.Count(pair =>
                pair.Value is JsonObject row && AgentRulePolicy.HasLocalLayer(row["rules"])
            );
    }

    internal ToolAuthorizationPolicy[] RuleLayers(string name) =>
        NamedRuleLayers(name).Select(layer => layer.Policy).ToArray();

    private static string RuleLayerDigest(JsonNode? raw)
    {
        if (raw is null || raw is JsonArray { Count: 0 })
            return "empty";
        var json = raw.ToJsonString();
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(json)));
    }

    internal (string Agent, ToolAuthorizationPolicy Policy)[] NamedRuleLayers(string name)
    {
        (string Agent, JsonNode? RawRules)[] chain;
        lock (stateGate)
        {
            var snapshot = MetadataSnapshot();
            chain = CreatorChain(name, snapshot)
                .Select(agent =>
                    (
                        agent,
                        snapshot[agent] is JsonObject row && row.ContainsKey("rules")
                            ? row["rules"]?.DeepClone()
                            : null
                    )
                )
                .ToArray();
        }
        return chain
            .Select(entry => (entry.Agent, ResolveCachedRuleLayer(entry.Agent, entry.RawRules)))
            .ToArray();
    }

    internal ToolAuthorizationPolicy ResolveCachedRuleLayer(string agent, JsonNode? rawRules)
    {
        var digest = RuleLayerDigest(rawRules);
        if (ruleLayerCache.TryGetValue(agent, out var cached) && cached.Digest == digest)
            return cached.Policy;
        if (ruleLayerErrorCache.TryGetValue(agent, out var failed) && failed.Digest == digest)
            throw new InvalidDataException(failed.Error);
        try
        {
            var policy = AgentRulePolicy.Parse(rawRules ?? new JsonArray());
            loadWarnings.Report("rules of Agent " + agent, policy);
            ruleLayerCache[agent] = (digest, policy);
            ruleLayerErrorCache.TryRemove(agent, out _);
            return policy;
        }
        catch (InvalidDataException error) when (!PolicyScriptRunner.IsTransient(error))
        {
            ruleLayerErrorCache[agent] = (digest, error.Message);
            throw;
        }
    }

    internal JsonObject ReplacementFacts(string agent)
    {
        JsonNode? raw;
        lock (stateGate)
            raw = metadata[agent]?["rules"]?.DeepClone();
        return new() { ["digest"] = RuleLayerDigest(raw), ["count"] = ExpandedRuleCount(agent, raw) };
    }

    internal int ExpandedRuleCount(string agent)
    {
        JsonNode? raw;
        lock (stateGate)
            raw = metadata[agent] is JsonObject row && row.ContainsKey("rules")
                ? row["rules"]?.DeepClone()
                : null;
        return ExpandedRuleCount(agent, raw) ?? 0;
    }

    private int? ExpandedRuleCount(string agent, JsonNode? raw)
    {
        if (raw is null)
            return 0;
        if (raw is JsonArray array)
            return array.Count;
        try
        {
            var policy = ResolveCachedRuleLayer(agent, raw);
            return (policy.Value["rules"] as JsonArray)?.Count;
        }
        catch (InvalidDataException)
        {
            return null;
        }
    }

    internal void RequireSessionTarget(string caller, string target)
    {
        if (!SessionTargetAllowed(caller, target))
            throw new ToolAuthorizationDeniedException(
                "This operation requires a Session in the delegated Agent or its creator descendants."
            );
    }

    // A delegated Agent may place Sessions only in itself or its creator descendants. An invalid
    // caller chain throws; an invalid target chain throws as well, as it does for the requirement.
    internal bool SessionTargetAllowed(string caller, string target)
    {
        lock (stateGate)
        {
            var snapshot = MetadataSnapshot();
            _ = CreatorChain(caller, snapshot);
            return Creator(snapshot, caller) is null
                || CreatorChain(target, snapshot).Contains(caller, StringComparer.Ordinal);
        }
    }

    internal bool StrictCreatorAncestor(string caller, string name)
    {
        lock (stateGate)
            return caller != name && Exists(name)
                && CreatorChain(name, MetadataSnapshot()).Contains(caller, StringComparer.Ordinal);
    }

    internal void RequireCreationSource(
        string caller,
        string source,
        bool conversion,
        bool copyMemory
    )
    {
        if (!conversion && !copyMemory)
            return;
        lock (stateGate)
        {
            var snapshot = MetadataSnapshot();
            var callerChain = CreatorChain(caller, snapshot);
            if (Creator(snapshot, caller) is null)
                return;
            var sourceChain = CreatorChain(source, snapshot);
            var descendant = sourceChain.Contains(caller, StringComparer.Ordinal);
            var ancestor = callerChain.Contains(source, StringComparer.Ordinal);
            if (conversion && !descendant || copyMemory && !descendant && !ancestor)
                throw new ToolAuthorizationDeniedException(
                    conversion
                        ? "A delegated Agent may convert only Sessions in itself or its creator descendants."
                        : "A delegated Agent may copy memory only from itself, its creator ancestors or its descendants."
                );
        }
    }

    // Channel guests created from a template are not limited by the direct-child limit: the
    // administrator's channel configuration, not a model, decides how many there are.
    private void ValidateCreatorAdmission(
        string? creator,
        JsonObject snapshot,
        bool unlimitedChildren = false
    )
    {
        if (creator is null)
            return;
        var chain = CreatorChain(creator, snapshot);
        var limits = treeLimits();
        if (chain.Length > limits.MaxDepth)
            throw new InvalidDataException("Agent tree depth limit exceeded.");
        if (
            !unlimitedChildren
            && snapshot.Count(pair => Exists(pair.Key) && Creator(snapshot, pair.Key) == creator)
                >= limits.MaxChildren
        )
            throw new InvalidDataException("Agent direct-child limit exceeded.");
    }

    private void ValidateCreatorInheritance(string name, string? inherit, string? creator = null)
    {
        if (inherit is null)
            return;
        var snapshot = MetadataSnapshot();
        creator ??= Creator(snapshot, name);
        if (
            creator is not null
            && !CreatorChain(creator, snapshot).Contains(inherit, StringComparer.Ordinal)
        )
            throw new InvalidDataException(
                "An Agent-created Agent may inherit only from strict creator ancestors."
            );
    }

    // Over an Agent store, a rule whose path root the store can't decide is refused where it
    // is set; one that is already stored fails closed when it is evaluated.
    private void RequireStoreRoots(string agent, ToolAuthorizationPolicy policy)
    {
        if (store is null)
            return;
        ValidateStoreRoots(agent, policy);
    }

    internal static void ValidateStoreRoots(string agent, ToolAuthorizationPolicy policy)
    {
        // The roots as the evaluator sees them: those of the parsed rules.
        foreach (var rule in policy.Value["rules"]!.AsArray().OfType<JsonObject>())
        {
            var roots = new[]
            {
                rule["match"]?["path"]?["allWithin"],
                rule["match"]?["path"]?["anyNotWithin"],
                rule["resources"]?["path"]?["within"],
                rule["resources"]?["path"]?["notWithin"],
            };
            foreach (var root in roots.Select(SessionWait.Text).OfType<string>())
            {
                _ = AgentStorePaths.PolicyRoot(root, agent, out var refused);
                if (refused)
                    throw new InvalidDataException(
                        $"Rule `{SessionWait.Text(rule["id"]) ?? "?"}`: `{root}` isn't a path inside this Agent's folder."
                    );
            }
        }
    }

    /// <param name="expected">The stored layer this replaces; a different one is refused. Null replaces any.</param>
    internal async Task SetRulesAsync(
        string name,
        JsonNode rules,
        Func<ToolAuthorizationPolicy, Task>? authorize = null,
        JsonNode? expected = null
    )
    {
        var parsed = await AgentRulePolicy.ParseAsync(rules);
        RequireStoreRoots(name, parsed);
        await createGate.WaitAsync();
        try
        {
            if (!Exists(name))
                throw new InvalidDataException("Agent not found.");
            var next = MetadataSnapshot();
            if (authorize is not null)
                await authorize(parsed);
            var row = next[name] as JsonObject ?? new JsonObject();
            next[name] = row;
            if (expected is not null && !JsonNode.DeepEquals(row["rules"] ?? new JsonArray(), expected))
                throw new AgentRulesChangedException(name);
            row["rules"] = rules.DeepClone();
            // Startup reconciliation keeps explicitly accepted replacements.
            if (row["legacyIsolation"] is JsonObject marker)
            {
                marker["confirmedDigest"] = IsolationMigrationRules.Digest(rules);
                marker["fenceDigest"] = IsolationMigrationRules.FenceDigest(row);
            }
            var digest = RuleLayerDigest(rules);
            try
            {
                AtomicIndexWrite(Payload(List().Where(id => id != "main"), next).ToJsonText()
                );
            }
            catch (AuthorityCommittedException)
            {
                lock (stateGate)
                    metadata = next;
                ruleLayerCache[name] = (digest, parsed);
                ruleLayerErrorCache.TryRemove(name, out _);
                throw;
            }
            lock (stateGate)
                metadata = next;
            loadWarnings.Report("rules of Agent " + name, parsed);
            ruleLayerCache[name] = (digest, parsed);
            ruleLayerErrorCache.TryRemove(name, out _);
        }
        finally
        {
            createGate.Release();
        }
    }

    internal async Task SetDefaultPlacementAsync(
        string name,
        bool setNode,
        string? node,
        bool setCwd,
        string? cwd
    )
    {
        if (setNode)
            ValidateDefaultNode(node);
        if (setCwd)
            ValidateDefaultCwd(cwd);
        await createGate.WaitAsync();
        try
        {
            if (!Exists(name))
                throw new InvalidDataException("Agent not found.");
            var next = MetadataSnapshot();
            var row = next[name] as JsonObject ?? new JsonObject();
            next[name] = row;
            if (setNode && node is null)
                row.Remove("defaultNode");
            else if (setNode)
                row["defaultNode"] = node;
            if (setCwd && cwd is null)
                row.Remove("defaultCwd");
            else if (setCwd)
                row["defaultCwd"] = cwd;
            try
            {
                AtomicIndexWrite(Payload(List().Where(id => id != "main"), next).ToJsonText()
                );
            }
            catch (AuthorityCommittedException)
            {
                lock (stateGate)
                    metadata = next;
                throw;
            }
            lock (stateGate)
                metadata = next;
        }
        finally
        {
            createGate.Release();
        }
    }

    private static void ValidateDefaultNode(string? node)
    {
        if (node is not null)
            Foxwarm.Nodes.NodeProviderRegistry.ValidateId(node);
    }

    // The directory belongs to a Node that may be offline, so only its form is checked.
    internal static void ValidateDefaultCwd(string? cwd)
    {
        if (cwd is null)
            return;
        if (
            cwd.Length is 0 or > 4096
            || cwd != cwd.Trim()
            || cwd.Any(char.IsControl)
            || !(
                cwd.StartsWith('/')
                || cwd.Length >= 3
                    && char.IsAsciiLetter(cwd[0])
                    && cwd[1] == ':'
                    && cwd[2] is '/' or '\\'
            )
        )
            throw new InvalidDataException(
                "Agent default working directory must be an absolute path."
            );
    }

    private void RequireNoCreatorChildren(string name)
    {
        var snapshot = MetadataSnapshot();
        if (snapshot.Any(pair => Creator(snapshot, pair.Key) == name))
            throw new InvalidDataException(
                $"Agent '{name}' has creator descendants. Remove live descendants or explicitly clean retained records first."
            );
    }
}
