using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm;

/// <summary>One Session-scoped Streamable HTTP server supplied by a trusted in-process channel.</summary>
internal sealed record SessionMcpServer(
    string Name,
    string Url,
    IReadOnlyDictionary<string, string> Headers,
    DateTimeOffset ExpiresAt
);

/// <summary>
/// A Session's complete set of Session-scoped servers. <see cref="GrantKey"/> and
/// <see cref="Revision"/> are opaque to Main: they only decide which later renewal may replace
/// these credentials.
/// </summary>
internal sealed partial record SessionMcpMount(
    string GrantKey,
    long Revision,
    IReadOnlyList<SessionMcpServer> Servers
)
{
    internal const int MaxServers = 4;
    internal const int MaxHeaderBytes = 8 * 1024;

    internal bool Live(DateTimeOffset now) => Servers.Any(server => server.ExpiresAt > now);

    internal SessionMcpServer? Find(string name, DateTimeOffset now) =>
        Servers.FirstOrDefault(server => server.Name == name && server.ExpiresAt > now);

    /// <summary>
    /// Reads <c>[{name, url, headers, expiresAt}]</c>. Throws <see cref="InvalidDataException"/>
    /// for any malformed field; names of the installation's servers are checked separately.
    /// </summary>
    internal static SessionMcpMount Parse(string grantKey, long revision, JsonNode? servers)
    {
        if (servers is not JsonArray rows)
            throw new InvalidDataException("Session MCP servers must be an array.");
        var parsed = new List<SessionMcpServer>();
        foreach (var row in rows)
        {
            if (row is not JsonObject value)
                throw new InvalidDataException("Session MCP server must be an object.");
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (value["headers"] is JsonObject map)
                foreach (var (key, header) in map)
                    headers[key] =
                        header is JsonValue text && text.TryGetValue<string>(out var s)
                            ? s
                            : throw new InvalidDataException("Session MCP header values must be strings.");
            else if (value["headers"] is not null)
                throw new InvalidDataException("Session MCP headers must be an object.");
            var expires = SessionWait.Text(value["expiresAt"]);
            if (
                expires is null
                || !DateTimeOffset.TryParse(
                    expires,
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.AssumeUniversal,
                    out var expiresAt
                )
            )
                throw new InvalidDataException("Session MCP expiresAt must be a timestamp.");
            parsed.Add(
                new(
                    SessionWait.Text(value["name"]) ?? "",
                    SessionWait.Text(value["url"]) ?? "",
                    headers,
                    expiresAt
                )
            );
        }
        var mount = new SessionMcpMount(grantKey, revision, parsed);
        mount.Validate();
        return mount;
    }

    /// <summary>Shape checks that do not depend on the installation.</summary>
    internal void Validate()
    {
        if (string.IsNullOrWhiteSpace(GrantKey) || GrantKey.Length > 256)
            throw new InvalidDataException("Session MCP grant key is invalid.");
        if (Servers.Count > MaxServers)
            throw new InvalidDataException($"A Session can mount at most {MaxServers} MCP servers.");
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var server in Servers)
        {
            if (!NamePattern().IsMatch(server.Name))
                throw new InvalidDataException("Session MCP server name is invalid.");
            if (!names.Add(server.Name))
                throw new InvalidDataException("Session MCP server names must be unique.");
            if (
                !Uri.TryCreate(server.Url, UriKind.Absolute, out var uri)
                || uri.Scheme is not ("http" or "https")
            )
                throw new InvalidDataException("Session MCP server url must be http(s).");
            var bytes = 0;
            foreach (var (key, value) in server.Headers)
            {
                if (!HeaderName().IsMatch(key) || value.Any(c => c is '\r' or '\n' or '\0'))
                    throw new InvalidDataException("Session MCP header is invalid.");
                bytes += Encoding.UTF8.GetByteCount(key) + Encoding.UTF8.GetByteCount(value);
            }
            if (bytes > MaxHeaderBytes)
                throw new InvalidDataException("Session MCP headers are too large.");
        }
    }

    // The configuration a pooled connection compares. Credentials change it, so a renewed or
    // replaced mount never reuses the earlier connection.
    internal static JsonObject Configuration(SessionMcpServer server)
    {
        var headers = new JsonObject();
        foreach (var (key, value) in server.Headers.OrderBy(pair => pair.Key, StringComparer.Ordinal))
            headers[key] = value;
        return new JsonObject
        {
            ["transport"] = "streamable-http",
            ["url"] = server.Url,
            ["headers"] = headers,
            [SessionMcpServers.ConfigurationMarker] = true,
        };
    }

    [GeneratedRegex("^[a-z0-9][a-z0-9_-]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex NamePattern();

    [GeneratedRegex("^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$", RegexOptions.CultureInvariant)]
    private static partial Regex HeaderName();
}

/// <summary>
/// A mount carried by one queued input. It takes effect when that input is canonically
/// appended; until then a renewal for the same grant may replace it. Shared by runtime clones.
/// </summary>
internal sealed class SessionMcpPending(SessionMcpMount mount)
{
    // Read and written under the Session state gate.
    internal SessionMcpMount? Mount { get; set; } = mount;
    internal bool Spent { get; set; }
}

/// <summary>
/// Session-scoped MCP servers. Mounts live only in the owner's in-memory state: they are
/// never persisted, and a restart, identity move or deletion drops them.
/// </summary>
/// <summary>A channel is restoring a Session's mount: new turns wait until it settles or the deadline.</summary>
internal sealed class SessionMcpHold(string grantKey, long deadline)
{
    internal string GrantKey { get; } = grantKey;
    /// <summary><see cref="Environment.TickCount64"/> after which turns start without the mount.</summary>
    internal long Deadline { get; } = deadline;
    internal TaskCompletionSource Ended { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
}

internal sealed class SessionMcpServers
{
    internal const string ConfigurationMarker = "sessionMcp";
    /// <summary>Upper bound of <see cref="Hold"/>, whatever the channel asks for.</summary>
    internal static readonly TimeSpan MaxHold = TimeSpan.FromMinutes(1);
    internal static readonly TimeSpan SecretRetention = TimeSpan.FromHours(24);

    private readonly Func<IEnumerable<string>> installedNames;
    private readonly Func<DateTimeOffset> now;
    private readonly object secretGate = new();
    private readonly Dictionary<string, DateTimeOffset> secrets = new(StringComparer.Ordinal);

    internal SessionMcpServers(Func<IEnumerable<string>> installedNames, Func<DateTimeOffset>? now = null)
    {
        this.installedNames = installedNames;
        this.now = now ?? (() => DateTimeOffset.UtcNow);
    }

    internal DateTimeOffset Now => now();

    /// <summary>Called after header values were added, so the redactor rebuilds.</summary>
    internal Action? SecretsChanged { get; set; }

    /// <summary>
    /// Checks a mount against the installation and registers its header values for masking.
    /// Callers admit it only after this returns.
    /// </summary>
    internal void Admit(SessionMcpMount mount)
    {
        mount.Validate();
        var installed = installedNames().ToHashSet(StringComparer.Ordinal);
        if (mount.Servers.FirstOrDefault(server => installed.Contains(server.Name)) is { } clash)
            throw new InvalidDataException(
                $"Session MCP server \"{clash.Name}\" conflicts with a configured MCP server."
            );
        Remember(mount);
    }

    internal static bool IsSessionConfiguration(JsonObject config) =>
        config[ConfigurationMarker] is JsonValue value
        && value.TryGetValue<bool>(out var flag)
        && flag;

    /// <summary>The connection configuration of a live Session-scoped server, or null.</summary>
    internal JsonObject? Resolve(SessionOwner owner, string server)
    {
        var at = now();
        return owner.Entry.WithState(state => state.SessionMcp?.Find(server, at)) is { } found
            ? SessionMcpMount.Configuration(found)
            : null;
    }

    /// <summary>Names of the owner's live Session-scoped servers.</summary>
    internal IReadOnlyList<string> Names(SessionOwner owner)
    {
        var at = now();
        return owner.Entry.WithState(state =>
            state.SessionMcp?.Servers.Where(server => server.ExpiresAt > at).Select(server => server.Name).ToArray()
            ?? []
        );
    }

    internal SessionMcpMount? Active(SessionOwner owner) =>
        owner.Entry.WithState(state => state.SessionMcp);

    /// <summary>
    /// Replaces the credentials of the active mount or of the newest pending mount when its
    /// grant key matches and the revision is not older. A newer dispatch is never overwritten.
    /// </summary>
    internal bool Renew(SessionOwner owner, SessionMcpMount mount)
    {
        Admit(mount);
        var renewed = owner.Entry.WithState(state =>
        {
            EndHold(state, mount.GrantKey);
            var changed = false;
            if (
                state.SessionMcp is { } active
                && active.GrantKey == mount.GrantKey
                && active.Revision <= mount.Revision
            )
            {
                state.SessionMcp = mount;
                changed = true;
            }
            if (
                NewestPending(state) is { Mount: { } pending } holder
                && pending.GrantKey == mount.GrantKey
                && pending.Revision <= mount.Revision
            )
            {
                holder.Mount = mount;
                changed = true;
            }
            return changed;
        });
        if (renewed)
            Activated(owner);
        return renewed;
    }

    /// <summary>
    /// Activates a mount immediately, only when the Session has no live mount and no input
    /// waiting to mount one. Used after a restart.
    /// </summary>
    internal bool Restore(SessionOwner owner, SessionMcpMount mount)
    {
        Admit(mount);
        var at = now();
        var restored = owner.Entry.WithState(state =>
        {
            EndHold(state, mount.GrantKey);
            if (state.SessionMcp?.Live(at) == true || NewestPending(state) is not null)
                return false;
            state.SessionMcp = mount;
            return true;
        });
        if (restored)
            Activated(owner);
        return restored;
    }

    /// <summary>Drops the active and pending mounts of a grant that is no longer valid.</summary>
    internal bool Clear(SessionOwner owner, string grantKey)
    {
        var cleared = owner.Entry.WithState(state =>
        {
            EndHold(state, grantKey);
            var changed = false;
            if (state.SessionMcp?.GrantKey == grantKey)
            {
                state.SessionMcp = null;
                changed = true;
            }
            foreach (var item in state.Queue)
                if (item.SessionMcp is { Spent: false, Mount: { } pending } holder && pending.GrantKey == grantKey)
                {
                    holder.Mount = null;
                    changed = true;
                }
            return changed;
        });
        if (cleared)
            Activated(owner);
        return cleared;
    }

    /// <summary>Identity move or deletion: the owner keeps no mount.</summary>
    internal static void Drop(SessionOwner owner) =>
        owner.Entry.WithState(state =>
        {
            state.SessionMcp = null;
            EndHold(state, null);
            foreach (var item in state.Queue)
                if (item.SessionMcp is { } holder)
                    holder.Mount = null;
        });

    /// <summary>
    /// Holds the owner's new turns while a channel restores this grant, for at most
    /// <paramref name="limit"/> (capped at <see cref="MaxHold"/>). Refused when the Session has a live mount or input waiting to
    /// mount one; an existing hold of the same grant keeps its deadline. Restore, Renew and Clear
    /// of the grant end it.
    /// </summary>
    internal bool Hold(SessionOwner owner, string grantKey, TimeSpan limit) =>
        owner.Entry.WithState(state =>
        {
            if (Current(state) is { } held && held.GrantKey == grantKey)
                return true;
            if (state.SessionMcp?.Live(now()) == true || NewestPending(state) is not null)
                return false;
            EndHold(state, null);
            state.SessionMcpHold = new SessionMcpHold(
                grantKey,
                Environment.TickCount64
                    + (long)Math.Clamp(limit.TotalMilliseconds, 0, MaxHold.TotalMilliseconds)
            );
            return true;
        });

    /// <summary>The channel gave up restoring: turns start without the mount.</summary>
    internal bool Release(SessionOwner owner, string grantKey) =>
        owner.Entry.WithState(state => EndHold(state, grantKey));

    /// <summary>
    /// Completes when no hold applies: none was placed, it ended or expired, or a live mount or
    /// an input carrying its own mount arrived. Never longer than the hold's deadline.
    /// </summary>
    /// <summary>Ends a hold that a live mount or newly queued mount input has superseded.</summary>
    internal void Recheck(SessionOwner owner) => owner.Entry.WithState(Current);

    internal Task WaitForMountAsync(SessionOwner owner) =>
        owner.Entry.WithState(Current) is null ? Task.CompletedTask : WaitHeldAsync(owner);

    private async Task WaitHeldAsync(SessionOwner owner)
    {
        while (owner.Entry.WithState(Current) is { } hold)
        {
            var remaining = hold.Deadline - Environment.TickCount64;
            if (remaining > 0)
                await Task.WhenAny(hold.Ended.Task, Task.Delay(TimeSpan.FromMilliseconds(remaining)))
                    .ConfigureAwait(false);
        }
    }

    private SessionMcpHold? Current(SessionState state)
    {
        if (state.SessionMcpHold is not { } hold)
            return null;
        if (
            hold.Deadline > Environment.TickCount64
            && state.SessionMcp?.Live(now()) != true
            && NewestPending(state) is null
        )
            return hold;
        EndHold(state, null);
        return null;
    }

    private static bool EndHold(SessionState state, string? grantKey)
    {
        if (state.SessionMcpHold is not { } hold || grantKey is not null && hold.GrantKey != grantKey)
            return false;
        state.SessionMcpHold = null;
        hold.Ended.TrySetResult();
        return true;
    }

    /// <summary>A live, pending or restoring mount keeps the owner resident.</summary>
    internal bool Holds(SessionOwner owner)
    {
        var at = now();
        return owner.Entry.WithState(state =>
            state.SessionMcp?.Live(at) == true || NewestPending(state) is not null || Current(state) is not null
        );
    }

    /// <summary>
    /// Canonical append publication: the last consumed input carrying a mount decides the
    /// Session's mount. Runs under the Session state gate.
    /// </summary>
    internal static void Activate(SessionState live, IReadOnlyList<QueueItem> consumed)
    {
        SessionMcpPending? last = null;
        foreach (var item in consumed)
            if (item.SessionMcp is { Spent: false } holder)
            {
                holder.Spent = true;
                last = holder;
            }
        if (last is null)
            return;
        live.SessionMcp = last.Mount;
        live.SessionMcpActivated?.Invoke();
    }

    private static SessionMcpPending? NewestPending(SessionState state)
    {
        for (var index = state.Queue.Count - 1; index >= 0; index--)
            if (
                state.Queue[index] is { Withdrawn: false, SessionMcp: { Spent: false } holder }
            )
                return holder;
        return null;
    }

    private static void Activated(SessionOwner owner) =>
        owner.Entry.WithState(state => state.SessionMcpActivated)?.Invoke();

    private void Remember(SessionMcpMount mount)
    {
        var at = now();
        var added = false;
        lock (secretGate)
        {
            foreach (var expired in secrets.Where(pair => pair.Value <= at).Select(pair => pair.Key).ToArray())
                secrets.Remove(expired);
            foreach (var server in mount.Servers)
            {
                // Kept for a day after the later of now and the credential's own expiry, so
                // output from a replaced connection is still masked.
                var until = (server.ExpiresAt > at ? server.ExpiresAt : at) + SecretRetention;
                foreach (var value in server.Headers.Values.SelectMany(Values))
                    if (!secrets.TryGetValue(value, out var current) || current < until)
                    {
                        added |= !secrets.ContainsKey(value);
                        secrets[value] = until;
                    }
            }
        }
        if (added)
            SecretsChanged?.Invoke();
    }

    // The whole header value and, for "<scheme> <credential>", the credential alone.
    private static IEnumerable<string> Values(string header)
    {
        var value = header.Trim();
        if (value.Length == 0)
            yield break;
        yield return value;
        var space = value.IndexOf(' ');
        if (space > 0 && value[(space + 1)..].Trim() is { Length: > 0 } credential)
            yield return credential;
    }

    internal IEnumerable<Foxwarm.Secrets.KnownSecret> KnownSecrets()
    {
        var at = now();
        lock (secretGate)
            return secrets
                .Where(pair => pair.Value > at)
                .Select(pair => new Foxwarm.Secrets.KnownSecret("session-mcp", pair.Key))
                .ToArray();
    }
}
