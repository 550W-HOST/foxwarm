using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal sealed record SkillRunCaller(string? Agent, string? Session, string? ExternalId)
{
    internal bool Matches(SkillRunRequester requester) =>
        ExternalId is not null
            ? requester.ExternalId == ExternalId
            : requester.ExternalId is null
                && requester.Agent == Agent
                && (Session is null || requester.Session == Session);
}

internal sealed record SkillRunRequester(
    string? Agent,
    string? Session,
    string? ExternalId = null,
    string? ContextId = null
)
{
    internal static SkillRunRequester For(SessionOwner owner) => new(owner.Agent, owner.Id);

    internal static SkillRunRequester For(McpExternalContext context) =>
        new(null, null, context.ExternalId, context.Id);

    internal JsonObject ToJson() =>
        new()
        {
            ["agent"] = Agent,
            ["session"] = Session,
            ["externalId"] = ExternalId,
            ["contextId"] = ContextId,
        };

    internal static SkillRunRequester FromJson(JsonNode? value) =>
        new(
            SessionWait.Text(value?["agent"]),
            SessionWait.Text(value?["session"]),
            SessionWait.Text(value?["externalId"]),
            SessionWait.Text(value?["contextId"])
        );
}

internal sealed record SkillRunGrant(
    string Id,
    string Skill,
    string RunAs,
    double TimeoutSecs,
    IReadOnlyList<SkillRunCaller> Callers
)
{
    internal JsonObject ToJson() =>
        new()
        {
            ["id"] = Id,
            ["skill"] = Skill,
            ["runAs"] = RunAs,
            ["timeoutSecs"] = TimeoutSecs,
            ["callers"] = new JsonArray(
                Callers
                    .Select(caller =>
                        (JsonNode)(
                            caller.ExternalId is { } externalId
                                ? new JsonObject { ["externalId"] = externalId }
                            : caller.Session is { } session
                                ? new JsonObject { ["agent"] = caller.Agent, ["session"] = session }
                            : new JsonObject { ["agent"] = caller.Agent }
                        )
                    )
                    .ToArray()
            ),
        };

    internal static IReadOnlyDictionary<string, SkillRunGrant> Parse(JsonObject root)
    {
        var grants = new Dictionary<string, SkillRunGrant>(StringComparer.Ordinal);
        if (!root.ContainsKey("skillRunGrants"))
            return grants;
        if (root["skillRunGrants"] is not JsonArray { Count: <= 64 } rows)
            throw new InvalidDataException("skillRunGrants must be an array of at most 64 grants.");
        foreach (var row in rows)
        {
            if (row is not JsonObject obj)
                throw new InvalidDataException("Each skill run grant must be an object.");
            ToolAuthorizationPolicy.Fields(obj, "id", "skill", "runAs", "timeoutSecs", "callers");
            var id = Exact(obj["id"]);
            var skill = Exact(obj["skill"]);
            Skills.ValidateName(skill);
            var runner = Exact(obj["runAs"]);
            if (!SessionIdentity.IsValid(runner))
                throw new InvalidDataException("Invalid skill run grant Session.");
            if (
                ToolAuthorizationPolicy.Number(obj["timeoutSecs"]) is not double seconds
                || !double.IsFinite(seconds)
                || seconds <= 0
                || seconds > TimeSpan.FromMilliseconds(uint.MaxValue - 1).TotalSeconds
            )
                throw new InvalidDataException("Invalid skill run grant timeoutSecs.");
            if (obj["callers"] is not JsonArray { Count: > 0 and <= 64 } callers)
                throw new InvalidDataException("A skill run grant requires 1 to 64 callers.");
            var parsed = new List<SkillRunCaller>();
            foreach (var item in callers)
            {
                if (item is not JsonObject caller)
                    throw new InvalidDataException(
                        "Each skill run grant caller must be an object."
                    );
                if (caller.ContainsKey("externalId"))
                {
                    ToolAuthorizationPolicy.Fields(caller, "externalId");
                    parsed.Add(new(null, null, Exact(caller["externalId"])));
                }
                else
                {
                    ToolAuthorizationPolicy.Fields(caller, "agent", "session");
                    var agent = Exact(caller["agent"]);
                    _ = SessionIdentity.Build(agent, "main");
                    var session = caller.ContainsKey("session") ? Exact(caller["session"]) : null;
                    if (
                        session is not null
                        && (
                            !SessionIdentity.IsValid(session)
                            || SessionIdentity.Agent(session) != agent
                        )
                    )
                        throw new InvalidDataException(
                            "A skill run grant caller Session must belong to its Agent."
                        );
                    parsed.Add(new(agent, session, null));
                }
            }
            if (!grants.TryAdd(id, new(id, skill, runner, seconds, parsed)))
                throw new InvalidDataException("Duplicate skill run grant ID.");
        }
        return grants;
    }

    private static string Exact(JsonNode? value)
    {
        var text = ToolAuthorizationPolicy.String(value);
        if (text != SessionWait.Text(value) || text.Contains('*') || text.Any(char.IsControl))
            throw new InvalidDataException("Skill run grants require exact names and identities.");
        return text;
    }
}
