using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class WebUiDefaultCwdTests
{
    [Fact]
    public Task A_Session_without_a_cwd_reports_where_it_works_and_keeps_none() =>
        WebUiSendDeliveryTests.WithChat(async (manager, chat, admin, alice) =>
        {
            var answer = await admin.GetFromJsonAsync<JsonObject>("/api/sessions/chat/default-cwd");
            Assert.Equal("master", SessionWait.Text(answer!["nodeId"]));
            Assert.Equal(manager.AgentDirectory("main"), SessionWait.Text(answer["cwd"]));
            Assert.Null(SessionWait.Text(chat.Entry.Snapshot().AuthorityEnvelope["cwd"]));
            using var denied = await alice.GetAsync("/api/sessions/chat/default-cwd");
            Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        });
}
