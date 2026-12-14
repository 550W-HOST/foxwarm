using System.Text.Json.Nodes;
using Foxwarm.Overview;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// A wait's stated reason reaches the runtime projection, Session rows and Overview rows as one
// bounded line, while the persisted wait keeps it as written.
public sealed class WaitReasonProjectionTests
{
    private static JsonObject Waiting(JsonObject wait) =>
        SessionRuntimeState.Build(
            busy: false,
            stopping: false,
            busyStartedAt: null,
            queueLength: 0,
            wait: wait,
            toolActive: false,
            compacting: false
        );

    private static JsonObject AnySessionWait(string? reason)
    {
        var wait = new JsonObject
        {
            ["id"] = "wait-1",
            ["startedAt"] = 1000,
            ["waitAnySessions"] = new JsonArray("main/peer"),
        };
        if (reason is not null)
            wait["reason"] = reason;
        return wait;
    }

    [Fact]
    public void Runtime_projection_carries_the_reason_as_one_bounded_line()
    {
        var reason = "等待索引\n重建完成，  然后合并结果 " + new string('长', 400);
        var wait = AnySessionWait(reason);
        var waiting = Waiting(wait)["waiting"]!;
        var projected = waiting["reason"]!.GetValue<string>();
        Assert.StartsWith("等待索引 重建完成， 然后合并结果 ", projected);
        Assert.DoesNotContain('\n', projected);
        Assert.True(projected.Length <= 200, $"length {projected.Length}");
        // The persisted record keeps its shape and text.
        Assert.Equal(reason, wait["reason"]!.GetValue<string>());

        var fields = SessionStatus.RuntimeFields(Waiting(wait));
        Assert.Equal("any-session", fields["waitingFor"]!.GetValue<string>());
        Assert.Equal(projected, fields["waitReason"]!.GetValue<string>());
    }

    [Fact]
    public void A_wait_without_a_reason_projects_none()
    {
        Assert.False(Waiting(AnySessionWait(null))["waiting"]!.AsObject().ContainsKey("reason"));
        Assert.False(Waiting(AnySessionWait("  \n "))["waiting"]!.AsObject().ContainsKey("reason"));
        Assert.Null(SessionStatus.RuntimeFields(Waiting(AnySessionWait(null)))["waitReason"]);
    }

    [Fact]
    public void Overview_rows_carry_the_reason_except_for_a_wait_on_a_question()
    {
        JsonObject Row(JsonObject wait) =>
            new()
            {
                ["id"] = "main/waiter",
                ["agent"] = "main",
                ["_runtimeState"] = Waiting(wait),
            };
        var row = OverviewState.Project(Row(AnySessionWait("等待审查结果")))!;
        Assert.Equal("waiting", row["state"]!.GetValue<string>());
        Assert.Equal("等待审查结果", row["waitReason"]!.GetValue<string>());
        Assert.Null(OverviewState.Project(Row(AnySessionWait(null)))!["waitReason"]);

        var question = new JsonObject
        {
            ["id"] = "wait-2",
            ["reason"] = "Release decision",
            ["waitQuestionIds"] = new JsonArray("q-1"),
        };
        Assert.Null(OverviewState.Project(Row(question))!["waitReason"]);
    }
}
