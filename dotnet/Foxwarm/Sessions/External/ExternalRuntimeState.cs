using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

// Creation and idle runtime switches share the same selectors. Version 2 uses the existing old-reader refusal gate.
// An external runtime replaces only the model loop of an ordinary Main-owned Session.
//
// A creation selects `foxwarm`, `claude-code` (the built-in Claude Code runtime) or the name of
// an ACP runtime configured on the Main server. Every external Session is an ACP Session: the
// authority stores `runtime: "acp"` and the checkpoint keeps the selected name in `runtimeName`,
// so whether a Session is external never depends on configuration and a removed configuration
// fails its next run instead of its load. Authorities written before Claude Code ran through ACP
// store `runtime: "claude-code"`; they are rewritten on load (`MigrateLegacy`).
internal static partial class ExternalRuntimeState
{
    internal const string Foxwarm = "foxwarm";
    internal const string ClaudeCode = "claude-code";
    internal const string Acp = "acp";

    internal const string SelectionError =
        "runtime must be foxwarm, claude-code or the name of an ACP runtime configured on the Main server.";

    [GeneratedRegex("^[a-z][a-z0-9-]{0,31}$", RegexOptions.CultureInvariant)]
    private static partial Regex AcpNamePattern();

    // A name `acpRuntimes` may configure.
    internal static bool IsAcpName(string? name) =>
        name is not null
        && AcpNamePattern().IsMatch(name)
        && name is not (Foxwarm or ClaudeCode or Acp);

    // A runtime name an ACP checkpoint may record: a configurable name or the built-in one.
    internal static bool IsRuntimeName(string? name) => name == ClaudeCode || IsAcpName(name);

    internal static bool IsExternalKind(string? runtime) => runtime == Acp;

    internal static bool IsExternal(JsonObject envelope) =>
        IsExternalKind(SessionWait.Text(envelope["runtime"]));

    // The persisted runtime kind of an external Session, or null for a Foxwarm Session.
    internal static string? Kind(JsonObject envelope) =>
        IsExternal(envelope) ? SessionWait.Text(envelope["runtime"]) : null;

    // The runtime name of an ACP checkpoint.
    internal static string? RuntimeName(JsonObject envelope) =>
        SessionWait.Text(envelope["runtime"]) == Acp
            ? SessionWait.Text(envelope["externalRuntime"]?["runtimeName"])
            : null;

    // The creation selection that produced this Session: claude-code or the ACP runtime name.
    // Conditional memory matches it as the `runtime` value.
    internal static string? ConditionName(JsonObject envelope) => RuntimeName(envelope);

    // Name used in runtime errors and model-invisible observations.
    internal static string DisplayName(JsonObject envelope) =>
        SelectionDisplayName(ConditionName(envelope));

    internal static string SelectionDisplayName(string? selection) =>
        selection is null or ClaudeCode ? "Claude Code" : selection;

    // A shape-checked creation selection. Configured ACP names are checked at creation.
    internal static string ValidateSelection(JsonNode? value, bool present = false)
    {
        if (value is null)
            return present ? throw new InvalidDataException(SelectionError) : Foxwarm;
        var name = SessionWait.Text(value);
        return name == Foxwarm || IsRuntimeName(name)
            ? name!
            : throw new InvalidDataException(SelectionError);
    }

    internal static bool IsExternalSelection(string selection) => selection != Foxwarm;

    // The authority kind stored for a creation selection.
    internal static string SelectionKind(string selection) => selection == Foxwarm ? Foxwarm : Acp;

    // The checkpoint of a new or cleared external context.
    internal static JsonObject NewCheckpoint(string runtimeName) =>
        new() { ["status"] = "new", ["runtimeName"] = runtimeName };

    // Rewrites an authority, or a catalog row with the same fields, written by the Claude Code
    // runtime before it ran through ACP. Only the runtime fields change: the context keeps its
    // Claude Code session, private directory (named after that session) and transcript, and
    // becomes the `claude-code` ACP runtime's context. Older Main versions refuse the result.
    // A catalog row in the current format: the row itself, or a migrated copy.
    internal static JsonObject Current(JsonObject row)
    {
        if (SessionWait.Text(row["runtime"]) != ClaudeCode)
            return row;
        var copy = (JsonObject)row.DeepClone();
        MigrateLegacy(copy);
        return copy;
    }

    internal static void MigrateLegacy(JsonObject root)
    {
        if (SessionWait.Text(root["runtime"]) != ClaudeCode)
            return;
        root["runtime"] = Acp;
        if (root["externalRuntime"] is not JsonObject old)
            return;
        var checkpoint = new JsonObject
        {
            ["status"] = old["status"]?.DeepClone(),
            ["runtimeName"] = ClaudeCode,
        };
        if (SessionWait.Text(old["status"]) != "new" && old["sessionId"] is { } sessionId)
            checkpoint["contextId"] = sessionId.DeepClone();
        foreach (
            var key in new[]
            {
                "sessionId",
                "cwd",
                "model",
                "authMethod",
                "submittedThroughSeq",
                "lastUserSeq",
                "lastResult",
            }
        )
            if (
                old.ContainsKey(key)
                && (SessionWait.Text(old["status"]) != "new" || key == "lastUserSeq")
            )
                checkpoint[key] = old[key]?.DeepClone();
        root["externalRuntime"] = checkpoint;
    }

    internal static bool Interrupted(JsonObject envelope) =>
        IsExternal(envelope)
        && SessionWait.Text(envelope["externalRuntime"]?["status"]) is "running" or "interrupted";

    internal static bool CanContinue(JsonObject envelope, bool queued = false) =>
        queued
        || Interrupted(envelope)
        || SessionCatalog.Flag(envelope["externalRuntime"]?[RuntimeTransfer.Continue])
        || (SessionWait.Number(envelope["externalRuntime"]?["lastUserSeq"]) ?? 0)
            > (SessionWait.Number(envelope["externalRuntime"]?["submittedThroughSeq"]) ?? 0);

    internal static void RequireFoxwarm(SessionOwner owner, string operation)
    {
        var envelope = owner.Entry.Snapshot().AuthorityEnvelope;
        if (IsExternal(envelope))
            throw new InvalidOperationException(
                operation + " is not supported for " + DisplayName(envelope) + " Sessions."
            );
    }

    // Checkpoint fields that presentation and the catalog may expose; never paths or IDs.
    internal static readonly string[] PresentedKeys =
    [
        "status",
        "runtimeName",
        "model",
        "authMethod",
        "agentVersion",
        "cliVersion",
        "thoughtLevel",
        "lastResult",
    ];

    private static readonly string[] AcpKeys =
    [
        "status",
        "runtimeName",
        "contextId",
        "sessionId",
        "cwd",
        "agentVersion",
        "cliVersion",
        "model",
        "authMethod",
        "thoughtLevel",
        "submittedThroughSeq",
        RuntimeTransfer.Pending,
        RuntimeTransfer.Continue,
        "lastUserSeq",
        "lastResult",
    ];

    internal static void ValidateAuthority(JsonObject root)
    {
        var runtime = root.ContainsKey("runtime") ? SessionWait.Text(root["runtime"]) : Foxwarm;
        if (runtime is not (Foxwarm or Acp))
            throw new InvalidDataException("Unsupported Session runtime.");
        var version = SessionWait.Number(root["sessionStateVersion"]);
        if (version != (IsExternalKind(runtime) ? 2 : 1))
            throw SessionAuthorityErrors.Unsupported(
                "Session authority runtime/version combination is unsupported.",
                "sessionStateVersion"
            );
        if (!IsExternalKind(runtime))
        {
            if (
                root.ContainsKey("externalRuntime")
                || root.ContainsKey("acpSelection")
                || root.ContainsKey("acpControls")
            )
                throw SessionAuthorityErrors.Invalid(
                    "Foxwarm Sessions cannot carry an external checkpoint."
                );
            return;
        }
        if (
            root.ContainsKey(AcpHistory.Key)
            && AcpHistory.Read(root, SessionWait.Number(root["nextMessageSeq"])).Count == 0
        )
            root.Remove(AcpHistory.Key);
        if (root["externalRuntime"] is not JsonObject checkpoint)
            throw SessionAuthorityErrors.Invalid(
                "External runtime Session requires externalRuntime."
            );
        var allowed = AcpKeys;
        if (checkpoint.Any(pair => !allowed.Contains(pair.Key)))
            throw SessionAuthorityErrors.Invalid("Unsupported external runtime checkpoint field.");
        if (
            SessionWait.Text(checkpoint["status"])
            is not ("new" or "running" or "complete" or "interrupted")
        )
            throw SessionAuthorityErrors.Invalid("Invalid external runtime status.");
        if (root.ContainsKey("acpSelection"))
            AcpSessionOptions.ValidateSelection(root["acpSelection"]);
        if (root.ContainsKey("acpControls"))
        {
            if (root["acpControls"] is not JsonObject controls)
                throw SessionAuthorityErrors.Invalid("Invalid ACP configuration options.");
            if (controls.ContainsKey("appliedSelection"))
                AcpSessionOptions.ValidateSelection(controls["appliedSelection"]);
            if (
                SessionWait.Text(controls["promptCacheKey"])
                != SessionWait.Text(root["promptCacheKey"])
            )
                root.Remove("acpControls"); // Clear on an earlier version-2 Main.
        }
        foreach (
            var key in allowed.Where(key =>
                key is not ("status" or "submittedThroughSeq" or "lastUserSeq" or "lastResult"
                    or RuntimeTransfer.Pending or RuntimeTransfer.Continue)
            )
        )
            if (
                checkpoint.ContainsKey(key)
                && SessionWait.Text(checkpoint[key]) is not { Length: > 0 }
            )
                throw SessionAuthorityErrors.Invalid("Invalid external runtime " + key + ".");
        if (!IsRuntimeName(SessionWait.Text(checkpoint["runtimeName"])))
            throw SessionAuthorityErrors.Invalid("ACP Session requires a valid runtimeName.");
        if (root["model"] is not null || root["effort"] is not null)
            throw SessionAuthorityErrors.Invalid(
                "External runtime Sessions cannot carry Foxwarm model overrides."
            );
        if (SessionWait.Text(checkpoint["status"]) == "new")
        {
            if (
                checkpoint.Any(pair => pair.Key is not ("status" or "lastUserSeq" or "runtimeName"
                    or RuntimeTransfer.Pending or RuntimeTransfer.Continue))
            )
                throw SessionAuthorityErrors.Invalid(
                    "A new external context cannot carry a previous checkpoint."
                );
        }
        else
        {
            // The agent assigns its session ID only once the context exists; a run that stopped
            // before then keeps only its private directory.
            foreach (var key in new[] { "contextId", "cwd" })
                if (SessionWait.Text(checkpoint[key]) is not { Length: > 0 })
                    throw SessionAuthorityErrors.Invalid(
                        "External runtime checkpoint is missing " + key + "."
                    );
            if (!Path.IsPathFullyQualified(SessionWait.Text(checkpoint["cwd"])!))
                throw SessionAuthorityErrors.Invalid(
                    "External runtime checkpoint paths must be absolute paths on master."
                );
            if (checkpoint["submittedThroughSeq"] is null)
                throw SessionAuthorityErrors.Invalid(
                    "External runtime checkpoint requires an input frontier."
                );
            if (
                SessionWait.Number(checkpoint["submittedThroughSeq"])
                >= SessionWait.Number(root["nextMessageSeq"])
            )
                throw SessionAuthorityErrors.Invalid(
                    "External runtime input frontier exceeds committed history."
                );
        }
        if (
            checkpoint["contextId"] is not null
            && !Guid.TryParse(SessionWait.Text(checkpoint["contextId"]), out _)
        )
            throw SessionAuthorityErrors.Invalid("Invalid external context UUID.");
        if (
            checkpoint["submittedThroughSeq"] is { } seq
            && (
                SessionWait.Number(seq) is not double n
                || n < 0
                || n > 9_007_199_254_740_991
                || n != Math.Truncate(n)
            )
        )
            throw SessionAuthorityErrors.Invalid("Invalid external input frontier.");
        if (
            checkpoint["lastUserSeq"] is { } userSeq
            && (
                SessionWait.Number(userSeq) is not double last
                || last < 0
                || last != Math.Truncate(last)
                || last >= (SessionWait.Number(root["nextMessageSeq"]) ?? 0)
            )
        )
            throw SessionAuthorityErrors.Invalid("Invalid external latest-user sequence.");
        if (checkpoint.ContainsKey(RuntimeTransfer.Pending)
            && (SessionWait.Number(checkpoint[RuntimeTransfer.Pending]) is not double boundary
                || boundary < 0 || boundary != Math.Truncate(boundary)
                || boundary >= SessionWait.Number(root["nextMessageSeq"])
                || (SessionWait.Number(checkpoint["submittedThroughSeq"]) ?? 0) != 0
                || SessionWait.Text(checkpoint["status"]) is not ("new" or "running")))
            throw SessionAuthorityErrors.Invalid("Invalid pending runtime handoff.");
        if (checkpoint.ContainsKey(RuntimeTransfer.Continue)
            && (!checkpoint.ContainsKey(RuntimeTransfer.Pending) || !SessionCatalog.Flag(checkpoint[RuntimeTransfer.Continue])))
            throw SessionAuthorityErrors.Invalid("Invalid runtime handoff continuation.");
        if (checkpoint.ContainsKey("lastResult") && checkpoint["lastResult"] is not JsonObject)
            throw SessionAuthorityErrors.Invalid("Invalid external result metadata.");
    }
}
