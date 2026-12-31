using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    // HTTP/2 uploads can have neither Content-Length nor Transfer-Encoding. Kestrel's
    // feature knows whether the stream can carry DATA after its headers.
    private static bool MayHaveBody(HttpRequest request) =>
        request.HttpContext.Features.Get<IHttpRequestBodyDetectionFeature>()?.CanHaveBody
        ?? (request.ContentLength is > 0 || request.Headers.TransferEncoding.Count > 0);

    private Task<SessionOwner> CreateMemberSessionAsync(WebUiRequest member, string agent, string? parent)
    {
        void Check()
        {
            member.RequireAgent(agent);
            if (parent is not null) member.RequireWork(parent);
        }
        Check();
        return parent is null
            ? sessions.CreateNamedAsync(agent, null, null, null, beforeCreation: Check)
            : sessions.CreateUserChildAsync(agent, null, parent, beforeCreation: Check);
    }

    private static async Task<JsonObject?> ReadOptionalObjectAsync(HttpRequest request, string invalid)
    {
        if (!MayHaveBody(request)) return null;
        using var input = new MemoryStream();
        await request.Body.CopyToAsync(input, request.HttpContext.RequestAborted);
        if (input.Length == 0) return null;
        input.Position = 0;
        return await JsonNode.ParseAsync(input, cancellationToken: request.HttpContext.RequestAborted) as JsonObject
            ?? throw new InvalidDataException(invalid);
    }

    private void RegisterAgentRoutes(WebApplication app)
    {
        app.MapGet(
            "/api/agents/tree",
            () =>
            {
                var sessions = runtime.ListSessions();
                var children = sessions
                    .Where(row => SessionCatalog.Text(row["parentSessionId"]) is not null)
                    .GroupBy(
                        row => SessionCatalog.Text(row["parentSessionId"])!,
                        StringComparer.Ordinal
                    )
                    .ToDictionary(
                        group => group.Key,
                        group => group.Select(row => SessionCatalog.Text(row["id"])!).ToArray(),
                        StringComparer.Ordinal
                    );
                var agents = sessions
                    .Select(row =>
                    {
                        var id = SessionCatalog.Text(row["id"])!;
                        return new JsonObject
                        {
                            ["id"] = id,
                            ["displayName"] = SessionCatalog.Text(row["displayName"]) ?? id,
                            ["busy"] = SessionCatalog.Flag(row["busy"]),
                            ["queueLength"] = SessionCatalog.Number(row["queueLength"]) ?? 0,
                            ["parentSessionId"] = SessionCatalog.Text(row["parentSessionId"]),
                            ["childSessions"] = JsonData.WebNode(
                                children.TryGetValue(id, out var childIds) ? childIds : []
                            ),
                            ["messageCount"] = SessionCatalog.Number(row["messageCount"]) ?? 0,
                            ["lastMessageTime"] = SessionCatalog.Number(row["lastMessageTime"]),
                            ["archived"] = SessionCatalog.Flag(row["archived"]),
                        };
                    })
                    .ToArray();
                return Results.Ok(
                    new JsonObject
                    {
                        ["agents"] = JsonData.WebNode(agents),
                        ["rootAgents"] = JsonData.WebNode(
                            agents
                                .Where(row => row["parentSessionId"] is null)
                                .Select(row => SessionCatalog.Text(row["id"]))
                                .ToArray()
                        ),
                    }
                );
            }
        );
        // External chats bound to this Agent's Sessions, one row per channel.
        app.MapGet(
            "/api/agents/{agentId}/channels",
            (string agentId) =>
                !sessions.Agents().Contains(agentId)
                    ? Results.NotFound()
                    : Results.Json(
                        new JsonObject
                        {
                            ["channels"] = new JsonArray(
                                sessions
                                    .ChannelBindings()
                                    .Where(pair =>
                                        SessionWait.Text(pair.Value?["sessionId"]) is { } id
                                        && SessionIdentity.IsValid(id)
                                        && SessionIdentity.Agent(id) == agentId
                                        && SessionWait.Text(pair.Value?["mode"]) != "send-only"
                                    )
                                    .GroupBy(pair => pair.Key.Split(':')[0])
                                    .Where(group => group.Key is not ("webui" or "tui"))
                                    .OrderBy(group => group.Key, StringComparer.Ordinal)
                                    .Select(group =>
                                        (JsonNode)
                                            new JsonObject
                                            {
                                                ["channelId"] = group.Key,
                                                ["type"] = sessions.ChannelRegistry.Get(group.Key)?.Type,
                                                ["running"] = sessions.ChannelRegistry.Get(group.Key) is not null,
                                                ["chats"] = group.Count(),
                                            }
                                    )
                                    .ToArray()
                            ),
                        }
                    )
        );
        app.MapGet("/api/agents/{agentId}/sharing", async (string agentId) =>
        {
            var agent = (await sessions.SharingAgentsAsync()).OfType<JsonObject>().FirstOrDefault(item => SessionWait.Text(item["id"]) == agentId);
            if (agent is null) return Results.NotFound();
            var identities = new JsonArray();
            foreach (var (id, identity) in sessions.Models.ConfigurationOwner?.Access.Snapshot ?? System.Collections.Immutable.ImmutableDictionary<string, AccessIdentity>.Empty)
            {
                if (!identity.WebUi) continue;
                var work = identity.Agents?.Contains(agentId) == true;
                var chat = identity.Sessions.Any(binding => AccessConfiguration.ScopeAgent(binding) is { } group
                    ? group == agentId : SessionWait.Text(runtime.Catalog.Resolve(binding)["sessionId"]) is { } target
                        && SessionWait.Text(runtime.Catalog.Get(target)?["agent"]) == agentId);
                if (work || chat) identities.Add(new JsonObject { ["id"] = id, ["work"] = work });
            }
            return Results.Ok(new JsonObject { ["agent"] = agent.DeepClone(), ["identities"] = identities });
        });
        app.MapGet(
            "/api/agents",
            () =>
                Results.Ok(
                    new JsonObject
                    {
                        ["agents"] = JsonData.WebNode(sessions.AgentRegistry()),
                        ["prompt"] = sessions.PromptSources(),
                    }
                )
        );
        app.MapPost(
            "/api/agents",
            async (HttpRequest request) =>
            {
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Agent creation needs an object.");
                    if (
                        body.Any(item =>
                            item.Key
                                is not (
                                    "agentId"
                                    or "inheritAgent"
                                    or "copyMemoryFrom"
                                    or "initialMemory"
                                    or "copySkills"
                                    or "rules"
                                    or "defaultNode"
                                    or "defaultCwd"
                                    or "displayName"
                                    or "description"
                                    or "restore"
                                )
                        )
                        || body["agentId"] is not JsonValue agent
                        || !agent.TryGetValue<string>(out var name)
                    )
                        return Results.BadRequest(
                            new JsonObject { ["error"] = "agentId is required." }
                        );
                    if (
                        body.ContainsKey("restore")
                        && (
                            body["restore"] is not JsonValue restoreValue
                            || !restoreValue.TryGetValue<bool>(out _)
                        )
                    )
                        throw new InvalidDataException("restore must be a boolean.");
                    if (SessionCatalog.Flag(body["restore"]))
                    {
                        if (body.Any(pair => pair.Key is not ("agentId" or "restore")))
                            throw new InvalidDataException(
                                "Restoration does not accept metadata overrides."
                            );
                        await sessions.RestoreRetainedAgentAsync(name.Trim());
                        return Results.Json(
                            new JsonObject
                            {
                                ["success"] = true,
                                ["agentId"] = name.Trim(),
                                ["sessionId"] = (string?)null,
                                ["restored"] = true,
                            },
                            statusCode: 201
                        );
                    }
                    var inherit = body["inheritAgent"] is null
                        ? null
                        : body["inheritAgent"]!.GetValue<string>()?.Trim();
                    if (!string.IsNullOrEmpty(inherit) && !sessions.AgentInheritable(inherit))
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] =
                                    $"Agent '{inherit}' is not inheritable and cannot be used as an inherit source.",
                            }
                        );
                    if (body.ContainsKey("rules") && body["rules"] is not (JsonArray or JsonObject))
                        throw new InvalidDataException(
                            "rules must be an array or a { script, data? } object."
                        );
                    var copyMemoryFrom = body["copyMemoryFrom"]?.GetValue<string>().Trim();
                    if (copyMemoryFrom is not null && !string.IsNullOrEmpty(inherit))
                        throw new InvalidDataException("Supply either copyMemoryFrom or inheritAgent.");
                    var initialMemory = body["initialMemory"]?.GetValue<string>();
                    if (initialMemory is not null && (copyMemoryFrom is not null || !string.IsNullOrEmpty(inherit)))
                        throw new InvalidDataException("Supply only one of initialMemory, copyMemoryFrom and inheritAgent.");
                    SessionManager.SkillSnapshot[]? copies = null;
                    if (body.ContainsKey("copySkills"))
                    {
                        if (body["copySkills"] is not JsonArray skills)
                            throw new InvalidDataException("copySkills must be an array of {agent, name} objects.");
                        copies = await sessions.PlanSkillCopiesAsync(skills.Select(item =>
                        {
                            if (item is not JsonObject { Count: 2 } entry
                                || SessionWait.Text(entry["agent"]) is not string origin
                                || SessionWait.Text(entry["name"]) is not string skill)
                                throw new InvalidDataException("Each skill requires agent and name.");
                            return (origin, skill);
                        }));
                    }
                    var created = await sessions.CreateAgentAsync(
                        name.Trim(),
                        initialMemory: initialMemory,
                        copySkills: copies,
                        copyMemoryFrom: copyMemoryFrom,
                        inherit: string.IsNullOrEmpty(inherit) ? null : inherit,
                        rules: body["rules"],
                        defaultNode: body["defaultNode"]?.GetValue<string>(),
                        defaultCwd: body["defaultCwd"]?.GetValue<string>(),
                        displayName: body["displayName"]?.GetValue<string>(),
                        description: body["description"]?.GetValue<string>()
                    );
                    return Results.Json(
                        new JsonObject
                        {
                            ["success"] = true,
                            ["agentId"] = created.AgentName,
                            ["sessionId"] = created.MainSessionId,
                        },
                        statusCode: 201
                    );
                }
                catch (CommittedSessionCreationException error)
                {
                    return Results.Json(
                        new JsonObject
                        {
                            ["error"] = error.Message,
                            ["sessionId"] = error.SessionId,
                            ["agentCreated"] = true,
                        },
                        statusCode: 409
                    );
                }
                catch (AgentFrozenException error)
                {
                    return FrozenConflict(error);
                }
                catch (InvalidDataException error) when (AgentCatalog.IsIdTaken(error))
                {
                    return Results.BadRequest(
                        new JsonObject { ["error"] = error.Message, ["code"] = "AGENT_ID_TAKEN" }
                    );
                }
                catch (Exception error)
                    when (error
                            is InvalidDataException
                                or IOException
                                or JsonException
                                or InvalidOperationException
                    )
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapDelete(
            "/api/agents/{agentId}",
            async (string agentId, HttpRequest request) =>
            {
                try
                {
                    var body = await JsonNode.ParseAsync(request.Body) as JsonObject;
                    if (SessionWait.Text(body?["confirmAgentId"]) != agentId)
                        return Results.BadRequest(
                            new JsonObject
                            {
                                ["error"] =
                                    "Agent deletion requires confirmAgentId to match the target Agent.",
                            }
                        );
                    if (
                        body!.ContainsKey("retainedOnly")
                        && (
                            body["retainedOnly"] is not JsonValue retainedValue
                            || !retainedValue.TryGetValue<bool>(out _)
                        )
                    )
                        throw new InvalidDataException("retainedOnly must be a boolean.");
                    var finishedTemporaryOnly = false;
                    if (
                        body.ContainsKey("finishedTemporaryOnly")
                        && (
                            body["finishedTemporaryOnly"] is not JsonValue finishedValue
                            || !finishedValue.TryGetValue(out finishedTemporaryOnly)
                        )
                    )
                        throw new InvalidDataException("finishedTemporaryOnly must be a boolean.");
                    if (SessionCatalog.Flag(body["retainedOnly"]))
                    {
                        if (finishedTemporaryOnly)
                            throw new InvalidDataException(
                                "retainedOnly and finishedTemporaryOnly can't be combined."
                            );
                        await sessions.CleanupRetainedAgentAsync(agentId);
                        return Results.Ok(
                            new JsonObject
                            {
                                ["success"] = true,
                                ["agentId"] = agentId,
                                ["retainedRecordRemoved"] = true,
                                ["deletedSessions"] = JsonData.WebNode(Array.Empty<string>()),
                            }
                        );
                    }
                    var deleted = await sessions.DeleteAgentAsync(agentId, finishedTemporaryOnly);
                    return Results.Ok(
                        new JsonObject
                        {
                            ["success"] = true,
                            ["agentId"] = agentId,
                            ["deletedSessions"] = JsonData.WebNode(deleted),
                        }
                    );
                }
                catch (AgentNotFinishedException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message, ["code"] = "AGENT_NOT_FINISHED" },
                        statusCode: 409
                    );
                }
                catch (Exception error)
                    when (error
                            is InvalidDataException
                                or IOException
                                or JsonException
                                or InvalidOperationException
                                or UnauthorizedAccessException
                    )
                {
                    var status =
                        System.Text.RegularExpressions.Regex.IsMatch(
                            error.Message,
                            "not found",
                            System.Text.RegularExpressions.RegexOptions.IgnoreCase
                        )
                            ? 404
                        : System.Text.RegularExpressions.Regex.IsMatch(
                            error.Message,
                            "active|busy|attached|inherited by|mutation|deletion stopped",
                            System.Text.RegularExpressions.RegexOptions.IgnoreCase
                        )
                            ? 409
                        : 400;
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message },
                        statusCode: status
                    );
                }
            }
        );
        // Administrator-only legacy isolation migration: a read-only inventory, including the
        // last startup migration report, and an explicit per-Agent apply or placement backfill.
        app.MapGet(
            "/api/agents/isolation-migration",
            (string? agent) =>
            {
                try
                {
                    return Results.Ok(sessions.IsolationMigrationInventory(agent));
                }
                catch (InvalidDataException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message },
                        statusCode: agent is not null && !sessions.Agents().Contains(agent)
                            ? 404
                            : 400
                    );
                }
            }
        );
        app.MapPost(
            "/api/agents/{agentId}/isolation-migration",
            async (string agentId, HttpRequest request, CancellationToken token) =>
            {
                if (!sessions.Agents().Contains(agentId))
                    return Results.NotFound(new JsonObject { ["error"] = "Agent not found." });
                try
                {
                    // Optional body: { acknowledgeDescendants: boolean }.
                    var acknowledge = false;
                    if (await ReadOptionalObjectAsync(request, "Migration options need an object.") is { } body)
                    {
                        if (body.Any(item => item.Key != "acknowledgeDescendants"))
                            throw new InvalidDataException(
                                "Only acknowledgeDescendants is accepted."
                            );
                        if (body["acknowledgeDescendants"] is JsonNode flag)
                            acknowledge =
                                flag is JsonValue value && value.TryGetValue<bool>(out var parsed)
                                    ? parsed
                                    : throw new InvalidDataException(
                                        "acknowledgeDescendants must be a boolean."
                                    );
                    }
                    return Results.Ok(
                        await sessions.ApplyIsolationMigrationAsync(agentId, acknowledge, token)
                    );
                }
                catch (Exception error)
                    when (error is InvalidDataException or IOException or InvalidOperationException or JsonException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapGet(
            "/api/agents/{agentId}/framework-prompt",
            async (string agentId, CancellationToken token) =>
                sessions.Agents().Contains(agentId)
                    ? Results.Ok(await sessions.FrameworkPromptViewAsync(token))
                    : Results.NotFound(new JsonObject { ["error"] = "Agent not found." })
        );
        app.MapGet(
            "/api/agent-templates",
            async () =>
                Results.Ok(new JsonObject
                {
                    ["templates"] = new JsonArray([.. (await sessions.SkillCatalog.AgentTemplatesAsync()).Select(template =>
                        new JsonObject
                        {
                            ["id"] = template.Id,
                            ["shared"] = template.Shared,
                            ["files"] = new JsonObject(template.Files.Select(file => KeyValuePair.Create(file.Key, (JsonNode?)file.Value))),
                            ["invalidCron"] = InvalidTemplateCron(template.Files.GetValueOrDefault("template.json")),
                        })]),
                    ["defaultModelSearchesWeb"] = sessions.DefaultModelSearchesWeb(),
                })
        );
        app.MapGet(
            "/api/agents/{agentId}/skills",
            async (string agentId) =>
            {
                if (!sessions.Agents().Contains(agentId))
                    return Results.NotFound(new JsonObject { ["error"] = "Agent not found." });
                try
                {
                    return Results.Ok(await sessions.AgentSkillsAsync(agentId));
                }
                catch (Exception error) when (error is IOException or InvalidDataException or ArgumentException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapGet(
            "/api/agents/{agentId}/skills/global",
            async (string agentId, string? name) =>
            {
                if (!sessions.Agents().Contains(agentId))
                    return Results.NotFound(new JsonObject { ["error"] = "Agent not found." });
                try
                {
                    if (name is not null && await sessions.SkillCatalog.GlobalManifestAsync(name) is { } text)
                        return Results.Ok(new JsonObject { ["text"] = text });
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException
                    or InvalidDataException or YamlDotNet.Core.YamlException)
                {
                    // The source may have disappeared since discovery. Keep the host path private.
                }
                return Results.NotFound(new JsonObject { ["error"] = "Global skill not found." });
            }
        );
        app.MapGet(
            "/api/agents/{agentId}/memory",
            (string agentId) =>
            {
                try
                {
                    var manifest = sessions.AgentManifest(agentId);
                    return Results.Ok(
                        new JsonObject
                        {
                            ["memoryRoot"] = manifest.MemoryRoot,
                            ["files"] = JsonData.WebNode(
                                manifest.Files.Select(file => new JsonObject
                                {
                                    ["path"] = file.Path,
                                    ["absolutePath"] = file.AbsolutePath,
                                    ["size"] = file.Size,
                                    ["modifiedAt"] = file.ModifiedAt,
                                })
                            ),
                        }
                    );
                }
                catch (Exception error)
                    when (error is IOException or InvalidDataException or ArgumentException)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message },
                        statusCode: sessions.Agents().Contains(agentId) ? 400 : 404
                    );
                }
            }
        );
        app.MapPost(
            "/api/agents/rules/preview",
            async (HttpRequest request, CancellationToken token) =>
            {
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body, cancellationToken: token)
                            as JsonObject
                        ?? throw new InvalidDataException("Agent rules preview needs an object.");
                    ToolRegistry.Keys(body, ["rules"]);
                    if (body["rules"] is not (JsonArray or JsonObject))
                        throw new InvalidDataException(
                            "rules must be an array or a { script, data? } object."
                        );
                    var policy = await AgentRulePolicy.ParseAsync(body["rules"], token);
                    var result = new JsonObject
                    {
                        ["scripted"] = policy.FromScript,
                        ["expandedRules"] = policy.PreviewRules,
                    };
                    if (policy.Warnings.Count > 0)
                        result["warnings"] = Warnings(policy);
                    return Results.Ok(result);
                }
                catch (Exception error)
                    when (error is JsonException or InvalidDataException or InvalidOperationException)
                {
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["error"] =
                                error is JsonException
                                    ? "Agent rules preview input must be JSON."
                                    : error.Message,
                        }
                    );
                }
            }
        );
        app.MapPut(
            "/api/agents/{agentId}",
            async (string agentId, HttpRequest request) =>
            {
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Agent update needs an object.");
                    if (
                        body.Any(item =>
                            item.Key
                                is not (
                                    "inheritAgent"
                                    or "rules"
                                    or "expectedRules"
                                    or "defaultNode"
                                    or "defaultCwd"
                                    or "inheritable"
                                    or "displayName"
                                    or "description"
                                )
                        )
                        || !new[]
                        {
                            "inheritAgent",
                            "rules",
                            "defaultNode",
                            "defaultCwd",
                            "inheritable",
                            "displayName",
                            "description",
                        }.Any(body.ContainsKey)
                    )
                        throw new InvalidDataException(
                            "Provide inheritAgent, rules, defaultNode, defaultCwd, inheritable, displayName or description."
                        );
                    if (!sessions.Agents().Contains(agentId))
                        return Results.NotFound(new JsonObject { ["error"] = "Agent not found." });
                    // Reject an invalid name before any other change is applied.
                    AgentCatalog.NormalizeDisplayName(body["displayName"]?.GetValue<string>());
                    if (body.ContainsKey("expectedRules") && !body.ContainsKey("rules"))
                        throw new InvalidDataException("expectedRules needs rules.");
                    if (body.ContainsKey("rules"))
                    {
                        var replacement = body["rules"];
                        if (replacement is not (JsonArray or JsonObject))
                            throw new InvalidDataException(
                                "rules must be an array or a { script, data? } object."
                            );
                        if (body.ContainsKey("expectedRules") && body["expectedRules"] is not (JsonArray or JsonObject))
                            throw new InvalidDataException(
                                "expectedRules must be an array or a { script, data? } object."
                            );
                        await sessions.SetAgentRulesAsync(agentId, replacement, body["expectedRules"]);
                    }
                    if (body.ContainsKey("defaultNode") || body.ContainsKey("defaultCwd"))
                        await sessions.SetAgentDefaultPlacementAsync(
                            agentId,
                            body.ContainsKey("defaultNode"),
                            body["defaultNode"]?.GetValue<string>(),
                            body.ContainsKey("defaultCwd"),
                            body["defaultCwd"]?.GetValue<string>()
                        );
                    if (body.ContainsKey("inheritable"))
                        await sessions.SetAgentInheritableAsync(
                            agentId,
                            body["inheritable"] is JsonValue flag
                            && flag.TryGetValue<bool>(out var inheritable)
                                ? inheritable
                                : throw new InvalidDataException("inheritable must be a boolean.")
                        );
                    if (body.ContainsKey("displayName") || body.ContainsKey("description"))
                        await sessions.SetAgentDescriptionAsync(
                            agentId,
                            body.ContainsKey("displayName"),
                            body["displayName"]?.GetValue<string>(),
                            body.ContainsKey("description"),
                            body["description"]?.GetValue<string>()
                        );
                    if (body.ContainsKey("inheritAgent"))
                        await sessions.SetAgentInheritAsync(
                            agentId,
                            body["inheritAgent"]?.GetValue<string>()
                        );
                    return Results.Ok(
                        new JsonObject
                        {
                            ["success"] = true,
                            ["agent"] = new JsonObject
                            {
                                ["id"] = agentId,
                                ["displayName"] = sessions.AgentDisplayName(agentId),
                                ["description"] = sessions.AgentDescription(agentId),
                                ["inherit"] = sessions.AgentInherit(agentId),
                                ["inheritanceChain"] = JsonData.WebNode(
                                    sessions.AgentChain(agentId)
                                ),
                                ["createdBy"] = JsonData.WebNode(
                                    sessions.AgentMetadataSnapshot[agentId]?["createdBy"]?.DeepClone()
                                ),
                                ["rules"] = JsonData.WebNode(
                                    sessions.AgentMetadataSnapshot[agentId]?["rules"]?.DeepClone()
                                        ?? new JsonArray()
                                ),
                                ["defaultNode"] = JsonData.WebNode(
                                    sessions.AgentMetadataSnapshot[agentId]?["defaultNode"]?.DeepClone()
                                ),
                                ["defaultCwd"] = JsonData.WebNode(
                                    sessions.AgentMetadataSnapshot[agentId]?["defaultCwd"]?.DeepClone()
                                ),
                                ["inheritable"] = sessions.AgentInheritable(agentId),
                            },
                        }
                    );
                }
                catch (AgentRulesChangedException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message, ["code"] = "AGENT_RULES_CHANGED" },
                        statusCode: 409
                    );
                }
                catch (Exception error)
                    when (error
                            is InvalidDataException
                                or IOException
                                or JsonException
                                or InvalidOperationException
                    )
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapGet(
            "/api/sessions",
            async (HttpContext context) =>
            {
                var scoped = WebUiAccess.Request(context);
                if (scoped is null && context.Request.Query.ContainsKey("limit"))
                    return await ListResult(async () =>
                    {
                        var limit = SessionListQueries.Limit(Query(context.Request.Query, "limit"), 50, 100);
                        var page = await new SessionListQueries(runtime).PageAsync("flat-time", limit);
                        return new JsonObject { ["sessions"] = page["sessions"]?.DeepClone() };
                    });
                var rows = scoped is null
                    ? await runtime.ListSessionsAsync()
                    : await runtime.ProjectionsAsync(await runtime.Catalog.QueryAsync(scoped.VisibleIds));
                if (scoped is not null)
                    rows = await runtime.Catalog.QueryAsync(() =>
                    {
                        scoped.Require();
                        return rows.Where(row => scoped.Allows(SessionCatalog.Text(row["id"])!))
                                    .Select(row => new JsonObject
                                    {
                                        ["id"] = row["id"]?.DeepClone(),
                                        ["displayName"] = row["displayName"]?.DeepClone(),
                                        ["busy"] = row["busy"]?.DeepClone(),
                                    })
                                    .ToArray();
                    });
                return HttpRequestTrace.Json(Results.Ok(new JsonObject { ["sessions"] = JsonData.WebNode(rows) }));
            }
        );
        app.MapPost(
            "/api/sessions",
            async (HttpRequest request) =>
            {
                string? parentId = null;
                try
                {
                    var body = await ReadOptionalObjectAsync(request, "Session creation must be an object.");
                    SessionOwner hosted;
                    if (WebUiAccess.Request(request) is { } member)
                    {
                        var agent = SessionWait.Text(body?["agentId"]) ?? "main";
                        if (SessionWait.Text(body?["parentSessionId"]) is { } requestedParent)
                            parentId = member.Bind(requestedParent);
                        if (body?.Any(item => item.Key is not ("agentId" or "parentSessionId") || SessionWait.Text(item.Value) is null) == true)
                            return Results.StatusCode(403);
                        hosted = await CreateMemberSessionAsync(member, agent, parentId);
                    }
                    else if (body is null || body.Count == 0)
                        hosted = await sessions.CreateAsync();
                    else
                    {
                        if (
                            body.Any(item =>
                                item.Key
                                    is not (
                                        "agentId"
                                        or "sessionId"
                                        or "runtime"
                                        or "parentSessionId"
                                        or "cwd"
                                    )
                            )
                            || body.ContainsKey("cwd")
                                && (
                                    body["cwd"] is not JsonValue cwdValue
                                    || !cwdValue.TryGetValue<string>(out _)
                                )
                            || body.ContainsKey("parentSessionId")
                                && (
                                    body["parentSessionId"] is not JsonValue parentValue
                                    || !parentValue.TryGetValue<string>(out _)
                                )
                            || body.ContainsKey("agentId")
                                && (
                                    body["agentId"] is not JsonValue agent
                                    || !agent.TryGetValue<string>(out _)
                                )
                            || body.ContainsKey("sessionId")
                                && (
                                    body["sessionId"] is not JsonValue named
                                    || !named.TryGetValue<string>(out _)
                                )
                        )
                            throw new InvalidDataException("Invalid Session creation fields.");
                        var agentName = body["agentId"]?.GetValue<string>()?.Trim();
                        if (string.IsNullOrEmpty(agentName))
                            agentName = "main";
                        var requested = body["sessionId"]?.GetValue<string>();
                        var runtimeSelection = ExternalRuntimeState.ValidateSelection(
                            body["runtime"],
                            body.ContainsKey("runtime")
                        );
                        var requestedParent = body["parentSessionId"]?.GetValue<string>()?.Trim();
                        if (!string.IsNullOrEmpty(requestedParent))
                        {
                            var resolution = await runtime.Catalog.QueryAsync(() => runtime.Catalog.Resolve(requestedParent));
                            parentId = SessionCatalog.Text(resolution["sessionId"]);
                            if (SessionCatalog.Text(resolution["kind"]) == "ambiguous")
                                throw new InvalidDataException("Parent Session ID is ambiguous.");
                            if (parentId is null)
                                return Results.NotFound(
                                    new JsonObject { ["error"] = "Parent Session not found" }
                                );
                        }
                        // A chosen working directory is part of the Session from its creation, so
                        // its opening rows and first request already name it.
                        var cwd = SessionCreationDefaults.InitialCwd(SessionWait.Text(body["cwd"]));
                        hosted =
                            parentId is not null
                                ? await sessions.CreateUserChildAsync(
                                    agentName,
                                    string.IsNullOrEmpty(requested) ? null : requested,
                                    parentId,
                                    runtimeSelection,
                                    initialCwd: cwd
                                )
                            : agentName == "main"
                            && string.IsNullOrEmpty(requested)
                            && runtimeSelection == "foxwarm"
                            && cwd is null
                                ? await sessions.CreateAsync()
                            : await sessions.CreateNamedAsync(
                                agentName,
                                string.IsNullOrEmpty(requested) ? null : requested,
                                null,
                                null,
                                runtime: runtimeSelection,
                                initialCwd: cwd
                            );
                    }
                    return Created(hosted.Id);
                }
                catch (CommittedSessionCreationException error) when (error.SessionId is { } id && error.InnerException is Foxwarm.Limits.TenantLimitException { Limit: "hotOwnerBytes" })
                {
                    return Created(id);
                }
                catch (WebUiAccessException) { throw; }
                catch (CommittedSessionCreationException error)
                {
                    return CommittedCreationConflict(error);
                }
                catch (InvalidDataException error)
                    when (error.Message.Contains("already reserved", StringComparison.Ordinal))
                {
                    return Results.Conflict(new JsonObject { ["error"] = error.Message });
                }
                catch (AgentFrozenException error)
                {
                    return FrozenConflict(error);
                }
                catch (Exception error)
                    when (error
                            is InvalidDataException
                                or JsonException
                                or InvalidOperationException
                    )
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                catch (Exception error)
                {
                    return Results.Problem(error.Message, statusCode: 500);
                }
                IResult Created(string id)
                {
                    return Results.Ok(
                        JsonData.WebNode(
                            parentId is null
                                ? new JsonObject { ["success"] = true, ["sessionId"] = id }
                                : new JsonObject
                                {
                                    ["success"] = true,
                                    ["sessionId"] = id,
                                    ["parentSessionId"] = parentId,
                                }
                        )
                    );
                }
            }
        );
        app.MapPost(
            "/api/sessions/{id}/children",
            async (string id, HttpRequest request) =>
            {
                var parent = await FindRouteAsync(request, id);
                if (parent is null)
                    return Results.NotFound(
                        new JsonObject { ["error"] = "Parent Session not found" }
                    );
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Child creation must be an object.");
                    if (WebUiAccess.Request(request) is { } member)
                    {
                        if (body.Any(item => item.Key != "agentName" || SessionWait.Text(item.Value) is null))
                            return Results.StatusCode(403);
                        var created = await CreateMemberSessionAsync(member, SessionWait.Text(body["agentName"]) ?? parent.Agent, parent.Id);
                        return Results.Ok(new { success = true, sessionId = created.Id, parentSessionId = parent.Id, delivered = false });
                    }
                    if (
                        body.Any(item =>
                            item.Key
                                is not (
                                    "suffix"
                                    or "agentName"
                                    or "displayName"
                                    or "message"
                                    or "runtime"
                                    or "forceModel"
                                )
                        )
                        || body["suffix"] is not JsonValue suffixValue
                        || !suffixValue.TryGetValue<string>(out var suffix)
                        || new[] { "agentName", "displayName", "message" }.Any(key =>
                            body.ContainsKey(key)
                            && (body[key] is not JsonValue item || !item.TryGetValue<string>(out _))
                        )
                        || body.ContainsKey("forceModel") && body["forceModel"] is not JsonObject
                    )
                        throw new InvalidDataException("Invalid child creation fields.");
                    using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                    if (use is null)
                        return Results.NotFound(new JsonObject { ["error"] = "Parent Session not found" });
                    parent = use.Owner;
                    var (child, delivered) = await sessions.CreateChildAsync(
                        parent,
                        suffix,
                        body["agentName"]?.GetValue<string>(),
                        body["displayName"]?.GetValue<string>(),
                        body["message"]?.GetValue<string>(),
                        body["forceModel"] as JsonObject,
                        userInitiated: true,
                        runtime: ExternalRuntimeState.ValidateSelection(
                            body["runtime"],
                            body.ContainsKey("runtime")
                        )
                    );
                    return Results.Ok(
                        new JsonObject
                        {
                            ["success"] = true,
                            ["sessionId"] = child.Id,
                            ["parentSessionId"] = parent.Id,
                            ["delivered"] = delivered,
                        }
                    );
                }
                catch (WebUiAccessException) { throw; }
                catch (CommittedSessionCreationException error)
                {
                    return CommittedCreationConflict(error);
                }
                catch (AgentFrozenException error)
                {
                    return FrozenConflict(error);
                }
                catch (Exception error)
                    when (error
                            is InvalidDataException
                                or JsonException
                                or InvalidOperationException
                    )
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapPost(
            "/api/sessions/{id}/refresh-memory",
            async (string id, HttpRequest request) =>
            {
                using var use = await UseRouteOwnerAsync(request, id, admitMutation: true);
                var session = use?.Owner;
                if (session is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                if (!sessions.Accepting)
                    return Results.StatusCode(503);
                try
                {
                    var model = await sessions.RefreshSnapshotAsync(session);
                    return Results.Ok(
                        new JsonObject
                        {
                            ["success"] = true,
                            ["sessionId"] = session.Id,
                            ["concreteModelId"] = model,
                        }
                    );
                }
                catch (Exception error)
                {
                    return Results.Problem(error.Message, statusCode: 500);
                }
            }
        );
    }

    // The WebUI has no cron parser, so it learns here that a template's timer would be refused.
    private static string? InvalidTemplateCron(string? template)
    {
        try
        {
            if (template is null || (JsonNode.Parse(template) as JsonObject)?["timer"]?["cron"] is not JsonValue value
                || !value.TryGetValue<string>(out var cron))
                return null;
            try
            {
                _ = new Timers.CronSchedule(cron, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()).Next();
                return null;
            }
            catch (InvalidDataException)
            {
                return cron;
            }
        }
        catch (Exception error) when (error is System.Text.Json.JsonException or InvalidOperationException)
        {
            // The WebUI reports a file it can't read.
            return null;
        }
    }

    private static IResult CommittedCreationConflict(CommittedSessionCreationException error) =>
        Results.Json(
            new JsonObject
            {
                ["error"] = error.Message,
                ["sessionId"] = error.SessionId,
                ["committed"] = true,
                ["initialDeliveryCommitted"] = error.InitialDeliveryCommitted,
            },
            statusCode: 409
        );
}
