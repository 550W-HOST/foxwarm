using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// `request_model` through the real ToolScript host, Session executor and model request owner,
// against a process-local Responses endpoint.
public sealed class ToolScriptRequestModelTests
{
    private static HostModels Catalog(Uri uri) =>
        HostModels.Parse(
            new JsonObject
            {
                ["providers"] = new JsonObject
                {
                    ["a"] = new JsonObject
                    {
                        ["providerType"] = "openai-responses",
                        ["baseUrl"] = uri.ToString(),
                        // Native search is declared in normal turns of this model, never here.
                        ["webSearch"] = true,
                        ["models"] = new JsonArray(
                            new JsonObject
                            {
                                ["id"] = "m",
                                ["pricing"] = new JsonObject
                                {
                                    ["cached"] = 1,
                                    ["input"] = 2,
                                    ["output"] = 3,
                                },
                            },
                            "n"
                        ),
                    },
                },
            },
            new JsonObject()
        );

    private static async Task<(StreamingModelPeer Peer, ScriptFixture Fixture)> StartAsync(
        Func<StreamingModelPeer.Context, int, Task> respond
    )
    {
        var peer = await StreamingModelPeer.StartAsync(false, respond);
        var options = new ResponsesClientOptions(peer.Uri, "m", "a/m", "", "", 713);
        return (
            peer,
            await ScriptFixture.Create(suppliedOptions: options, models: Catalog(peer.Uri))
        );
    }

    private static JsonObject Completed(int cached, params JsonObject[] output) =>
        new()
        {
            ["type"] = "response.completed",
            ["response"] = new JsonObject
            {
                ["id"] = Guid.NewGuid().ToString("N"),
                ["status"] = "completed",
                ["output"] = new JsonArray(output.Select(item => (JsonNode)item).ToArray()),
                ["usage"] = new JsonObject
                {
                    ["input_tokens"] = 100,
                    ["input_tokens_details"] = new JsonObject { ["cached_tokens"] = cached },
                    ["output_tokens"] = 5,
                },
            },
        };

    private static JsonObject Text(string text) =>
        new()
        {
            ["type"] = "message",
            ["role"] = "assistant",
            ["status"] = "completed",
            ["content"] = new JsonArray(
                new JsonObject { ["type"] = "output_text", ["text"] = text }
            ),
        };

    private static JsonObject Reasoning(string encrypted) =>
        new()
        {
            ["type"] = "reasoning",
            ["status"] = "completed",
            ["encrypted_content"] = encrypted,
            ["summary"] = new JsonArray(
                new JsonObject { ["type"] = "summary_text", ["text"] = "considering" }
            ),
        };

    private static JsonObject FunctionCall(string id, string name, string arguments) =>
        new()
        {
            ["type"] = "function_call",
            ["status"] = "completed",
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = arguments,
        };

    // The first request of each script asks for a tool call after reasoning; later ones answer.
    private static Task Respond(StreamingModelPeer.Context context, int number) =>
        context.Send(
            number == 1
                ? Completed(
                    0,
                    Reasoning("enc-1"),
                    Text("Let me look."),
                    FunctionCall("call_1", "read_file", "{\"path\":\"a.txt\"}")
                )
                : Completed(80, Text("done " + number))
        );

    private static IEnumerable<JsonObject> Input(JsonObject request) =>
        request["input"]!.AsArray().OfType<JsonObject>();

    private static JsonObject Record(ScriptFixture f, string runId) =>
        JsonNode
            .Parse(
                File.ReadAllText(Path.Combine(f.Data, "state", "toolscript-runs", runId + ".json"))
            )!
            .AsObject();

    // The user text and system prompt are built at run time, so neither appears in the source.
    private const string Conversation = """
        user = "user-" + "text-" + str(42)
        system = "system-" + "prompt-" + str(42)
        tools = [{
            "name": "read_file",
            "description": "Read a repository file.",
            "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]},
        }]
        messages = [{"role": "user", "parts": [{"text": user}]}]
        first = request_model(messages, system=system, tools=tools, model="a/m")
        messages.append(first["message"])
        messages.append({"role": "tool", "parts": [
            {"functionResponse": {"tool_use_id": call["id"], "name": call["name"], "response": {"output": "file body"}}}
            for call in first["toolCalls"]
        ]})
        """;

    [Fact]
    public async Task Declared_tools_and_messages_are_sent_and_tool_calls_return_unexecuted()
    {
        var (peer, f) = await StartAsync(Respond);
        await using var owned = peer;
        await using var fixture = f;
        var run = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    Conversation
                    + "\n"
                    + """
                    second = request_model(messages=messages, system=system, tools=tools, model="a/m", effort="low")
                    return {"first": first, "second": second}
                    """,
            }
        );
        Assert.True(SessionWait.Text(run["status"]) == "completed", run.ToJsonString());
        Assert.Equal(2, peer.Requests.Count);

        // The system prompt leads the input, then the script's messages; exactly the declared
        // function is offered, without the model's native search.
        var request = peer.Requests[0];
        var input = Input(request).ToArray();
        Assert.Equal("developer", SessionWait.Text(input[0]["role"]));
        Assert.Contains("system-prompt-42", input[0].ToJsonString());
        Assert.Contains("user-text-42", input[1].ToJsonString());
        var tool = Assert.Single(request["tools"]!.AsArray().OfType<JsonObject>());
        Assert.Equal("function", SessionWait.Text(tool["type"]));
        Assert.Equal("read_file", SessionWait.Text(tool["name"]));
        Assert.Equal("object", SessionWait.Text(tool["parameters"]!["type"]));
        Assert.NotEqual("low", SessionWait.Text(request["reasoning"]?["effort"]));

        // The tool call came back to the script; nothing ran it.
        var first = run["result"]!["first"]!.AsObject();
        var call = Assert.Single(first["toolCalls"]!.AsArray().OfType<JsonObject>());
        Assert.Equal("call_1", SessionWait.Text(call["id"]));
        Assert.Equal("read_file", SessionWait.Text(call["name"]));
        Assert.Equal("a.txt", SessionWait.Text(call["args"]!["path"]));
        Assert.Equal("Let me look.", SessionWait.Text(first["text"]));
        Assert.Equal("a/m", SessionWait.Text(first["model"]));
        var message = first["message"]!.AsObject();
        Assert.Equal("model", SessionWait.Text(message["role"]));
        Assert.Equal("a/m", SessionWait.Text(message["__meta"]!["modelId"]));
        Assert.Single(message["__meta"]!.AsObject());
        Assert.Contains("enc-1", message.ToJsonString());
        Assert.Equal(100, SessionWait.Number(first["usage"]!["inputTokens"]));
        Assert.Equal(0, SessionWait.Number(first["usage"]!["cachedTokens"]));
        Assert.Equal(5, SessionWait.Number(first["usage"]!["outputTokens"]));
        Assert.NotNull(SessionWait.Number(first["usage"]!["cost"]));

        // The model message and the tool results round-trip into the next request, which also
        // keeps the prompt-cache key and carries the requested effort.
        var second = peer.Requests[1];
        var replay = Input(second).ToArray();
        Assert.Contains(replay, item => SessionWait.Text(item["encrypted_content"]) == "enc-1");
        Assert.Contains(
            replay,
            item =>
                SessionWait.Text(item["type"]) == "function_call"
                && SessionWait.Text(item["call_id"]) == "call_1"
        );
        Assert.Contains(
            replay,
            item =>
                SessionWait.Text(item["type"]) == "function_call_output"
                && item.ToJsonString().Contains("file body")
        );
        Assert.Equal("low", SessionWait.Text(second["reasoning"]?["effort"]));
        Assert.NotNull(SessionWait.Text(request["prompt_cache_key"]));
        Assert.Equal(
            SessionWait.Text(request["prompt_cache_key"]),
            SessionWait.Text(second["prompt_cache_key"])
        );
        var answer = run["result"]!["second"]!.AsObject();
        Assert.Equal("done 2", SessionWait.Text(answer["text"]));
        Assert.Empty(answer["toolCalls"]!.AsArray());
        Assert.Equal(80, SessionWait.Number(answer["usage"]!["cachedTokens"]));
        Assert.Equal(20, SessionWait.Number(answer["usage"]!["inputTokens"]));

        // Each call is a journal request of its own purpose for the owner Session.
        var rows = await f.Manager.Journal.ListAsync(
            f.Owner.Id,
            "toolscript-request",
            null,
            null,
            10
        );
        Assert.Equal(2, rows.Count);
        Assert.All(rows, row => Assert.Equal("a/m", SessionWait.Text(row!["requestedModelKey"])));

        // The run record keeps neither the messages nor the system prompt or declarations.
        var record = Record(f, SessionWait.Text(run["runId"])!).ToJsonString();
        Assert.DoesNotContain("user-text-42", record);
        Assert.DoesNotContain("system-prompt-42", record);
        Assert.DoesNotContain("Read a repository file.", record);
        Assert.Contains("\"functionName\":\"request_model\"", record);
        Assert.Empty(Record(f, SessionWait.Text(run["runId"])!)["executedTools"]!.AsArray());
    }

    [Fact]
    public async Task Journal_messages_replay_verbatim_and_reasoning_reaches_only_the_model_that_wrote_it()
    {
        var (peer, f) = await StartAsync(Respond);
        await using var owned = peer;
        await using var fixture = f;
        var run = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    Conversation
                    + "\n"
                    + """
                    request_model(messages, system=system, tools=tools, model="a/n")
                    request_model(messages, system=system, tools=tools, model="a/m")
                    return True
                    """,
            }
        );
        Assert.True(SessionWait.Text(run["status"]) == "completed", run.ToJsonString());
        Assert.Equal(3, peer.Requests.Count);
        // Another model gets the message without its reasoning; the same model gets it back.
        Assert.DoesNotContain(
            Input(peer.Requests[1]),
            item => SessionWait.Text(item["type"]) == "reasoning"
        );
        Assert.Contains(
            Input(peer.Requests[1]),
            item => SessionWait.Text(item["type"]) == "function_call"
        );
        Assert.Contains(
            Input(peer.Requests[2]),
            item => SessionWait.Text(item["encrypted_content"]) == "enc-1"
        );

        // The journal's stored messages and tool-schema object work unchanged as arguments.
        var rows = await f.Manager.Journal.ListAsync(
            f.Owner.Id,
            "toolscript-request",
            null,
            null,
            10
        );
        var latest = await f.Manager.Journal.ReconstructAsync(
            SessionWait.Text(rows[0]!["requestId"])!
        );
        Assert.Equal("complete", SessionWait.Text(latest["completeness"]));
        var replay = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "return request_model(args['messages'], system=args['system'], tools=args['tools'], model='a/m')['text']",
                ["args"] = new JsonObject
                {
                    ["messages"] = latest["messages"]!.DeepClone(),
                    ["system"] = latest["systemPrompt"]!.DeepClone(),
                    ["tools"] = latest["toolDefinitions"]!.DeepClone(),
                },
            }
        );
        Assert.True(SessionWait.Text(replay["status"]) == "completed", replay.ToJsonString());
        Assert.Equal(4, peer.Requests.Count);
        Assert.True(JsonNode.DeepEquals(peer.Requests[2]["input"], peer.Requests[3]["input"]));
        Assert.True(JsonNode.DeepEquals(peer.Requests[2]["tools"], peer.Requests[3]["tools"]));
    }

    [Fact]
    public async Task Invalid_arguments_fail_before_anything_is_sent()
    {
        var (peer, f) = await StartAsync(Respond);
        await using var owned = peer;
        await using var fixture = f;
        var run = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] = """
                user = {"role": "user", "parts": [{"text": "hi"}]}
                cases = [
                    lambda: request_model("hi"),
                    lambda: request_model([]),
                    lambda: request_model(["hi"]),
                    lambda: request_model([{"role": "assistant", "parts": []}]),
                    lambda: request_model([{"role": "user"}]),
                    lambda: request_model([user], system=3),
                    lambda: request_model([user], tools=[{"name": "x", "kind": "y"}]),
                    lambda: request_model([user], tools=[{"type": "web_search", "name": "x"}]),
                    lambda: request_model([user], effort="extreme"),
                    lambda: request_model([user], temperature=1),
                    lambda: request_model([user], messages=[user]),
                    lambda: request_model([user], model="missing"),
                ]
                out = []
                for case in cases:
                    try:
                        case()
                        out.append("sent")
                    except RuntimeError as e:
                        out.append(str(e))
                return out
                """,
            }
        );
        Assert.True(SessionWait.Text(run["status"]) == "completed", run.ToJsonString());
        var errors = run["result"]!.AsArray().Select(item => SessionWait.Text(item)!).ToArray();
        Assert.Empty(peer.Requests);
        Assert.DoesNotContain("sent", errors);
        Assert.Contains("must be a list of messages", errors[0]);
        Assert.Contains("at least one message", errors[1]);
        Assert.Contains("messages[0] must be a dict", errors[2]);
        Assert.Contains("the role 'assistant'", errors[3]);
        Assert.Contains("needs a parts list", errors[4]);
        Assert.Contains("system must be a string", errors[5]);
        Assert.Contains("unsupported field 'kind'", errors[6]);
        Assert.Contains("type must be 'function'", errors[7]);
        Assert.Contains("effort must be None or one of", errors[8]);
        Assert.Contains("unexpected keyword argument 'temperature'", errors[9]);
        Assert.Contains("multiple values for argument 'messages'", errors[10]);
        Assert.Contains("Unknown model: missing", errors[11]);
    }

    [Fact]
    public async Task Inputs_of_several_mebibytes_reach_the_provider()
    {
        var (peer, f) = await StartAsync(
            (context, number) => context.Send(Completed(0, Text("ok")))
        );
        await using var owned = peer;
        await using var fixture = f;
        var run = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "text = 'x' * (6 * 1024 * 1024)\nreturn request_model([{'role': 'user', 'parts': [{'text': text}]}], model='a/m')['text']",
            }
        );
        Assert.True(SessionWait.Text(run["status"]) == "completed", run.ToJsonString());
        Assert.Equal("ok", SessionWait.Text(run["result"]));
        Assert.True(peer.Requests[0].ToJsonString().Length > 6 * 1024 * 1024);
    }

    private static async Task AppendHistoryImage(ScriptFixture f, JsonObject reference)
    {
        var message = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["inlineDataRef"] = reference.DeepClone(),
                    ["imageMeta"] = new JsonObject { ["imageId"] = "own" },
                }
            ),
        };
        await f.Owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
            LocalSessionTurnHost.PrepareCanonicalAppend(
                state,
                [message],
                [],
                updateLastMessageTime: false,
                finalizing: false,
                () => 1
            )
        );
    }

    [Fact]
    public async Task Media_reach_the_request_only_as_admitted_stored_references()
    {
        var (peer, f) = await StartAsync(
            (context, number) => context.Send(Completed(0, Text("seen")))
        );
        await using var owned = peer;
        await using var fixture = f;
        var own = await f.Manager.Images.PutAsync(
            ImageCodecTests.Raster(SkiaSharp.SKEncodedImageFormat.Png, 4, 3),
            "image/png",
            "own"
        );
        await AppendHistoryImage(f, own);
        var run = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] = """
                own = args["own"]
                stranger = "0" * 64 + ".png"
                audio = {"blobId": "1" * 64 + ".wav", "audioId": "clip-x", "mimeType": "audio/wav", "sizeBytes": 4, "durationMs": 1, "sha256": "1" * 64}
                def ask(part):
                    return request_model([{"role": "user", "parts": [{"text": "look"}, part]}], model="a/m")
                cases = [
                    {"inlineData": {"mimeType": "image/png", "data": "AAAA"}},
                    {"inlineData": {"mimeType": "audio/wav", "data": "AAAA"}},
                    {"inlineDataRef": {"path": "images/elsewhere.png", "imageId": "legacy"}},
                    {"inlineDataRef": {"blobId": "elsewhere", "path": "images/elsewhere.png"}},
                    {"audioRef": {"path": "audio/elsewhere.wav"}},
                    {"inlineDataRef": {"blobId": stranger, "imageId": "img-x"}},
                    {"inlineDataRef": own, "audioRef": audio},
                ]
                out = []
                for part in cases:
                    try:
                        ask(part)
                        out.append("sent")
                    except RuntimeError as e:
                        out.append(str(e))
                out.append(ask({"inlineDataRef": own})["text"])
                return out
                """,
                ["args"] = new JsonObject { ["own"] = own.DeepClone() },
            }
        );
        Assert.True(SessionWait.Text(run["status"]) == "completed", run.ToJsonString());
        var results = run["result"]!.AsArray().Select(item => SessionWait.Text(item)!).ToArray();
        Assert.Contains("has inline media", results[0]);
        Assert.Contains("call_tool(\"read\"", results[0]);
        Assert.Contains("has inline media", results[1]);
        Assert.Contains("image reference without a valid blobId", results[2]);
        Assert.Contains("image reference without a valid blobId", results[3]);
        Assert.Contains("audio reference without a valid blobId", results[4]);
        Assert.Contains("`img-x`, which this script can't send", results[5]);
        // The admitted image doesn't cover the audio reference beside it.
        Assert.Contains("`clip-x`, which this script can't send", results[6]);
        // Only the admitted history image was sent, as image input.
        Assert.Equal("seen", results[7]);
        var request = Assert.Single(peer.Requests);
        Assert.Contains("input_image", request.ToJsonString());
    }

    [Fact]
    public async Task An_empty_response_still_names_the_model_that_answered()
    {
        var (peer, f) = await StartAsync((context, number) => context.Send(Completed(0)));
        await using var owned = peer;
        await using var fixture = f;
        var run = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "return request_model([{'role': 'user', 'parts': [{'text': 'hi'}]}], model='a/m')",
            }
        );
        Assert.True(SessionWait.Text(run["status"]) == "completed", run.ToJsonString());
        var result = run["result"]!.AsObject();
        Assert.Equal("", SessionWait.Text(result["text"]));
        Assert.Empty(result["toolCalls"]!.AsArray());
        Assert.Equal("a/m", SessionWait.Text(result["model"]));
        Assert.Equal("a/m", SessionWait.Text(result["message"]!["__meta"]!["modelId"]));
        Assert.Equal(100, SessionWait.Number(result["usage"]!["inputTokens"]));
    }
}
