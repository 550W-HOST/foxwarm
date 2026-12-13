using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// The in-call approval gate: a call that matches an ask rule waits inside its own invocation
// for a decision, its deadline or cancellation, and starts only after an approved decision.
public sealed partial class ToolApprovalGateTests
{
    private const string AskWrite = """
        version: 1
        rules:
          - id: confirm-write
            action: ask
            reason: Writes need a decision.
            tool: {source: node, name: write}
            approval: {approvers: [ops]}
        """;

    private static JsonObject Administrator => new() { ["kind"] = "administrator" };

    private static Task Policy(SessionManager manager, string yaml) =>
        manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes(yaml), CancellationToken.None);

    private static JsonObject[] Approvals(SessionOwner owner) =>
        owner.Entry.WithState(state =>
            SessionApprovals
                .Records(state.Meta)
                .Select(record => (JsonObject)record.DeepClone())
                .ToArray()
        );

    private static async Task<JsonObject[]> PendingAsync(SessionOwner owner, int count = 1)
    {
        for (var attempt = 0; attempt < 400; attempt++)
        {
            var pending = Approvals(owner)
                .Where(record => SessionApprovals.Status(record) == "pending")
                .ToArray();
            if (pending.Length >= count)
                return pending;
            await Task.Delay(25);
        }
        throw new TimeoutException("No pending approval appeared.");
    }

    private static Task<TurnToolExecution> Start(
        ScriptFixture f,
        string id,
        string name,
        JsonObject args,
        CancellationToken token = default
    ) =>
        f.Tools.ExecuteAttributedAsync(
            new JsonObject
            {
                ["id"] = id,
                ["name"] = name,
                ["args"] = args,
            },
            token
        );

    private static JsonObject Write(string file) =>
        new() { ["filePath"] = file, ["content"] = "payload" };

    [Fact]
    public async Task Approved_call_waits_then_runs_once_with_the_note_and_a_recorded_decision()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var call = Start(f, "call-approved", "write", Write("approved.txt"));
        var pending = Assert.Single(await PendingAsync(f.Owner));
        var id = pending["id"]!.GetValue<string>();
        Assert.StartsWith("ap-", id);
        Assert.Equal("turn", pending["origin"]!.GetValue<string>());
        Assert.Equal("call-approved", pending["toolCallId"]!.GetValue<string>());
        Assert.Equal("node", pending["tool"]!["source"]!.GetValue<string>());
        Assert.Equal("write", pending["tool"]!["name"]!.GetValue<string>());
        Assert.Equal("approved.txt", pending["args"]!["filePath"]!.GetValue<string>());
        Assert.Null(pending["argsTruncated"]);
        Assert.Null(pending["expiresAt"]);
        Assert.NotEmpty(pending["facts"]!["paths"]!.AsArray());
        var rule = Assert.Single(pending["rules"]!.AsArray())!;
        Assert.Equal("global", rule["layer"]!.GetValue<string>());
        Assert.Equal("confirm-write", rule["id"]!.GetValue<string>());
        Assert.Equal("Writes need a decision.", rule["reason"]!.GetValue<string>());
        Assert.Equal("ops", pending["approvers"]![0]!.GetValue<string>());
        Assert.False(call.IsCompleted);
        Assert.False(File.Exists(Path.Combine(f.Work, "approved.txt")));

        var decided = await f.Manager.DecideToolApprovalAsync(
            f.Owner,
            id,
            approve: true,
            note: "  Keep it short.  ",
            Administrator
        );
        Assert.Equal("approved", decided["status"]!.GetValue<string>());
        var execution = await call.WaitAsync(TimeSpan.FromSeconds(30));
        var response = execution.Response!.AsObject();
        Assert.Null(response["error"]);
        Assert.Equal("Keep it short.", response["approvalNote"]!.GetValue<string>());
        Assert.Equal("payload", await File.ReadAllTextAsync(Path.Combine(f.Work, "approved.txt")));
        Assert.Equal(id, execution.Approval!["id"]!.GetValue<string>());
        Assert.Equal("approved", execution.Approval["status"]!.GetValue<string>());
        Assert.Equal("administrator", execution.Approval["decidedBy"]!["kind"]!.GetValue<string>());
        Assert.Equal("Keep it short.", execution.Approval["note"]!.GetValue<string>());

        await Assert.ThrowsAsync<ToolApprovalNotPendingException>(() =>
            f.Manager.DecideToolApprovalAsync(f.Owner, id, false, null, Administrator)
        );
        await Assert.ThrowsAsync<KeyNotFoundException>(() =>
            f.Manager.DecideToolApprovalAsync(f.Owner, "ap-missing", true, null, Administrator)
        );
        // A later identical call is a new invocation and asks again.
        var again = Start(f, "call-again", "write", Write("approved.txt"));
        Assert.Single(await PendingAsync(f.Owner));
        Assert.Equal(2, Approvals(f.Owner).Length);
        var second = Approvals(f.Owner)
            .Single(record => SessionApprovals.Status(record) == "pending");
        await f.Manager.DecideToolApprovalAsync(
            f.Owner,
            second["id"]!.GetValue<string>(),
            false,
            null,
            Administrator
        );
        await again.WaitAsync(TimeSpan.FromSeconds(30));
    }

    [Fact]
    public async Task Rejected_call_never_starts_and_returns_the_note_and_approval_id()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var call = Start(f, "call-rejected", "write", Write("rejected.txt"));
        var id = Assert.Single(await PendingAsync(f.Owner))["id"]!.GetValue<string>();
        await f.Manager.DecideToolApprovalAsync(
            f.Owner,
            id,
            approve: false,
            note: "Use the staging copy instead.",
            new JsonObject { ["kind"] = "identity", ["id"] = "ops" }
        );
        var execution = await call.WaitAsync(TimeSpan.FromSeconds(30));
        var response = execution.Response!.AsObject();
        Assert.Equal("tool_approval_rejected", response.FailureCode()!);
        Assert.Equal(
            "An approver rejected this tool call. It was not executed. Don't repeat it unchanged; follow the approver's note if there is one.",
            response.FailureMessage()!
        );
        Assert.Equal(
            "Use the staging copy instead.",
            response["note"]!.GetValue<string>()
        );
        Assert.Equal(id, response["approvalId"]!.GetValue<string>());
        Assert.Null(response["approvalNote"]);
        Assert.Equal("rejected", execution.Approval!["status"]!.GetValue<string>());
        Assert.Equal("ops", execution.Approval["decidedBy"]!["id"]!.GetValue<string>());
        Assert.False(File.Exists(Path.Combine(f.Work, "rejected.txt")));
    }

    [Fact]
    public async Task Approval_does_not_override_a_deny_installed_while_the_call_waited()
    {
        await using var f = await ScriptFixture.Create();
        await Policy(f.Manager, AskWrite);
        var call = Start(f, "call-policy", "write", Write("policy.txt"));
        var id = Assert.Single(await PendingAsync(f.Owner))["id"]!.GetValue<string>();
        await Policy(
            f.Manager,
            "version: 1\nrules: [{action: deny, tool: {source: node, name: write}}]"
        );
        await f.Manager.DecideToolApprovalAsync(f.Owner, id, true, null, Administrator);
        var result = await call.WaitAsync(TimeSpan.FromSeconds(30));
        var response = result.Response!.AsObject();
        Assert.Equal("tool_authorization_denied", response.FailureCode()!);
        Assert.False(File.Exists(Path.Combine(f.Work, "policy.txt")));
        // The record says what happened: approved, then not run.
        var record = Assert.Single(Approvals(f.Owner));
        Assert.Equal("cancelled", record["status"]!.GetValue<string>());
        Assert.Equal("notStarted", record["decidedBy"]!["reason"]!.GetValue<string>());
        Assert.Equal("administrator", record["approvedBy"]!["kind"]!.GetValue<string>());
        Assert.Equal("cancelled", result.Approval!["status"]!.GetValue<string>());
        Assert.Equal("administrator", result.Approval!["approvedBy"]!["kind"]!.GetValue<string>());
    }
}
