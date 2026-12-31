using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// A WebUI message that also goes to the Sessions ticked in the composer, through the real HTTP host.
[Trait("Backend", "neutral")]
public sealed class WebUiNotifiedSessionsTests
{
    private const string Message = "/api/sessions/chat/message";

    private static async Task<SessionOwner> Target(SessionManager manager, string name)
    {
        var owner = await manager.CreateNamedAsync("main", name, null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        return owner;
    }

    private static string Text(SessionOwner owner) => $"看看 <ref session=\"{owner.Id}\" notify=\"true\">Helper</ref> 这里";

    private static string NewId() => $"{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{Guid.NewGuid():N}";

    private static async Task<(HttpStatusCode Status, JsonObject? Body)> Post(HttpClient client, object body)
    {
        using var response = await client.PostAsJsonAsync(Message, body);
        return (response.StatusCode, await response.Content.ReadFromJsonAsync<JsonObject>());
    }

    // What a turn does with its queued input, without a model request.
    private static Task<IReadOnlyList<JsonObject>> Append(SessionOwner owner) =>
        owner.Entry.SaveLane.CommitCanonicalAppendWithResultAsync(state =>
        {
            var items = state.Queue.ToArray();
            return LocalSessionTurnHost.PrepareCanonicalAppend(
                state, LocalSessionTurnHost.QueuedMessages(state, items, out var update), items, update, false,
                () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            );
        });

    private static bool Pending(SessionOwner owner) =>
        owner.Entry.WithState(state => state.Meta.ContainsKey(NotifiedSessions.Pending));

    private static int Copies(SessionOwner one) => one.Entry.WithState(state =>
        state.Queue.Count(item => item.OpenFields?[NotifiedSessions.Source] is not null)
        + state.History.Snapshot().Count(message => message.ToJson()["__meta"]?[NotifiedSessions.Source] is not null));

    private static async Task Until(Func<bool> done)
    {
        for (var count = 0; !done(); count++)
        {
            Assert.True(count < 500, "Timed out.");
            await Task.Delay(20);
        }
    }

    private static string System(QueueItem item) => item.Parts![0]["system"]!.GetValue<string>();

    [Fact]
    public Task A_copy_leaves_once_the_message_has_its_number_and_keeps_its_sender_and_text() =>
        WebUiSendDeliveryTests.WithChat(async (manager, chat, admin, _) =>
        {
            var one = await Target(manager, "one");
            var two = await Target(manager, "two");
            var body = new { text = Text(one), clientMessageId = NewId(), attempt = 1, notifySessions = new[] { one.Id, two.Id, one.Id } };
            Assert.Equal(HttpStatusCode.Accepted, (await Post(admin, body)).Status);
            Assert.Empty(one.Entry.Snapshot().Queue);

            var row = Assert.Single(await Append(chat));
            var seq = row["__meta"]!["seq"]!.GetValue<long>();
            Assert.Equal([one.Id, two.Id], SessionWait.Strings(row["__meta"]![NotifiedSessions.Targets]));
            Assert.Contains($"hint=\"direct user message via channel. {NotifiedSessions.SourceNote}\"", row.ToJsonString(new() { Encoder = JsonText.Encoder }).Replace("\\\"", "\""));
            await Until(() => !Pending(chat));

            foreach (var target in new[] { one, two })
            {
                var item = Assert.Single(target.Entry.Snapshot().Queue);
                Assert.Equal(QueueItemType.User, item.Type);
                Assert.True(item.Trigger);
                Assert.Contains($"replyTargetSessionId=\"{chat.Id}\" replyVia=\"send_to_session\"", System(item));
                Assert.Contains($"The user mentioned you in Session {chat.Id} at msg#{seq}. Read it with ctl history recall.\"", System(item));
                Assert.EndsWith($"\n{Text(one)}\n</foxwarm-message>", System(item));
                var copy = Assert.Single(await Append(target));
                Assert.Equal("administrator", TurnInitiator.FromInput(1, copy)?.Kind);
                Assert.Empty(SessionTurnResult.Viewers([copy]));
            }
            Assert.Single(SessionTurnResult.Viewers([row]));
            Assert.Null(chat.BuildDto()["notifyDeliveries"]);
        });

    [Fact]
    public Task Only_the_field_sends_copies_and_a_withdrawn_message_sends_none() =>
        WebUiSendDeliveryTests.WithChat(async (manager, chat, admin, _) =>
        {
            var one = await Target(manager, "one");
            Assert.Equal(HttpStatusCode.Accepted, (await Post(admin, new { text = Text(one) })).Status);
            var plain = Assert.Single(await Append(chat));
            Assert.DoesNotContain("also delivered", plain.ToJsonString());
            Assert.Null(plain["__meta"]![NotifiedSessions.Targets]);
            Assert.False(Pending(chat));

            var id = NewId();
            Assert.Equal(HttpStatusCode.Accepted,
                (await Post(admin, new { text = Text(one), clientMessageId = id, attempt = 1, delivery = "no-wake", notifySessions = new[] { one.Id } })).Status);
            (await admin.DeleteAsync($"/api/sessions/chat/queue/{id}")).EnsureSuccessStatusCode();
            Assert.Empty(await Append(chat));
            Assert.False(Pending(chat));
            Assert.Empty(one.Entry.Snapshot().Queue);
            Assert.Equal(HttpStatusCode.BadRequest, (await Post(admin, new { text = "/stop", notifySessions = new[] { one.Id } })).Status);
        });

    [Fact]
    public Task A_target_that_cannot_receive_it_refuses_the_whole_message() =>
        WebUiSendDeliveryTests.WithChat(async (manager, chat, admin, alice) =>
        {
            var one = await Target(manager, "one");
            var two = await Target(manager, "two");
            async Task Refused(HttpClient client, string target, string reason)
            {
                var (status, body) = await Post(client, new { text = Text(one), clientMessageId = NewId(), attempt = 1, notifySessions = new[] { one.Id, target } });
                Assert.Equal(HttpStatusCode.Conflict, status);
                Assert.Equal("notify_unavailable", SessionWait.Text(body!["code"]));
                Assert.Equal(reason, SessionWait.Text(body["reason"]));
                Assert.Empty(chat.Entry.Snapshot().Queue);
                Assert.Empty(one.Entry.Snapshot().Queue);
            }
            await Refused(admin, "main/none", "unavailable");
            await Refused(admin, chat.Id, "unavailable");
            // This sender can only open `chat`; the other Sessions look absent.
            await Refused(alice, two.Id, "unavailable");
            await manager.Catalog.ArchiveAsync(two.Id, true);
            await Refused(admin, two.Id, "archived");
        });

    [Fact]
    public Task A_target_archived_after_acceptance_is_reported_where_the_message_was_written() =>
        WebUiSendDeliveryTests.WithChat(async (manager, chat, admin, _) =>
        {
            var one = await Target(manager, "one");
            var two = await Target(manager, "two");
            Assert.Equal(HttpStatusCode.Accepted, (await Post(admin, new { text = Text(one), notifySessions = new[] { one.Id, two.Id } })).Status);
            await manager.Catalog.ArchiveAsync(one.Id, true);
            await Append(chat);
            await Until(() => !Pending(chat));
            Assert.Empty(one.Entry.Snapshot().Queue);
            Assert.Single(two.Entry.Snapshot().Queue);
            var notice = chat.Entry.Snapshot().History[^1].ToJson();
            Assert.False(notice["modelVisible"]!.GetValue<bool>());
            Assert.Equal(one.Id, SessionWait.Text(notice["__meta"]!["notifyFailure"]!["sessionId"]));
            Assert.Equal("archived", SessionWait.Text(notice["__meta"]!["notifyFailure"]!["reason"]));
            Assert.Equal(1, notice["__meta"]!["notifyFailure"]!["seq"]!.GetValue<long>());
        });

    [Fact]
    public async Task A_restart_delivers_what_was_left_and_a_repeated_delivery_does_nothing()
    {
        using var temp = new TempDirectory();
        JsonNode? row = null;
        await WebUiSendDeliveryTests.WithChat(async (manager, chat, admin, _) =>
        {
            var one = await Target(manager, "one");
            await chat.NotifyGate.WaitAsync();
            Assert.Equal(HttpStatusCode.Accepted, (await Post(admin, new { text = Text(one), notifySessions = new[] { one.Id } })).Status);
            await Append(chat);
            row = chat.Entry.Snapshot().Meta[NotifiedSessions.Pending]!.DeepClone();
            var waiting = chat.BuildDto()["notifyDeliveries"]?.ToJsonString();
            var stopped = manager.ShutdownAsync();
            chat.NotifyGate.Release();
            await stopped;
            Assert.Equal("[{\"seq\":1,\"sessions\":[\"one\"]}]", waiting);
            Assert.Empty(one.Entry.Snapshot().Queue);
        }, temp);
        await WebUiSendDeliveryTests.WithChat(async (manager, chat, _, _) =>
        {
            await Until(() => !Pending(chat));
            var one = (await manager.GetExistingAsync("one"))!;
            Assert.Equal(1, Copies(one));
            // The process stopped after the target saved it and before the source noted that; the
            // target was archived meanwhile, which is not a failed delivery.
            await manager.Catalog.ArchiveAsync(one.Id, true);
            chat.Entry.WithState(state => state.Meta[NotifiedSessions.Pending] = row!.DeepClone());
            // An append that records no copies starts none; loading does.
            await chat.Entry.SaveLane.CommitCanonicalAppendAsync(state => LocalSessionTurnHost.PrepareCanonicalAppend(
                state, [SessionNotices.Create("session", "Note", "Note", "")], [], false, false, () => 1));
            await Task.Delay(200);
            Assert.True(Pending(chat));
        }, temp);
        await WebUiSendDeliveryTests.WithChat(async (manager, chat, _, _) =>
        {
            await Until(() => !Pending(chat));
            Assert.Equal(1, Copies((await manager.GetExistingAsync("one"))!));
            Assert.DoesNotContain(chat.Entry.Snapshot().History, message => message.ToJson()["__meta"]?["notifyFailure"] is not null);
        }, temp);
    }
}
