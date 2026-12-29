using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using static Foxwarm.AcpWire;

namespace Foxwarm.Sessions;

internal sealed partial class AcpAttachment
{
    private readonly ConcurrentDictionary<string, string> forms = new();

    private async Task<bool> AskAsync(JsonObject record)
    {
        var secret = SessionQuestions.SecretNames(record).Length > 0;
        var message = secret ? "A question requires a secret. Answer it in WebUI." : SessionQuestions.ChannelText(record);
        if (secret || SessionQuestions.DesktopAccess(record) is not null || !form || !JsonNode.DeepEquals(record, Sessions.RedactActivity(record, exact)))
        {
            if (live || presenting)
                await MessageAsync(false, message);
            else if (notices)
                await EventAsync(message);
            else
                return false;
            return true;
        }
        var id = Required(record, "id");
        var properties = new JsonObject();
        var items = record["questions"]!.AsArray().OfType<JsonObject>().ToArray();
        for (var i = 0; i < items.Length; i++)
        {
            var question = items[i];
            var field = new JsonObject { ["title"] = Text(question["question"]), ["type"] = "string" };
            if (question["options"] is JsonArray options)
            {
                var labels = new JsonArray(options.Select(x => x!["label"]!.DeepClone()).ToArray());
                if (question["multiSelect"]?.GetValue<bool>() == true)
                {
                    field["type"] = "array";
                    field["items"] = new JsonObject { ["type"] = "string", ["enum"] = labels };
                }
                else field["enum"] = labels;
            }
            else field["maxLength"] = SessionQuestions.MaxAnswerTextLength;
            properties[$"q{i}"] = field;
        }
        var rpc = "question-" + Guid.NewGuid().ToString("N");
        forms[id] = rpc;
        connection.Register(rpc, reply => _ = AnswerAsync(id, items, reply));
        if (!ValidProjection())
        {
            connection.Forget(rpc);
            return false;
        }
        await SendAsync(new JsonObject
        {
            ["jsonrpc"] = "2.0", ["id"] = rpc, ["method"] = "elicitation/create",
            ["params"] = new JsonObject
            {
                ["sessionId"] = Binding.PublicId, ["mode"] = "form", ["message"] = message,
                ["requestedSchema"] = new JsonObject { ["type"] = "object", ["properties"] = properties },
            },
        });
        return true;
    }

    private async Task AnswerAsync(string id, JsonObject[] items, JsonObject response)
    {
        try
        {
            var result = response["result"] as JsonObject;
            var action = Text(result?["action"]);
            if (!ValidProjection() || action == "cancel")
                return;
            var body = new JsonObject();
            if (action == "decline")
                body["skip"] = true;
            else if (action == "accept" && result?["content"] is JsonObject fields)
            {
                var answers = new JsonArray();
                for (var i = 0; i < items.Length; i++)
                {
                    var answer = new JsonObject();
                    if (fields[$"q{i}"] is { } value)
                    {
                        if (items[i]["options"] is not JsonArray)
                            answer["text"] = value.DeepClone();
                        else if (items[i]["multiSelect"]?.GetValue<bool>() == true)
                            answer["selected"] = value.DeepClone();
                        else
                            answer["selected"] = new JsonArray(value.DeepClone());
                    }
                    answers.Add(answer);
                }
                body["answers"] = answers;
            }
            else throw new InvalidDataException();
            await Sessions.AnswerQuestionAsync(Owner, id, body, beforeAdmission: RequireProjection);
        }
        catch (Exception)
        {
            if (ValidProjection())
                await EventAsync("Could not submit the answer. Check the question in WebUI.");
        }
    }
}
