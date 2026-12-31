using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using static Foxwarm.AcpWire;

namespace Foxwarm.Sessions;

internal sealed partial class AcpAttachment
{
    // A decided, expired or superseded request loses the RPC callback before any late reply.
    private readonly ConcurrentDictionary<string, string> permissions = new();
    private readonly HashSet<string> approvalCards = new();

    private void CancelInteractions()
    {
        foreach (var rpc in permissions.Values.Concat(forms.Values))
            connection.Forget(rpc);
    }

    private async Task InteractionsAsync()
    {
        var (open, pending) = Owner.Entry.WithState(state => (
            SessionQuestions.Open(state.Meta).Select(q => q.DeepClone().AsObject()).ToArray(),
            SessionApprovals.Pending(state.Meta).Select(q => q.DeepClone().AsObject()).ToArray()
        ));
        foreach (var (approval, rpc) in permissions)
        {
            if (pending.Any(record => Text(record["id"]) == approval) || !permissions.TryRemove(approval, out _))
                continue;
            if (connection.Forget(rpc))
                await SendAsync(new JsonObject
                {
                    ["jsonrpc"] = "2.0", ["method"] = "$/cancel_request", ["params"] = new JsonObject { ["requestId"] = rpc },
                });
            if (approvalCards.Remove(rpc))
            {
                var status = Owner.Entry.WithState(state => Text(SessionApprovals.Find(state.Meta, approval)?["status"]));
                await UpdateAsync(new JsonObject
                {
                    ["sessionUpdate"] = "tool_call_update", ["toolCallId"] = rpc,
                    ["status"] = status == "approved" ? "completed" : "failed",
                });
            }
        }
        foreach (var (question, rpc) in forms)
            if (!open.Any(item => Text(item["id"]) == question) && forms.TryRemove(question, out _) && connection.Forget(rpc))
                await SendAsync(new JsonObject
                {
                    ["jsonrpc"] = "2.0", ["method"] = "$/cancel_request", ["params"] = new JsonObject { ["requestId"] = rpc },
                });
        if (!live && !presenting && !form)
            return;
        foreach (var question in open)
        {
            var id = Required(question, "id");
            if (!questions.Contains(id) && await AskAsync(question))
                questions.Add(id);
        }
        if (!live && !presenting)
            return;
        foreach (var record in pending)
        {
            var id = Required(record, "id");
            if (permissions.ContainsKey(id))
                continue;
            var rpc = "permission-" + Guid.NewGuid().ToString("N");
            permissions[id] = rpc;
            if (!SessionWait.Strings(record["approvers"]).Contains(connection.Identity)
                || Owner.ApprovalWaiters.Approvers(id) is not { } current
                || !(await current(Token)).Contains(connection.Identity)
                || !TryDescribe(record, out var details))
            {
                await MessageAsync(false, "A tool needs approval in WebUI.");
                continue;
            }
            var callId = Text(record["toolCallId"]) ?? "";
            var name = Required(record["tool"]!.AsObject(), "name");
            var standalone = !calls.TryGetValue(callId, out var card);
            var tool = new JsonObject
            {
                ["toolCallId"] = card ?? rpc, ["title"] = standalone ? "Approval: " + name : name, ["kind"] = Kind(name),
                ["status"] = "pending", ["content"] = ToolContent(details),
            };
            if (standalone)
            {
                approvalCards.Add(rpc);
                var update = tool.DeepClone().AsObject();
                update["sessionUpdate"] = "tool_call";
                await UpdateAsync(update);
            }
            connection.Register(rpc, reply => _ = DecideAsync(id, reply));
            if (Token.IsCancellationRequested)
            {
                connection.Forget(rpc);
                return;
            }
            await SendAsync(new JsonObject
            {
                ["jsonrpc"] = "2.0", ["id"] = rpc, ["method"] = "session/request_permission",
                ["params"] = new JsonObject
                {
                    ["sessionId"] = Binding.PublicId, ["toolCall"] = tool,
                    ["options"] = new JsonArray(
                        new JsonObject { ["optionId"] = "allow", ["name"] = "Allow once", ["kind"] = "allow_once" },
                        new JsonObject { ["optionId"] = "reject", ["name"] = "Reject once", ["kind"] = "reject_once" }
                    ),
                },
            });
        }
    }

    private bool TryDescribe(JsonObject record, out string details)
    {
        details = "";
        if (record["args"] is not JsonObject args || record["argsTruncated"] is not null
            || args.ContainsKey("secretEnv") || record["facts"]?["secrets"] is JsonArray { Count: > 0 }
            || record["checks"] is JsonArray checks && checks.Any(check => check?["facts"]?["secrets"] is JsonArray { Count: > 0 })
            || Text(record["tool"]?["name"]) is "add_secret" or "set_config" or "mcp_config")
            return false;
        var facts = new JsonObject { ["stage"] = Text(record["stage"]) ?? "call" };
        foreach (var field in new[] { "tool", "workingDirectory", "args", "facts", "checks" })
            if (record[field] is { } value)
                facts[field] = value.DeepClone();
        if (Text(record["tool"]?["executionNode"]) == Binding.NodeId)
            facts["projectRoot"] = Binding.Cwd;
        if (!JsonNode.DeepEquals(facts, Sessions.RedactActivity(facts, exact)))
            return false;
        details = facts.ToJsonText(indented: true);
        return details.Length <= 12000;
    }

    private async Task DecideAsync(string approval, JsonObject response)
    {
        try
        {
            if (!ValidProjection())
                return;
            var outcome = response["result"]?["outcome"];
            var selection = Text(outcome?["optionId"]);
            if (Text(outcome?["outcome"]) != "selected" || selection is not ("allow" or "reject"))
            {
                await EventAsync("Approval is still pending. Review it in WebUI.");
                return;
            }
            await Sessions.DecideToolApprovalAsync(Owner, approval, selection == "allow", null,
                new JsonObject { ["kind"] = "identity", ["id"] = connection.Identity }, RequireProjection);
        }
        catch (Exception)
        {
            if (!Token.IsCancellationRequested)
                await EventAsync("The approval changed. Check WebUI for its current status.");
        }
    }
}
