using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebPush
{
    private WebUiAccess access = null!;
    private readonly Lock gate = new();
    private readonly Dictionary<SessionOwner, List<Notice>> pending = [];
    private readonly SemaphoreSlim deliveries = new(4);
    internal Func<TimeSpan, CancellationToken, Task> Delay { get; init; } = Task.Delay;
    private const long Lifetime = 24 * 60 * 60 * 1000;
    private sealed record Notice(SessionAlert Alert)
    {
        internal readonly ConcurrentDictionary<string, byte> Seen = new();
    }

    internal void Connect(WebUiAccess web)
    {
        access = web;
        web.Manager.Alert += Enqueue;
    }

    // Called by the Session owner. Never read storage, wait for a network or enter the
    // hosted admission gate while the owner is publishing a change.
    private void Enqueue(SessionOwner owner, SessionAlert alert)
    {
        lock (gate)
        {
            if (!pending.TryGetValue(owner, out var batch))
            {
                pending[owner] = batch = [];
                _ = Task.Run(() => FlushAsync(owner, batch));
            }
            batch.Add(new(alert));
        }
    }

    private async Task FlushAsync(SessionOwner owner, List<Notice> batch)
    {
        try
        {
            var manager = access.Manager;
            var producers = manager.ScheduledProducers;
            using var admission = producers?.TryEnterProducer();
            if (producers is not null && admission is null) return;
            using var use = manager.TryUseOwner(owner);
            if (use is null || store.Read()?["devices"] is not JsonObject { Count: > 0 } devices) return;
            var last = devices.SelectMany(pair => Targets(pair.Value!))
                .Where(target => Text(target["session"]) == owner.Id)
                .Select(target => (long)target["time"]!).DefaultIfEmpty().Max();
            await Delay(TimeSpan.FromMilliseconds(Math.Clamp(last + 30000 - Now, 5000, 30000)), stopping);
            Notice[] notices;
            lock (gate)
            {
                pending.Remove(owner);
                notices = batch.ToArray();
                sending[owner] = notices;
            }
            try
            {
                await Parallel.ForEachAsync(devices.Select(pair => pair.Key), new ParallelOptions
                {
                    CancellationToken = stopping, MaxDegreeOfParallelism = 4,
                }, async (id, token) =>
                {
                    await deliveries.WaitAsync(token);
                    try { await DispatchAsync(owner, notices, id, token); }
                    catch (Exception) { /* Skip this device, including when access cannot be checked. */ }
                    finally { deliveries.Release(); }
                });
            }
            finally { lock (gate) if (sending.GetValueOrDefault(owner) == notices) sending.Remove(owner); }
        }
        catch (Exception) { /* A retiring runtime or a locked store drops the batch. */ }
        finally { lock (gate) if (pending.GetValueOrDefault(owner) == batch) pending.Remove(owner); }
    }

    private readonly Dictionary<SessionOwner, Notice[]> sending = [];

    private IEnumerable<Notice> Current(SessionOwner owner) =>
        (pending.GetValueOrDefault(owner) ?? []).Concat(sending.GetValueOrDefault(owner) ?? []);

    private IResult Seen(string viewer, JsonObject body)
    {
        if (Text(body["session"]) is not { } session || Text(body["request"]) is not { } request)
            return Results.BadRequest();
        if (access.Manager.FindCanonical(session) is { } owner)
            lock (gate)
                foreach (var notice in Current(owner))
                    if (notice.Alert.Kind != "result" && notice.Alert.Id == request) notice.Seen.TryAdd(viewer, 0);
        return Results.NoContent();
    }

    private bool Covered(JsonObject device, string viewer, JsonObject body)
    {
        if (device["error"] is not null || device["preferences"] is not JsonObject preferences
            || Text(body["session"]) is not { } session) return false;
        if (Text(body["kind"]) == "question") return WantsQuestions(preferences, session);
        if ((bool?)preferences["completion"] != true || Text(body["result"]) is not { } result) return false;
        if (access.Manager.FindCanonical(session) is { } owner)
            lock (gate)
                if (Current(owner).Any(n => n.Alert.Id == result && n.Alert.Viewers?.Contains(viewer) == true)) return true;
        return Targets(device).Any(target => Text(target["session"]) == session && Text(target["result"]) == result);
    }

    private async Task<BrowserPrincipal?> PrincipalAsync(JsonObject device, CancellationToken token)
    {
        var viewer = (string)device["viewer"]!;
        var proof = (string)device["proof"]!;
        if (viewer == "instance" && authentication?.Credential?.Revoked.IsCancellationRequested != true
            && proof == Stamp(instanceKey)) return BrowserPrincipal.Instance;
        if (viewer.StartsWith("identity:", StringComparison.Ordinal))
            return access.PushIdentity(viewer[9..], key => Stamp(key) == proof);
        if (viewer.StartsWith("account:", StringComparison.Ordinal) && authentication is not null)
        {
            var principal = await authentication.PushPrincipalAsync(Convert.FromHexString(proof), token);
            if (principal?.Viewer == viewer) return principal;
        }
        return null;
    }

    private bool Visible(BrowserPrincipal principal, string session) =>
        principal.Administrator || access.Allows(principal.Sessions, session, principal.Agents);

    private static bool Interested(JsonObject preferences, SessionAlert alert, string session, string viewer) =>
        alert.Kind == "result" ? (bool)preferences["completion"]! && alert.Viewers!.Contains(viewer)
            : WantsQuestions(preferences, session);

    private static bool WantsQuestions(JsonObject preferences, string session) =>
        Text(preferences["questions"]) == "all" || Text(preferences["questions"]) == "watched"
            && preferences["watched"]!.AsArray().Any(id => Text(id) == session);

    private static JsonObject? RequestRecord(SessionState state, string kind, string id) => kind == "approval"
        ? SessionApprovals.Find(state.Meta, id) is { } a && SessionApprovals.Status(a) == "pending" ? a : null
        : SessionQuestions.Find(state.Meta, id) is { } q && SessionQuestions.Status(q) == "open" ? q : null;

    private async Task<bool> EligibleAsync(SessionOwner owner, BrowserPrincipal principal, Notice notice, CancellationToken token)
    {
        var (kind, id, _, _) = notice.Alert;
        var viewer = principal.Viewer!;
        if (kind == "result")
        {
            var time = long.Parse(id);
            return !access.Manager.Seen.HasSeen(viewer, owner.Id, time);
        }
        if (notice.Seen.ContainsKey(viewer)) return false;
        if (kind == "approval" && !principal.Administrator)
        {
            if (principal.Kind != "identity" || owner.ApprovalWaiters.Approvers(id) is not { } check
                || !(await check(token)).Contains(principal.Id!)) return false;
        }
        return owner.Entry.WithState(state => RequestRecord(state, kind, id) is { } record
            && (kind == "approval" ? WebUIChannel.MayDecide(principal, record)
                : principal.Administrator || SessionQuestions.DesktopAccess(record) is null));
    }

    private async Task DispatchAsync(SessionOwner owner, Notice[] batch, string id, CancellationToken token)
    {
        if (store.Read()?["devices"]?[id] is not JsonObject device) return;
        var session = owner.Id;
        var viewer = (string)device["viewer"]!;
        var preferences = device["preferences"]!.AsObject();
        var expired = SessionWait.Number(device["expires"]) <= Now;
        if (!expired && !batch.Any(n => Interested(preferences, n.Alert, session, viewer))) return;
        var principal = expired ? null : await PrincipalAsync(device, token);
        if (principal is null)
        {
            store.Change(next => Text(next["devices"]?[id]?["proof"]) == Text(device["proof"]) && next["devices"]!.AsObject().Remove(id));
            return;
        }
        if (!Visible(principal, session)) return;
        var eligible = new List<Notice>();
        foreach (var notice in batch.Where(n => n.Alert.Kind != "result").DistinctBy(n => n.Alert.Id).OrderBy(n => n.Alert.Kind))
            if (Interested(preferences, notice.Alert, session, viewer) && await EligibleAsync(owner, principal, notice, token))
                eligible.Add(notice);
        // Only requests in this batch take precedence. A background turn can advance the
        // list's result cursor without replacing the audience of an already finished reply.
        var result = batch.LastOrDefault(n => n.Alert.Kind == "result" && Interested(preferences, n.Alert, session, viewer));
        if (eligible.Count == 0 && result is not null && await EligibleAsync(owner, principal, result, token))
            eligible.Add(result);
        if (eligible.Count == 0 || access.Manager.FindCanonical(session) != owner) return;
        var alert = eligible[0].Alert;
        var cursor = result is null ? null : owner.Entry.WithState(state => (long?)state.Meta[SessionTurnResult.Field]);
        if (alert.Kind == "result" && (cursor is null || cursor < long.Parse(alert.Id))) return;
        var target = Guid.NewGuid().ToString("N");
        var title = Text(access.Manager.Catalog.Get(session)?["displayName"]);
        var preview = (bool)preferences["preview"]! && (alert.Kind != "result" || cursor.ToString() == alert.Id)
            ? owner.Entry.WithState(state => Preview(state, alert)) : null;
        var payload = Payload(string.IsNullOrWhiteSpace(title) ? session : title, preview,
            Text(preferences["locale"]) == "zh-CN", alert.Kind, eligible.Count, alert.MoreWork);
        payload["tag"] = Stamp(id + ":" + session)[..32];
        payload["target"] = target;
        // The generation-fenced document write claims all combined events before HTTP.
        if (!store.Change(next =>
        {
            if (next["devices"]?[id] is not JsonObject current || Text(current["proof"]) != Text(device["proof"])
                || !JsonNode.DeepEquals(current["preferences"], preferences)) return false;
            var targets = (current["targets"] ??= new JsonObject()).AsObject();
            foreach (var key in targets.Where(p => Now - (long)p.Value!["time"]! > Lifetime).Select(p => p.Key).ToArray())
                targets.Remove(key);
            if (Targets(current).Any(t => Text(t["session"]) == session && t["events"]!.AsArray().Any(e => Text(e) == alert.Id))) return false;
            while (targets.Count >= 64) targets.RemoveAt(0);
            targets[target] = new JsonObject
            {
                ["session"] = session, ["time"] = Now, ["kind"] = alert.Kind, ["id"] = alert.Kind == "result" ? cursor.ToString() : alert.Id,
                ["events"] = new JsonArray(eligible.Select(n => (JsonNode?)n.Alert.Id).ToArray()),
                ["result"] = cursor?.ToString(),
            };
            return true;
        })) return;
        await DeliverAsync(id, device, payload, token);
    }

    private static IEnumerable<JsonObject> Targets(JsonNode device) =>
        (device["targets"] as JsonObject ?? []).Select(p => p.Value!.AsObject());

    internal static string? Preview(SessionState state, SessionAlert alert)
    {
        if (alert.Kind == "result") return SessionReplyExcerpt.FromHistory(state.History);
        var record = RequestRecord(state, alert.Kind, alert.Id);
        if (record is null) return null;
        if (alert.Kind == "approval") return Text(record["tool"]?["name"]);
        return SessionQuestions.DesktopAccess(record) is null && SessionQuestions.SecretNames(record).Length == 0
            ? Text(record["questions"]?[0]?["question"]) : null;
    }

    internal static JsonObject Payload(string name, string? preview, bool zh, string kind, int count, bool moreWork = false)
    {
        var title = count > 1 ? zh ? $"有 {count} 项等你处理" : $"{count} items need your attention"
            : moreWork ? zh ? "有新回复" : "New reply"
            : kind == "result" ? zh ? "工作已完成" : "Work completed"
            : kind == "approval" ? zh ? "等待审批" : "Approval needed" : zh ? "等你回答" : "Question for you";
        var body = Short(name);
        if (!string.IsNullOrWhiteSpace(preview)) body += " · " + Short(preview);
        return new() { ["title"] = title, ["body"] = body };

        static string Short(string value) => string.Concat(value.Split(['\r', '\n'], 2)[0].EnumerateRunes().Take(80));
    }

    private async Task<IResult> ResolveAsync(BrowserPrincipal principal, JsonObject body, CancellationToken token)
    {
        if (Text(body["target"]) is not { Length: 32 } key || store.Read()?["devices"] is not JsonObject devices)
            return Results.NotFound();
        foreach (var (_, device) in devices)
        {
            if (Text(device?["viewer"]) != principal.Viewer || device?["targets"]?[key] is not JsonObject target
                || Now - (long)target["time"]! > Lifetime) continue;
            var session = (string)target["session"]!;
            if (!Visible(principal, session)) return Results.NotFound();
            using var use = await access.Manager.UseExistingAsync(session, token);
            if (use is null || !Visible(principal, use.Owner.Id)) return Results.NotFound();
            var kind = (string)target["kind"]!;
            var id = (string)target["id"]!;
            // A deleted Session's name may have been reused. Never redirect an old request
            // to that name when its event is absent from the current authority.
            if (!use.Owner.Entry.WithState(state => kind switch
            {
                "result" => SessionWait.Number(state.Meta[SessionTurnResult.Field]) == long.Parse(id),
                "approval" => SessionApprovals.Find(state.Meta, id) is not null,
                _ => SessionQuestions.Find(state.Meta, id) is not null,
            })) return Results.NotFound();
            var open = kind != "result" && await EligibleAsync(use.Owner, principal, new(new(kind, id)), token);
            var topic = use.Owner.Id;
            var visited = new HashSet<string>(StringComparer.Ordinal) { topic };
            while (Text(access.Manager.Catalog.Get(topic)?["parentSessionId"]) is { } parent
                && visited.Add(parent) && Visible(principal, parent)) topic = parent;
            return Results.Ok(new JsonObject
            {
                ["session"] = use.Owner.Id, ["topic"] = topic, ["kind"] = kind, ["request"] = open ? id : null,
                ["seen"] = kind == "result" && access.Manager.Seen.HasSeen(principal.Viewer!, use.Owner.Id, long.Parse(id)),
            });
        }
        return Results.NotFound();
    }
}
