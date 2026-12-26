using System.Collections.Immutable;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Foxwarm;

internal sealed record AccessIdentity(
    string Token,
    ImmutableArray<string> Sessions,
    bool WebUi,
    bool Mcp,
    WebhookSurface? Webhook = null,
    AcpSurface? Acp = null,
    string Role = "guest",
    IReadOnlyList<string>? Agents = null
);

internal sealed record AcpSurface(string GrantId, ImmutableHashSet<string> Agents,
    bool ModelSelection = false, bool Usage = false, string? Device = null);

internal enum WebhookVerification
{
    GitHub,
    Header,
    Bearer,
}

internal enum WebhookAction
{
    Message,
    ToolScript,
}

// An entry capability only: a verified delivery reaches one fixed Session and grants no tool authority.
internal sealed record WebhookSurface(
    string Session,
    WebhookVerification Verify,
    string? Header,
    ImmutableArray<string> Events,
    WebhookAction Action = WebhookAction.Message,
    JsonObject? Script = null,
    bool Wake = true
)
{
    internal bool SameAs(WebhookSurface other) =>
        Session == other.Session
        && Verify == other.Verify
        && string.Equals(Header, other.Header, StringComparison.OrdinalIgnoreCase)
        && Events.SequenceEqual(other.Events, StringComparer.Ordinal)
        && Action == other.Action
        && Wake == other.Wake
        && JsonNode.DeepEquals(Script, other.Script);
}

internal sealed record AccessChange(
    ImmutableDictionary<string, AccessIdentity> Previous,
    ImmutableDictionary<string, AccessIdentity> Current,
    IReadOnlySet<string> WebUi
);

// Main owns one normalized snapshot. Captured browser authority is checked against live values,
// not reference equality: edits to another surface must not reset an existing browser.
internal sealed class AccessConfiguration
{
    private ImmutableDictionary<string, AccessIdentity> snapshot;
    private Func<string, bool>? reservedVerifier;
    private string reservedToken = "";
    internal ImmutableDictionary<string, AccessIdentity> Snapshot => Volatile.Read(ref snapshot);
    internal event Func<AccessChange, Task>? Changed;
    internal bool McpRuntimeAvailable { get; set; }
    internal bool WebhookRuntimeAvailable { get; set; }
    internal bool AcpRuntimeAvailable { get; set; }
    internal string ReservedInstanceToken => Volatile.Read(ref reservedToken);

    internal AccessConfiguration(JsonObject app) =>
        snapshot = Normalize(app["access"], app.ContainsKey("access"));

    internal static ImmutableDictionary<string, AccessIdentity> Normalize(
        JsonNode? value,
        bool present = true
    )
    {
        var result = ImmutableDictionary.CreateBuilder<string, AccessIdentity>(
            StringComparer.Ordinal
        );
        if (!present)
            return result.ToImmutable();
        if (value is not JsonObject access)
            throw new InvalidDataException("access must be a YAML object.");
        Keys(access, "access", "identities");
        if (access["identities"] is null)
            return result.ToImmutable();
        if (access["identities"] is not JsonObject identities)
            throw new InvalidDataException("access.identities must be a YAML object.");
        if (identities.Count > 64)
            throw new InvalidDataException("access.identities exceeds 64 entries.");
        var tokens = new HashSet<string>(StringComparer.Ordinal);
        var grants = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (id, raw) in identities)
        {
            if (!Regex.IsMatch(id, "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"))
                throw new InvalidDataException("access identity ID is invalid.");
            if (raw is not JsonObject identity)
                throw new InvalidDataException(
                    "access identity must contain only token and surfaces."
                );
            Keys(identity, "access identity", "token", "surfaces");
            var token = Text(identity["token"]);
            if (
                token is null
                || Encoding.UTF8.GetByteCount(token) > 4096
                || !Regex.IsMatch(token, "^[A-Za-z0-9._~+/-]+={0,2}$")
            )
                throw new InvalidDataException(
                    "access identity token must be a non-empty bounded Bearer token string."
                );
            if (!tokens.Add(token))
                throw new InvalidDataException("access identities must use distinct tokens.");
            if (identity["surfaces"] is not JsonObject surfaces)
                throw new InvalidDataException("access identity surfaces must be a YAML object.");
            Keys(surfaces, "access identity surfaces", "webui", "mcp", "webhook", "acp");
            if (surfaces.Count == 0)
                throw new InvalidDataException("access identity must enable at least one surface.");
            WebhookSurface? webhook = null;
            AcpSurface? acp = null;
            if (surfaces.ContainsKey("acp"))
            {
                if (surfaces.Count != 1 || surfaces["acp"] is not JsonObject editor)
                    throw new InvalidDataException("ACP requires its own access identity.");
                Keys(editor, "access identity surfaces.acp", "grantId", "agents", "modelSelection", "usage", "device");
                static bool Valid(string? name) =>
                    name is not null && Regex.IsMatch(name, @"^[A-Za-z0-9_-]{1,128}\z");
                if (Text(editor["grantId"]) is not { } grant || !Valid(grant) || !grants.Add(grant))
                    throw new InvalidDataException("ACP requires a distinct grantId.");
                if (editor["agents"] is not JsonArray allowed || allowed.Count is < 1 or > 256)
                    throw new InvalidDataException("ACP requires an explicit list of Agents.");
                var agents = ImmutableHashSet.CreateBuilder<string>(StringComparer.Ordinal);
                foreach (var item in allowed)
                    if (Text(item) is not { } name || !Valid(name) || !agents.Add(name))
                        throw new InvalidDataException("ACP requires distinct, exact Agent IDs.");
                bool Flag(string key) => !editor.ContainsKey(key) ? false
                    : editor[key] is JsonValue flag && flag.TryGetValue<bool>(out var enabled) ? enabled
                    : throw new InvalidDataException("ACP permissions must be boolean.");
                var device = Text(editor["device"]);
                if (editor.ContainsKey("device") && (device is null || !ValidDevice(device)))
                    throw new InvalidDataException("Invalid editor device name.");
                acp = new(grant, agents.ToImmutable(), Flag("modelSelection"), Flag("usage"), device);
            }
            if (surfaces.ContainsKey("webhook"))
            {
                // The secret is shared with a third party, so it must not also open WebUI or MCP.
                if (surfaces.Count != 1)
                    throw new InvalidDataException(
                        "access identity surfaces.webhook cannot be combined with other surfaces."
                    );
                webhook = Webhook(surfaces["webhook"]);
            }
            var sessions = ImmutableArray<string>.Empty;
            var role = "guest";
            ImmutableArray<string> work = [];
            if (surfaces.ContainsKey("webui"))
            {
                if (surfaces["webui"] is not JsonObject webui)
                    throw new InvalidDataException(
                        "access identity surfaces.webui must be an object."
                    );
                role = webui.ContainsKey("role") ? Text(webui["role"]) : "guest";
                if (role == "member")
                {
                    Keys(webui, "access identity surfaces.webui", "role", "agents", "sessions");
                    work = WorkAgents(webui["agents"]);
                    if (work.Length == 0)
                        throw new InvalidDataException("Member access requires at least one Agent.");
                }
                else if (role == "guest")
                    Keys(webui, "access identity surfaces.webui", "role", "sessions");
                else
                    throw new InvalidDataException("Invalid WebUI role.");
                if (role == "guest" || webui.ContainsKey("sessions") && webui["sessions"] is not JsonArray { Count: 0 })
                    sessions = SessionBindings(webui["sessions"]);
            }
            if (
                surfaces.ContainsKey("mcp")
                && (surfaces["mcp"] is not JsonObject mcp || mcp.Count != 0)
            )
                throw new InvalidDataException(
                    "access identity surfaces.mcp must be an empty object."
                );
            result[id] = new(
                token,
                sessions,
                surfaces.ContainsKey("webui"),
                surfaces.ContainsKey("mcp"),
                webhook,
                acp,
                role,
                work
            );
        }
        return result.ToImmutable();
    }

    internal static ImmutableArray<string> WorkAgents(JsonNode? value)
    {
        if (value is not JsonArray { Count: <= 256 } list)
            throw new InvalidDataException("WebUI work access requires a list of Agents.");
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in list)
            if (Text(item) is not { } name || !Sessions.AgentCatalog.IsValidName(name) || !names.Add(name))
                throw new InvalidDataException("WebUI work access requires distinct, exact Agent IDs.");
        return [.. names];
    }

    private static readonly string[] ReservedWebhookHeaders =
    [
        "authorization",
        "proxy-authorization",
        "cookie",
        "host",
        "content-type",
        "content-length",
        "transfer-encoding",
    ];

    private static WebhookSurface Webhook(JsonNode? value)
    {
        if (value is not JsonObject hook)
            throw new InvalidDataException(
                "access identity surfaces.webhook must be a YAML object."
            );
        Keys(
            hook,
            "access identity surfaces.webhook",
            "session",
            "verify",
            "events",
            "action",
            "script",
            "wake"
        );
        var session = Text(hook["session"]);
        if (string.IsNullOrWhiteSpace(session) || session.Length > 512 || session.Contains('*'))
            throw new InvalidDataException(
                "access identity webhook.session must be one Session ID."
            );
        WebhookVerification verify;
        string? header = null;
        switch (hook["verify"])
        {
            case JsonValue scalar when Text(scalar) == "github":
                verify = WebhookVerification.GitHub;
                break;
            case JsonValue scalar when Text(scalar) == "bearer":
                verify = WebhookVerification.Bearer;
                break;
            case JsonObject named:
                Keys(named, "access identity webhook.verify", "header");
                header = Text(named["header"]);
                if (
                    header is null
                    || !Regex.IsMatch(header, "^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$")
                    || ReservedWebhookHeaders.Contains(header, StringComparer.OrdinalIgnoreCase)
                )
                    throw new InvalidDataException(
                        "access identity webhook.verify.header must name a non-reserved HTTP header."
                    );
                verify = WebhookVerification.Header;
                break;
            default:
                throw new InvalidDataException(
                    "access identity webhook.verify must be github, bearer, or {header: <name>}."
                );
        }
        var events = ImmutableArray<string>.Empty;
        if (hook.ContainsKey("events"))
        {
            if (verify != WebhookVerification.GitHub)
                throw new InvalidDataException(
                    "access identity webhook.events requires verify: github."
                );
            if (hook["events"] is not JsonArray list || list.Count is < 1 or > 64)
                throw new InvalidDataException(
                    "access identity webhook.events must be a non-empty array of event names."
                );
            var names = new List<string>();
            foreach (var item in list)
            {
                var name = Text(item);
                if (name is null || !WebhookEventName(name))
                    throw new InvalidDataException(
                        "access identity webhook.events contains an invalid event name."
                    );
                if (names.Contains(name, StringComparer.Ordinal))
                    throw new InvalidDataException(
                        "access identity webhook.events must contain distinct event names."
                    );
                names.Add(name);
            }
            events = names.ToImmutableArray();
        }
        var action = Text(hook["action"]) switch
        {
            null when !hook.ContainsKey("action") => WebhookAction.Message,
            "message" => WebhookAction.Message,
            "toolscript" => WebhookAction.ToolScript,
            _ => throw new InvalidDataException(
                "access identity webhook.action must be message or toolscript."
            ),
        };
        JsonObject? script = null;
        if (action == WebhookAction.ToolScript)
            script = WebhookScript(hook["script"]);
        else if (hook.ContainsKey("script"))
            throw new InvalidDataException(
                "access identity webhook.script requires action: toolscript."
            );
        var wake = true;
        if (hook.ContainsKey("wake"))
        {
            if (action != WebhookAction.Message)
                throw new InvalidDataException(
                    "access identity webhook.wake requires action: message."
                );
            if (hook["wake"] is not JsonValue flag || !flag.TryGetValue<bool>(out wake))
                throw new InvalidDataException(
                    "access identity webhook.wake must be true or false."
                );
        }
        return new(session, verify, header, events, action, script, wake);
    }

    // The same specification as a ToolScript timer, always run in the foreground so one
    // identity's handlers stay serialized. `args.webhook` carries the delivery.
    private static JsonObject WebhookScript(JsonNode? value)
    {
        if (value is not JsonObject script)
            throw new InvalidDataException(
                "access identity webhook.script must be a ToolScript specification."
            );
        Keys(
            script,
            "access identity webhook.script",
            "code",
            "filePath",
            "node",
            "args",
            "timeoutSecs"
        );
        if (script["args"] is JsonObject args && args.ContainsKey("webhook"))
            throw new InvalidDataException(
                "access identity webhook.script.args.webhook is reserved for the delivery."
            );
        try
        {
            return Foxwarm.ToolScript.MainToolScript.NormalizeStartArgs(
                (JsonObject)script.DeepClone()
            );
        }
        catch (InvalidDataException error)
        {
            throw new InvalidDataException("access identity webhook.script: " + error.Message);
        }
    }

    internal static bool WebhookEventName(string name) =>
        Regex.IsMatch(name, "^[A-Za-z0-9_.:-]{1,128}$");

    private static void Keys(JsonObject value, string name, params string[] keys)
    {
        if (value.Any(pair => !keys.Contains(pair.Key, StringComparer.Ordinal)))
            throw new InvalidDataException(name + " contains an unsupported field.");
    }

    private static string? Text(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    internal static ImmutableArray<string> SessionBindings(JsonNode? node)
    {
        if (node is not JsonArray list || list.Count is < 1 or > 256)
            throw new InvalidDataException(
                "access identity webui.sessions must be a non-empty array of Session IDs."
            );
        var bindings = new List<string>();
        foreach (var item in list)
        {
            var binding = Text(item);
            if (string.IsNullOrWhiteSpace(binding) || binding.Length > 512
                || binding.Contains('*') && ScopeAgent(binding) is null)
                throw new InvalidDataException(
                    "access identity webui.sessions contains an invalid Session ID."
                );
            if (bindings.Contains(binding, StringComparer.Ordinal))
                throw new InvalidDataException(
                    "access identity webui.sessions must contain distinct Session IDs."
                );
            bindings.Add(binding);
        }
        return bindings.ToImmutableArray();
    }

    internal static string? ScopeAgent(string binding) =>
        Regex.Match(binding, "^([A-Za-z0-9_-]+)/\\*$") is { Success: true } match
            ? match.Groups[1].Value
            : null;

    internal static bool Equal(string left, string right) =>
        CryptographicOperations.FixedTimeEquals(
            SHA256.HashData(Encoding.UTF8.GetBytes(left)),
            SHA256.HashData(Encoding.UTF8.GetBytes(right))
        );

    internal void ReserveInstanceToken(string token)
    {
        Validate(Snapshot, token);
        reservedToken = token;
    }

    internal void ReserveInstanceVerifier(Func<string, bool> matches)
    {
        reservedVerifier = matches;
        Validate(Snapshot);
    }

    internal void Validate(ImmutableDictionary<string, AccessIdentity> next)
    {
        if (reservedVerifier is { } matches && next.Values.Any(identity => matches(identity.Token)))
            throw new InvalidDataException("access identity tokens must not reuse the instance superuser token.");
        Validate(next, reservedToken);
    }

    internal static void Validate(ImmutableDictionary<string, AccessIdentity> next, string reserved)
    {
        if (reserved.Length > 0 && next.Values.Any(identity => Equal(identity.Token, reserved)))
            throw new InvalidDataException(
                "access identity tokens must not reuse the instance superuser token."
            );
    }

    internal (string Id, AccessIdentity Identity)? Authenticate(string? token)
    {
        if (string.IsNullOrEmpty(token))
            return null;
        (string, AccessIdentity)? matched = null;
        foreach (var (id, identity) in Snapshot)
            if (identity.WebUi && Equal(token, identity.Token))
                matched = (id, identity);
        return matched;
    }

    internal bool Current(string id, AccessIdentity original) =>
        Snapshot.TryGetValue(id, out var next) && SameWebUi(original, next);

    internal static bool ValidDevice(string device) => device.Length is > 0 and <= 80
        && device.All(c => char.IsLetterOrDigit(c) || c is '-' or '_' or '.' or ' ') && device.Trim().Length > 0;

    internal static bool SameAcp(AccessIdentity? old, AccessIdentity? next) =>
        old?.Acp is { } before && next?.Acp is { } after
        && Equal(old.Token, next.Token) && before.GrantId == after.GrantId
        && before.ModelSelection == after.ModelSelection && before.Usage == after.Usage
        && before.Device == after.Device && before.Agents.SetEquals(after.Agents);

    private static bool SameWebUi(AccessIdentity old, AccessIdentity next) =>
        next.WebUi && old.Token == next.Token && old.Sessions.SequenceEqual(next.Sessions)
        && old.Role == next.Role && (old.Agents ?? []).SequenceEqual(next.Agents ?? []);

    internal async Task ApplyAsync(ImmutableDictionary<string, AccessIdentity> next)
    {
        Validate(next);
        var previous = Snapshot;
        var affected = previous
            .Where(pair =>
                pair.Value.WebUi
                && (!next.TryGetValue(pair.Key, out var current) || !SameWebUi(pair.Value, current))
            )
            .Select(pair => pair.Key)
            .ToHashSet(StringComparer.Ordinal);
        Volatile.Write(ref snapshot, next);
        var change = new AccessChange(previous, next, affected);
        var pending = new List<Task>();
        foreach (var listener in Changed?.GetInvocationList() ?? [])
        {
            try
            {
                pending.Add(((Func<AccessChange, Task>)listener)(change));
            }
            catch (Exception error)
            {
                pending.Add(Task.FromException(error));
            }
        }
        try
        {
            await Task.WhenAll(pending);
        }
        catch
        {
            throw new IOException(
                "Access identities updated, but some affected connections could not be closed."
            );
        }
    }
}
